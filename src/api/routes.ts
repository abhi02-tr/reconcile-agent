import type { Queue } from 'bullmq';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import { env } from '../config/env.js';
import { withTransaction } from '../db/pool.js';
import { parseUploadedDocument } from '../ingestion/documentParser.js';
import type { ReconcileJobPayload } from '../queue/reconcileQueue.js';

const SubmitInvoiceSchema = z.object({
  externalRef: z.string().max(120).optional(),
  rawPayload: z.union([z.string().min(1), z.record(z.unknown())]),
  maxSteps: z.number().int().min(1).max(20).optional(),
  tokenBudget: z.number().int().min(500).max(100000).optional(),
});

const DecisionSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  notes: z.string().max(1000).optional(),
});

export interface RouteDeps {
  pool: Pool;
  queue: Queue<ReconcileJobPayload>;
  redis: Redis;
}

export async function registerRoutes(app: FastifyInstance, deps: RouteDeps): Promise<void> {
  const { pool, queue, redis } = deps;

  app.get('/health', async (_request, reply) => {
    try {
      await pool.query('SELECT 1');
      await redis.ping();
      return { status: 'ok', postgres: 'up', redis: 'up' };
    } catch (err) {
      return reply.code(503).send({
        status: 'degraded',
        error: err instanceof Error ? err.message : 'Health check failed',
      });
    }
  });

  app.post('/api/invoices', async (request, reply) => {
    const parsed = SubmitInvoiceSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Invalid request body',
        details: parsed.error.flatten(),
      });
    }

    const rawString =
      typeof parsed.data.rawPayload === 'string'
        ? parsed.data.rawPayload
        : JSON.stringify(parsed.data.rawPayload);

    const { invoiceId, runId } = await withTransaction(async (client) => {
      const invRes = await client.query<{ id: string }>(
        `INSERT INTO invoices (external_ref, raw_payload, status)
         VALUES ($1, $2, 'pending')
         RETURNING id`,
        [parsed.data.externalRef ?? null, rawString]
      );
      const createdInvoiceId = invRes.rows[0].id;

      const runRes = await client.query<{ id: string }>(
        `INSERT INTO agent_runs (invoice_id, status, max_steps, token_budget)
         VALUES ($1, 'queued', $2, $3)
         RETURNING id`,
        [
          createdInvoiceId,
          parsed.data.maxSteps ?? env.AGENT_MAX_STEPS,
          parsed.data.tokenBudget ?? env.AGENT_TOKEN_BUDGET,
        ]
      );

      return { invoiceId: createdInvoiceId, runId: runRes.rows[0].id };
    }, pool);

    await queue.add('reconcile-invoice', { type: 'reconcile', runId }, { jobId: runId });

    return reply.code(202).send({
      invoiceId,
      runId,
      status: 'queued',
    });
  });

  app.post('/api/invoices/upload', async (request, reply) => {
    const file = await request.file();
    if (!file) {
      return reply.code(400).send({ error: 'No file uploaded. Attach a "file" field.' });
    }

    const buffer = await file.toBuffer();
    const externalRefField = file.fields.externalRef;
    const externalRef =
      externalRefField && 'value' in externalRefField && typeof externalRefField.value === 'string'
        ? externalRefField.value.trim().slice(0, 120) || null
        : null;

    let parsedDoc;
    try {
      parsedDoc = await parseUploadedDocument({
        buffer,
        filename: file.filename,
        mimeType: file.mimetype,
      });
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : 'Failed to parse uploaded file',
      });
    }

    const { invoiceId, runId } = await withTransaction(async (client) => {
      const invRes = await client.query<{ id: string }>(
        `INSERT INTO invoices (external_ref, raw_payload, source_filename, source_mime_type, status)
         VALUES ($1, $2, $3, $4, 'pending')
         RETURNING id`,
        [externalRef, parsedDoc.rawPayload, parsedDoc.filename, parsedDoc.mimeType]
      );
      const createdInvoiceId = invRes.rows[0].id;

      const runRes = await client.query<{ id: string }>(
        `INSERT INTO agent_runs (invoice_id, status, max_steps, token_budget)
         VALUES ($1, 'queued', $2, $3)
         RETURNING id`,
        [createdInvoiceId, env.AGENT_MAX_STEPS, env.AGENT_TOKEN_BUDGET]
      );

      return { invoiceId: createdInvoiceId, runId: runRes.rows[0].id };
    }, pool);

    await queue.add('reconcile-invoice', { type: 'reconcile', runId }, { jobId: runId });

    return reply.code(202).send({
      invoiceId,
      runId,
      status: 'queued',
      filename: parsedDoc.filename,
      parseMethod: parsedDoc.parseMethod,
    });
  });

  app.get('/api/invoices', async () => {
    const res = await pool.query(
      `SELECT i.id AS invoice_id,
              i.vendor_name,
              i.invoice_number,
              i.po_number,
              i.total_amount,
              i.currency,
              i.status AS invoice_status,
              i.created_at,
              r.id AS run_id,
              r.status AS run_status,
              r.current_step,
              r.max_steps,
              r.tokens_used,
              r.cost_usd,
              r.confidence_score
       FROM invoices i
       LEFT JOIN LATERAL (
         SELECT * FROM agent_runs
         WHERE invoice_id = i.id
         ORDER BY created_at DESC
         LIMIT 1
       ) r ON TRUE
       ORDER BY i.created_at DESC
       LIMIT 25`
    );

    return { invoices: res.rows };
  });

  app.get('/api/invoices/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const uuidCheck = z.string().uuid().safeParse(id);
    if (!uuidCheck.success) {
      return reply.code(400).send({ error: 'Invalid invoice UUID' });
    }

    const invoiceRes = await pool.query(`SELECT * FROM invoices WHERE id = $1`, [id]);
    if (invoiceRes.rowCount === 0) {
      return reply.code(404).send({ error: 'Invoice not found' });
    }

    const runsRes = await pool.query(
      `SELECT * FROM agent_runs WHERE invoice_id = $1 ORDER BY created_at DESC`,
      [id]
    );

    const latestRun = runsRes.rows[0];
    const stepsRes = latestRun
      ? await pool.query(
          `SELECT step_number, node_name, tool_name, input_json, output_json, tokens_used, latency_ms, created_at
           FROM agent_steps
           WHERE run_id = $1
           ORDER BY step_number ASC`,
          [latestRun.id]
        )
      : { rows: [] };

    const ledgerRes = await pool.query(
      `SELECT * FROM ledger_entries WHERE invoice_id = $1 LIMIT 1`,
      [id]
    );

    return {
      invoice: invoiceRes.rows[0],
      latestRun: latestRun ?? null,
      steps: stepsRes.rows,
      ledgerEntry: ledgerRes.rows[0] ?? null,
    };
  });

  app.get('/api/approvals/pending', async () => {
    const res = await pool.query(
      `SELECT r.id AS run_id,
              r.invoice_id,
              r.confidence_score,
              r.recommendation,
              r.discrepancies,
              r.tokens_used,
              r.cost_usd,
              r.created_at,
              i.vendor_name,
              i.invoice_number,
              i.po_number,
              i.total_amount,
              i.currency
       FROM agent_runs r
       JOIN invoices i ON i.id = r.invoice_id
       WHERE r.status = 'awaiting_approval'
       ORDER BY r.created_at ASC`
    );

    return { pendingApprovals: res.rows };
  });

  app.post('/api/runs/:runId/decision', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    if (!z.string().uuid().safeParse(runId).success) {
      return reply.code(400).send({ error: 'Invalid runId UUID' });
    }

    const parsed = DecisionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: 'Invalid decision payload',
        details: parsed.error.flatten(),
      });
    }

    const runRes = await pool.query<{ status: string }>(
      `SELECT status FROM agent_runs WHERE id = $1`,
      [runId]
    );
    if (runRes.rowCount === 0) {
      return reply.code(404).send({ error: 'Agent run not found' });
    }
    if (runRes.rows[0].status !== 'awaiting_approval') {
      return reply.code(409).send({
        error: `Run cannot be reviewed in status "${runRes.rows[0].status}"`,
      });
    }

    await queue.add(
      'resume-decision',
      {
        type: 'resume-decision',
        runId,
        decision: parsed.data.decision,
        notes: parsed.data.notes,
      },
      { jobId: `${runId}-decision-${parsed.data.decision}` }
    );

    return reply.code(202).send({
      runId,
      decision: parsed.data.decision,
      status: 'queued_for_finalization',
    });
  });

  app.get('/api/metrics', async () => {
    const res = await pool.query<{
      total_runs: string;
      completed_runs: string;
      awaiting_approval_runs: string;
      rejected_runs: string;
      failed_runs: string;
      total_tokens: string;
      total_cost_usd: string;
      avg_confidence: string | null;
    }>(
      `SELECT
         COUNT(*)::text AS total_runs,
         COUNT(*) FILTER (WHERE status = 'completed')::text AS completed_runs,
         COUNT(*) FILTER (WHERE status = 'awaiting_approval')::text AS awaiting_approval_runs,
         COUNT(*) FILTER (WHERE status = 'rejected')::text AS rejected_runs,
         COUNT(*) FILTER (WHERE status IN ('failed', 'budget_exceeded'))::text AS failed_runs,
         COALESCE(SUM(tokens_used), 0)::text AS total_tokens,
         COALESCE(SUM(cost_usd), 0)::text AS total_cost_usd,
         AVG(confidence_score)::text AS avg_confidence
       FROM agent_runs`
    );

    const row = res.rows[0];
    return {
      totalRuns: Number(row.total_runs),
      completedRuns: Number(row.completed_runs),
      awaitingApprovalRuns: Number(row.awaiting_approval_runs),
      rejectedRuns: Number(row.rejected_runs),
      failedRuns: Number(row.failed_runs),
      totalTokens: Number(row.total_tokens),
      totalCostUsd: Number(row.total_cost_usd),
      avgConfidence: row.avg_confidence ? Number(Number(row.avg_confidence).toFixed(3)) : null,
    };
  });
}
