# Reconcile Agent — Invoice & Expense Reconciliation AI Backend

A production-style **Applied AI Backend** built with **Node.js, TypeScript, Fastify, BullMQ, Redis, PostgreSQL, and Zod**.

Instead of a simple synchronous LLM wrapper, this service runs an asynchronous, checkpointed reconciliation agent that extracts unstructured invoices, cross-checks vendors and purchase orders in PostgreSQL, enforces deterministic financial guardrails, and pauses for **Human-in-the-Loop (HITL)** approval whenever discrepancies or high-risk conditions are detected.

---

## Architecture

```text
Client / ERP
   │  POST /api/invoices (unstructured text or JSON)
   ▼
Fastify REST API (Zod validation)
   │  1. Create invoice + agent_run in Postgres
   │  2. Enqueue job in BullMQ (Redis)
   ▼
BullMQ Worker ──► ReconcileAgent State Machine
   │
   ├─► Step 1: extract_invoice (LLM + Zod schema + self-correction retry)
   ├─► Step 2: verify_and_match (Postgres: vendor, PO, duplicate check)
   ├─► Step 3: evaluate_policy (LLM reasoning + deterministic safety override)
   │
   ├──[Exact Match & <= $1,000]──► Step 4: post_to_ledger (Idempotent TX)
   │
   └──[Mismatch / High Risk]─────► Pause (awaiting_approval)
                                      │
                                      │  POST /api/runs/:runId/decision
                                      ▼
                                   Resume ──► Approve (post_to_ledger) | Reject
```

### Key Engineering Features
- **Checkpointed State Machine:** Every step is persisted to `agent_steps` and `agent_runs.state_json` in PostgreSQL, so runs are auditable and resumable.
- **Human-in-the-Loop (HITL) Interrupts:** Discrepancies (amount mismatch > 1%, unknown vendor, duplicate invoice, closed PO, high-risk vendor) pause the workflow at `awaiting_approval` until a human reviews via API.
- **Hard Guardrails:** Enforces `max_steps` caps, per-run `token_budget` limits, Zod schema validation with self-correction retry, and `UNIQUE(invoice_id)` idempotency on `ledger_entries` to prevent double-posting.
- **Provider Failover + Deterministic Mock:** Supports `openai`, `anthropic`, and `mock` providers with automatic primary-to-fallback failover and timeout protection.

---

## Quick Start

### 1. Start PostgreSQL & Redis
```bash
docker compose up -d
```

### 2. Configure Environment & Install Dependencies
```bash
cp .env.example .env
npm install
```
*(By default, `LLM_PROVIDER=mock` so you can run and test everything locally without API keys. Set `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` and change `LLM_PROVIDER` to use live models.)*

### 3. Run Migrations & Seed Sample Vendors / POs
```bash
npm run db:migrate
npm run db:seed
```

### 4. Start the API Server and Worker
In two terminals:
```bash
npm run dev:api
npm run dev:worker
```

---

## Testing the Workflows

### Auto-Approve Path (Exact PO Match, <= $1,000)
Seeded `PO-2026-1001` is for **Acme Cloud Services** totaling **$750.00**.
```bash
curl -X POST http://localhost:3000/api/invoices \
  -H "Content-Type: application/json" \
  -d '{
    "rawPayload": "Vendor: Acme Cloud Services\nInvoice #: INV-2026-001\nPO #: PO-2026-1001\nTotal: $750.00"
  }'
```
Check `GET /api/invoices/<invoiceId>` — it will show `status: "posted"`, all 4 steps in `agent_steps`, and a `ledgerEntry`.

### Human-in-the-Loop (HITL) Path (Amount Mismatch)
Submit an invoice for `PO-2026-1001` with `$920.00` instead of `$750.00`:
```bash
curl -X POST http://localhost:3000/api/invoices \
  -H "Content-Type: application/json" \
  -d '{
    "rawPayload": "Vendor: Acme Cloud Services\nInvoice #: INV-2026-002\nPO #: PO-2026-1001\nTotal: $920.00"
  }'
```
1. List pending approvals: `GET /api/approvals/pending`
2. Approve or reject the paused run:
```bash
curl -X POST http://localhost:3000/api/runs/<runId>/decision \
  -H "Content-Type: application/json" \
  -d '{"decision": "approve", "notes": "Approved shipping surcharge"}'
```

### Run Automated Tests
```bash
npm test
```

---

## API Endpoints
| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/health` | Postgres & Redis health check |
| `POST` | `/api/invoices` | Submit raw invoice & enqueue reconciliation job |
| `GET` | `/api/invoices/:id` | Get invoice, run state, step trace, and ledger entry |
| `GET` | `/api/approvals/pending` | List runs paused at `awaiting_approval` |
| `POST` | `/api/runs/:runId/decision` | Submit `approve` or `reject` decision to resume run |
| `GET` | `/api/metrics` | Aggregate run counts, token usage, and cost metrics |
