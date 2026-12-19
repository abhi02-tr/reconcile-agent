import type { Pool } from 'pg';
import { env } from '../config/env.js';
import { tryParseImageEnvelope } from '../ingestion/documentParser.js';
import type { ResilientLlmClient } from '../llm/client.js';
import { logger } from '../utils/logger.js';
import {
  ExtractedInvoiceSchema,
  PolicyDecisionSchema,
  type AgentRunState,
} from './schemas.js';
import {
  checkDuplicateInvoice,
  computeDiscrepancies,
  lookupPurchaseOrder,
  lookupVendor,
  postLedgerEntry,
} from './tools.js';

export interface ReconcileOutcome {
  runId: string;
  status: 'completed' | 'awaiting_approval' | 'rejected' | 'budget_exceeded' | 'failed';
  state: AgentRunState;
}

export class ReconcileAgent {
  constructor(
    private readonly pool: Pool,
    private readonly llm: ResilientLlmClient,
    private readonly autoApproveMaxAmount: number = env.AUTO_APPROVE_MAX_AMOUNT
  ) {}

  async runReconciliation(runId: string): Promise<ReconcileOutcome> {
    const runRes = await this.pool.query<{
      id: string;
      invoice_id: string;
      status: string;
      current_step: number;
      max_steps: number;
      token_budget: number;
      tokens_used: number;
      cost_usd: string;
      state_json: AgentRunState;
      raw_payload: string;
    }>(
      `SELECT r.id, r.invoice_id, r.status, r.current_step, r.max_steps,
              r.token_budget, r.tokens_used, r.cost_usd, r.state_json, i.raw_payload
       FROM agent_runs r
       JOIN invoices i ON i.id = r.invoice_id
       WHERE r.id = $1`,
      [runId]
    );

    if (runRes.rowCount === 0) {
      throw new Error(`Agent run ${runId} not found`);
    }

    const run = runRes.rows[0];
    let stepNumber = run.current_step;
    let tokensUsed = run.tokens_used;
    let costUsd = Number(run.cost_usd);
    const state: AgentRunState = { ...(run.state_json ?? {}) };

    await this.pool.query(
      `UPDATE agent_runs SET status = 'running', started_at = COALESCE(started_at, NOW()), updated_at = NOW() WHERE id = $1`,
      [runId]
    );
    await this.pool.query(
      `UPDATE invoices SET status = 'processing', updated_at = NOW() WHERE id = $1`,
      [run.invoice_id]
    );

    const checkBudgets = async (nextTokens = 0) => {
      if (stepNumber >= run.max_steps) {
        await this.markFailed(runId, run.invoice_id, `Max step limit (${run.max_steps}) reached`);
        return 'failed' as const;
      }
      if (tokensUsed + nextTokens > run.token_budget) {
        await this.pool.query(
          `UPDATE agent_runs
           SET status = 'budget_exceeded', error_message = $2, updated_at = NOW()
           WHERE id = $1`,
          [runId, `Token budget (${run.token_budget}) exceeded`]
        );
        await this.pool.query(
          `UPDATE invoices SET status = 'failed', updated_at = NOW() WHERE id = $1`,
          [run.invoice_id]
        );
        return 'budget_exceeded' as const;
      }
      return null;
    };

    try {
      // Step 1: Extract structured invoice fields via LLM
      if (!state.extracted) {
        const guard = await checkBudgets();
        if (guard) return { runId, status: guard, state };

        const started = Date.now();
        const imageEnvelope = tryParseImageEnvelope(run.raw_payload);
        const extraction = await this.llm.generateStructured(ExtractedInvoiceSchema, [
          {
            role: 'system',
            content:
              'INVOICE_EXTRACTOR: Extract invoice fields into strict JSON with keys: vendorName, invoiceNumber, poNumber (string or null), currency (3-letter ISO), lineItems ([{description, quantity, unitPrice, lineTotal}]), subtotal, taxAmount, totalAmount, invoiceDate.',
          },
          imageEnvelope
            ? {
                role: 'user',
                content: `Extract invoice fields from uploaded image file "${imageEnvelope.filename}".`,
                image: {
                  base64: imageEnvelope.base64,
                  mimeType: imageEnvelope.mimeType,
                },
              }
            : { role: 'user', content: run.raw_payload },
        ]);

        tokensUsed += extraction.tokensUsed;
        costUsd += extraction.costUsd;
        const postGuard = await checkBudgets();
        if (postGuard) return { runId, status: postGuard, state };

        state.extracted = extraction.data;
        stepNumber += 1;

        await this.recordStep(runId, {
          stepNumber,
          nodeName: 'extract_invoice',
          toolName: `llm:${extraction.provider}/${extraction.model}`,
          inputJson: { payloadLength: run.raw_payload.length },
          outputJson: state.extracted,
          tokensUsed: extraction.tokensUsed,
          latencyMs: Date.now() - started,
        });

        await this.pool.query(
          `UPDATE invoices
           SET extracted_data = $2::jsonb,
               vendor_name = $3,
               invoice_number = $4,
               po_number = $5,
               total_amount = $6,
               currency = $7,
               updated_at = NOW()
           WHERE id = $1`,
          [
            run.invoice_id,
            JSON.stringify(state.extracted),
            state.extracted.vendorName,
            state.extracted.invoiceNumber,
            state.extracted.poNumber ?? null,
            state.extracted.totalAmount,
            state.extracted.currency,
          ]
        );

        await this.persistRunState(runId, stepNumber, tokensUsed, costUsd, state);
      }

      const extracted = state.extracted;
      if (!extracted) {
        throw new Error('Invoice extraction did not produce structured data');
      }

      // Step 2: Lookup Vendor & Purchase Order + Duplicate Check
      if (state.discrepancies === undefined) {
        const guard = await checkBudgets();
        if (guard) return { runId, status: guard, state };

        const started = Date.now();
        const [vendor, po, isDuplicate] = await Promise.all([
          lookupVendor(this.pool, extracted.vendorName),
          lookupPurchaseOrder(this.pool, extracted.poNumber),
          checkDuplicateInvoice(
            this.pool,
            extracted.invoiceNumber,
            extracted.vendorName,
            run.invoice_id
          ),
        ]);

        state.vendor = vendor;
        state.purchaseOrder = po;
        state.isDuplicate = isDuplicate;
        state.discrepancies = computeDiscrepancies(extracted, vendor, po, isDuplicate);

        stepNumber += 1;
        await this.recordStep(runId, {
          stepNumber,
          nodeName: 'verify_and_match',
          toolName: 'postgres:vendor_po_duplicate_check',
          inputJson: {
            vendorName: extracted.vendorName,
            poNumber: extracted.poNumber ?? null,
            invoiceNumber: extracted.invoiceNumber,
          },
          outputJson: {
            vendorFound: Boolean(vendor),
            poFound: Boolean(po),
            isDuplicate,
            discrepancyCount: state.discrepancies.length,
            discrepancies: state.discrepancies,
          },
          tokensUsed: 0,
          latencyMs: Date.now() - started,
        });

        await this.persistRunState(runId, stepNumber, tokensUsed, costUsd, state);
      }

      const discrepancies = state.discrepancies ?? [];

      // Step 3: Policy Evaluation (LLM reasoning + deterministic safety override)
      if (!state.policyDecision) {
        const guard = await checkBudgets();
        if (guard) return { runId, status: guard, state };

        const started = Date.now();
        const policyResult = await this.llm.generateStructured(PolicyDecisionSchema, [
          {
            role: 'system',
            content:
              'POLICY_EVALUATOR: Evaluate invoice reconciliation context and return strict JSON {action: "auto_approve" | "require_approval", confidence: 0..1, summary: string}. Require approval whenever discrepancies exist, vendor is high risk, or amount exceeds autoApproveMaxAmount.',
          },
          {
            role: 'user',
            content: JSON.stringify({
              invoice: extracted,
              vendor: state.vendor,
              purchaseOrder: state.purchaseOrder,
              discrepancies,
              autoApproveMaxAmount: this.autoApproveMaxAmount,
            }),
          },
        ]);

        tokensUsed += policyResult.tokensUsed;
        costUsd += policyResult.costUsd;
        const postGuard = await checkBudgets();
        if (postGuard) return { runId, status: postGuard, state };

        // Deterministic safety override: never allow LLM to auto-approve if hard rules fail
        const decision = { ...policyResult.data };
        if (
          discrepancies.length > 0 ||
          state.vendor?.riskTier === 'high' ||
          extracted.totalAmount > this.autoApproveMaxAmount
        ) {
          decision.action = 'require_approval';
        }

        state.policyDecision = decision;
        stepNumber += 1;

        await this.recordStep(runId, {
          stepNumber,
          nodeName: 'evaluate_policy',
          toolName: `llm:${policyResult.provider}/${policyResult.model}`,
          inputJson: { discrepancyCount: discrepancies.length },
          outputJson: decision,
          tokensUsed: policyResult.tokensUsed,
          latencyMs: Date.now() - started,
        });

        await this.pool.query(
          `UPDATE agent_runs
           SET confidence_score = $2,
               recommendation = $3,
               discrepancies = $4::jsonb,
               updated_at = NOW()
           WHERE id = $1`,
          [
            runId,
            decision.confidence,
            decision.summary,
            JSON.stringify(discrepancies),
          ]
        );
        await this.persistRunState(runId, stepNumber, tokensUsed, costUsd, state);
      }

      // Step 4: Branch — Pause for Human-in-the-Loop OR Auto-Post to Ledger
      if (state.policyDecision.action === 'require_approval') {
        await this.pool.query(
          `UPDATE agent_runs SET status = 'awaiting_approval', updated_at = NOW() WHERE id = $1`,
          [runId]
        );
        await this.pool.query(
          `UPDATE invoices SET status = 'awaiting_approval', updated_at = NOW() WHERE id = $1`,
          [run.invoice_id]
        );
        logger.info({ runId, invoiceId: run.invoice_id }, 'Run paused awaiting human approval');
        return { runId, status: 'awaiting_approval', state };
      }

      // Auto-approved path -> post to ledger
      const guard = await checkBudgets();
      if (guard) return { runId, status: guard, state };

      const started = Date.now();
      const ledgerEntryId = await postLedgerEntry(this.pool, {
        invoiceId: run.invoice_id,
        runId,
        vendorId: state.vendor?.id ?? null,
        poId: state.purchaseOrder?.id ?? null,
        amount: extracted.totalAmount,
        currency: extracted.currency,
      });

      state.ledgerEntryId = ledgerEntryId;
      stepNumber += 1;
      await this.recordStep(runId, {
        stepNumber,
        nodeName: 'post_to_ledger',
        toolName: 'postgres:post_ledger_entry',
        inputJson: { invoiceId: run.invoice_id, amount: extracted.totalAmount },
        outputJson: { ledgerEntryId, status: 'posted' },
        tokensUsed: 0,
        latencyMs: Date.now() - started,
      });

      await this.persistRunState(runId, stepNumber, tokensUsed, costUsd, state);
      await this.pool.query(
        `UPDATE agent_runs SET status = 'completed', completed_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [runId]
      );

      return { runId, status: 'completed', state };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error({ err, runId }, 'Reconciliation run failed');
      await this.markFailed(runId, run.invoice_id, msg);
      return { runId, status: 'failed', state };
    }
  }

  async resumeAfterDecision(
    runId: string,
    decision: 'approve' | 'reject',
    notes?: string
  ): Promise<ReconcileOutcome> {
    const runRes = await this.pool.query<{
      id: string;
      invoice_id: string;
      status: string;
      current_step: number;
      tokens_used: number;
      cost_usd: string;
      state_json: AgentRunState;
    }>(
      `SELECT id, invoice_id, status, current_step, tokens_used, cost_usd, state_json
       FROM agent_runs WHERE id = $1`,
      [runId]
    );

    if (runRes.rowCount === 0) {
      throw new Error(`Agent run ${runId} not found`);
    }

    const run = runRes.rows[0];
    if (run.status !== 'awaiting_approval') {
      throw new Error(`Run ${runId} is in status "${run.status}", expected "awaiting_approval"`);
    }

    const state = run.state_json;
    let stepNumber = run.current_step + 1;

    if (decision === 'reject') {
      await this.recordStep(runId, {
        stepNumber,
        nodeName: 'human_review_rejected',
        toolName: 'hitl:decision',
        inputJson: { decision, notes: notes ?? null },
        outputJson: { status: 'rejected' },
        tokensUsed: 0,
        latencyMs: 0,
      });

      await this.pool.query(
        `UPDATE agent_runs
         SET status = 'rejected',
             current_step = $2,
             reviewer_decision = 'reject',
             reviewer_notes = $3,
             reviewed_at = NOW(),
             completed_at = NOW(),
             updated_at = NOW()
         WHERE id = $1`,
        [runId, stepNumber, notes ?? null]
      );
      await this.pool.query(
        `UPDATE invoices SET status = 'rejected', updated_at = NOW() WHERE id = $1`,
        [run.invoice_id]
      );

      return { runId, status: 'rejected', state };
    }

    // Approved -> post to ledger idempotently
    const started = Date.now();
    const amount = state.extracted?.totalAmount ?? 0;
    const currency = state.extracted?.currency ?? 'USD';

    const ledgerEntryId = await postLedgerEntry(this.pool, {
      invoiceId: run.invoice_id,
      runId,
      vendorId: state.vendor?.id ?? null,
      poId: state.purchaseOrder?.id ?? null,
      amount,
      currency,
    });

    state.ledgerEntryId = ledgerEntryId;
    await this.recordStep(runId, {
      stepNumber,
      nodeName: 'human_approved_post_ledger',
      toolName: 'postgres:post_ledger_entry',
      inputJson: { decision, notes: notes ?? null, amount },
      outputJson: { ledgerEntryId, status: 'posted' },
      tokensUsed: 0,
      latencyMs: Date.now() - started,
    });

    await this.pool.query(
      `UPDATE agent_runs
       SET status = 'completed',
           current_step = $2,
           state_json = $3::jsonb,
           reviewer_decision = 'approve',
           reviewer_notes = $4,
           reviewed_at = NOW(),
           completed_at = NOW(),
           updated_at = NOW()
       WHERE id = $1`,
      [runId, stepNumber, JSON.stringify(state), notes ?? null]
    );

    return { runId, status: 'completed', state };
  }

  private async recordStep(
    runId: string,
    step: {
      stepNumber: number;
      nodeName: string;
      toolName: string;
      inputJson: unknown;
      outputJson: unknown;
      tokensUsed: number;
      latencyMs: number;
    }
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO agent_steps (run_id, step_number, node_name, tool_name, input_json, output_json, tokens_used, latency_ms)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8)
       ON CONFLICT (run_id, step_number) DO NOTHING`,
      [
        runId,
        step.stepNumber,
        step.nodeName,
        step.toolName,
        JSON.stringify(step.inputJson),
        JSON.stringify(step.outputJson),
        step.tokensUsed,
        step.latencyMs,
      ]
    );
  }

  private async persistRunState(
    runId: string,
    currentStep: number,
    tokensUsed: number,
    costUsd: number,
    state: AgentRunState
  ): Promise<void> {
    await this.pool.query(
      `UPDATE agent_runs
       SET current_step = $2,
           tokens_used = $3,
           cost_usd = $4,
           state_json = $5::jsonb,
           updated_at = NOW()
       WHERE id = $1`,
      [runId, currentStep, tokensUsed, costUsd, JSON.stringify(state)]
    );
  }

  private async markFailed(runId: string, invoiceId: string, message: string): Promise<void> {
    await this.pool.query(
      `UPDATE agent_runs SET status = 'failed', error_message = $2, updated_at = NOW() WHERE id = $1`,
      [runId, message]
    );
    await this.pool.query(
      `UPDATE invoices SET status = 'failed', updated_at = NOW() WHERE id = $1`,
      [invoiceId]
    );
  }
}
