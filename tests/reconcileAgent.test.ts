import type { Pool, PoolClient } from 'pg';
import { describe, expect, it } from 'vitest';
import { ReconcileAgent } from '../src/agent/reconcileAgent.js';
import { ResilientLlmClient } from '../src/llm/client.js';
import { MockLlmProvider } from '../src/llm/providers.js';

interface FakeDbState {
  run: {
    id: string;
    invoice_id: string;
    status: string;
    current_step: number;
    max_steps: number;
    token_budget: number;
    tokens_used: number;
    cost_usd: string;
    state_json: Record<string, unknown>;
    raw_payload: string;
  };
  invoiceStatus: string;
  steps: number[];
  ledgerEntries: Array<{ id: string; amount: number }>;
  vendorFound: boolean;
  poTotal: number;
}

function createFakePool(initial: Partial<FakeDbState> = {}): {
  pool: Pool;
  db: FakeDbState;
} {
  const db: FakeDbState = {
    run: {
      id: 'run-1',
      invoice_id: 'inv-1',
      status: 'queued',
      current_step: 0,
      max_steps: 8,
      token_budget: 12000,
      tokens_used: 0,
      cost_usd: '0',
      state_json: {},
      raw_payload:
        'Vendor: Acme Cloud Services\nInvoice #: INV-9001\nPO #: PO-2026-1001\nTotal: $750.00',
      ...initial.run,
    },
    invoiceStatus: 'pending',
    steps: [],
    ledgerEntries: [],
    vendorFound: initial.vendorFound ?? true,
    poTotal: initial.poTotal ?? 750,
  };

  const queryHandler = async (sql: string, params: unknown[] = []) => {
    const q = sql.trim();

    if (q.startsWith('BEGIN') || q.startsWith('COMMIT') || q.startsWith('ROLLBACK')) {
      return { rows: [], rowCount: 0 };
    }

    if (q.includes('FROM agent_runs r') && q.includes('JOIN invoices i')) {
      return { rows: [db.run], rowCount: 1 };
    }

    if (q.includes('FROM agent_runs WHERE id = $1')) {
      return { rows: [db.run], rowCount: 1 };
    }

    if (q.includes('FROM vendors')) {
      if (!db.vendorFound) return { rows: [], rowCount: 0 };
      return {
        rows: [
          {
            id: 'v-1',
            name: 'Acme Cloud Services',
            tax_id: 'US-94',
            payment_terms_days: 30,
            risk_tier: 'low',
          },
        ],
        rowCount: 1,
      };
    }

    if (q.includes('FROM purchase_orders')) {
      return {
        rows: [
          {
            id: 'po-1',
            po_number: 'PO-2026-1001',
            vendor_id: 'v-1',
            currency: 'USD',
            total_amount: String(db.poTotal),
            status: 'open',
            line_items: [],
          },
        ],
        rowCount: 1,
      };
    }

    if (q.includes('FROM invoices') && q.includes('COUNT(*)')) {
      return { rows: [{ count: '0' }], rowCount: 1 };
    }

    if (q.startsWith('INSERT INTO agent_steps')) {
      db.steps.push(Number(params[1]));
      return { rows: [], rowCount: 1 };
    }

    if (q.startsWith('INSERT INTO ledger_entries')) {
      const entry = { id: `led-${db.ledgerEntries.length + 1}`, amount: Number(params[4]) };
      db.ledgerEntries.push(entry);
      return { rows: [entry], rowCount: 1 };
    }

    if (q.startsWith('UPDATE invoices')) {
      if (q.includes("status = 'processing'")) db.invoiceStatus = 'processing';
      if (q.includes("status = 'awaiting_approval'")) db.invoiceStatus = 'awaiting_approval';
      if (q.includes("status = 'posted'")) db.invoiceStatus = 'posted';
      if (q.includes("status = 'rejected'")) db.invoiceStatus = 'rejected';
      if (q.includes("status = 'failed'")) db.invoiceStatus = 'failed';
      return { rows: [], rowCount: 1 };
    }

    if (q.startsWith('UPDATE agent_runs')) {
      if (q.includes("status = 'awaiting_approval'")) db.run.status = 'awaiting_approval';
      if (q.includes("status = 'completed'")) db.run.status = 'completed';
      if (q.includes("status = 'rejected'")) db.run.status = 'rejected';
      if (q.includes("status = 'budget_exceeded'")) db.run.status = 'budget_exceeded';
      if (q.includes("status = 'failed'")) db.run.status = 'failed';
      if (q.includes('SET current_step = $2')) {
        db.run.current_step = Number(params[1]);
        if (q.includes('state_json = $5')) {
          db.run.tokens_used = Number(params[2]);
          db.run.cost_usd = String(params[3]);
          db.run.state_json = JSON.parse(String(params[4]));
        } else if (q.includes('state_json = $3')) {
          db.run.state_json = JSON.parse(String(params[2]));
        }
      }
      return { rows: [], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  };

  const fakeClient = {
    query: queryHandler,
    release: () => {},
  } as unknown as PoolClient;

  const fakePool = {
    query: queryHandler,
    connect: async () => fakeClient,
  } as unknown as Pool;

  return { pool: fakePool, db };
}

describe('ReconcileAgent state machine', () => {
  it('auto-approves and posts to ledger when PO matches and amount is within threshold', async () => {
    const { pool, db } = createFakePool({ poTotal: 750 });
    const agent = new ReconcileAgent(pool, new ResilientLlmClient(new MockLlmProvider()), 1000);

    const outcome = await agent.runReconciliation('run-1');

    expect(outcome.status).toBe('completed');
    expect(db.invoiceStatus).toBe('posted');
    expect(db.ledgerEntries).toHaveLength(1);
    expect(db.steps).toEqual([1, 2, 3, 4]);
  });

  it('pauses at awaiting_approval on amount mismatch and posts after human approval', async () => {
    const { pool, db } = createFakePool({ poTotal: 500 }); // Invoice is $750 vs PO $500
    const agent = new ReconcileAgent(pool, new ResilientLlmClient(new MockLlmProvider()), 1000);

    const paused = await agent.runReconciliation('run-1');
    expect(paused.status).toBe('awaiting_approval');
    expect(db.invoiceStatus).toBe('awaiting_approval');
    expect(db.ledgerEntries).toHaveLength(0);

    const resumed = await agent.resumeAfterDecision('run-1', 'approve', 'Approved variance');
    expect(resumed.status).toBe('completed');
    expect(db.invoiceStatus).toBe('posted');
    expect(db.ledgerEntries).toHaveLength(1);
  });

  it('marks run and invoice rejected without posting on human rejection', async () => {
    const { pool, db } = createFakePool({ poTotal: 500 });
    const agent = new ReconcileAgent(pool, new ResilientLlmClient(new MockLlmProvider()), 1000);

    await agent.runReconciliation('run-1');
    const rejected = await agent.resumeAfterDecision('run-1', 'reject', 'Overbilled');

    expect(rejected.status).toBe('rejected');
    expect(db.invoiceStatus).toBe('rejected');
    expect(db.ledgerEntries).toHaveLength(0);
  });

  it('halts with budget_exceeded when token budget is exhausted', async () => {
    const { pool, db } = createFakePool({
      run: {
        id: 'run-1',
        invoice_id: 'inv-1',
        status: 'queued',
        current_step: 0,
        max_steps: 8,
        token_budget: 50, // Too small for extraction LLM call
        tokens_used: 0,
        cost_usd: '0',
        state_json: {},
        raw_payload: 'Vendor: Acme Cloud Services\nTotal: $750.00',
      },
    });
    const agent = new ReconcileAgent(pool, new ResilientLlmClient(new MockLlmProvider()), 1000);

    const outcome = await agent.runReconciliation('run-1');
    expect(outcome.status).toBe('budget_exceeded');
    expect(db.invoiceStatus).toBe('failed');
  });
});
