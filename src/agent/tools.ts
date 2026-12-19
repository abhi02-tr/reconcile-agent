import type { Pool } from 'pg';
import { withTransaction } from '../db/pool.js';
import type {
  Discrepancy,
  ExtractedInvoice,
  PurchaseOrderRecord,
  VendorRecord,
} from './schemas.js';

export async function lookupVendor(pool: Pool, vendorName: string): Promise<VendorRecord | null> {
  const res = await pool.query<{
    id: string;
    name: string;
    tax_id: string | null;
    payment_terms_days: number;
    risk_tier: 'low' | 'medium' | 'high';
  }>(
    `SELECT id, name, tax_id, payment_terms_days, risk_tier
     FROM vendors
     WHERE LOWER(name) = LOWER($1)
     LIMIT 1`,
    [vendorName.trim()]
  );

  if (res.rowCount === 0) return null;
  const row = res.rows[0];
  return {
    id: row.id,
    name: row.name,
    taxId: row.tax_id,
    paymentTermsDays: row.payment_terms_days,
    riskTier: row.risk_tier,
  };
}

export async function lookupPurchaseOrder(
  pool: Pool,
  poNumber: string | null | undefined
): Promise<PurchaseOrderRecord | null> {
  if (!poNumber) return null;

  const res = await pool.query<{
    id: string;
    po_number: string;
    vendor_id: string;
    currency: string;
    total_amount: string;
    status: 'open' | 'partially_billed' | 'closed';
    line_items: Array<{ description: string; quantity: number; unitPrice: number }>;
  }>(
    `SELECT id, po_number, vendor_id, currency, total_amount, status, line_items
     FROM purchase_orders
     WHERE UPPER(po_number) = UPPER($1)
     LIMIT 1`,
    [poNumber.trim()]
  );

  if (res.rowCount === 0) return null;
  const row = res.rows[0];
  return {
    id: row.id,
    poNumber: row.po_number,
    vendorId: row.vendor_id,
    currency: row.currency,
    totalAmount: Number(row.total_amount),
    status: row.status,
    lineItems: row.line_items,
  };
}

export async function checkDuplicateInvoice(
  pool: Pool,
  invoiceNumber: string,
  vendorName: string,
  excludeInvoiceId: string
): Promise<boolean> {
  const res = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count
     FROM invoices
     WHERE LOWER(invoice_number) = LOWER($1)
       AND LOWER(vendor_name) = LOWER($2)
       AND id <> $3
       AND status IN ('awaiting_approval', 'approved', 'posted')`,
    [invoiceNumber.trim(), vendorName.trim(), excludeInvoiceId]
  );

  return Number(res.rows[0]?.count ?? 0) > 0;
}

export function computeDiscrepancies(
  extracted: ExtractedInvoice,
  vendor: VendorRecord | null,
  po: PurchaseOrderRecord | null,
  isDuplicate: boolean
): Discrepancy[] {
  const discrepancies: Discrepancy[] = [];

  if (isDuplicate) {
    discrepancies.push({
      code: 'DUPLICATE_INVOICE',
      severity: 'critical',
      message: `Invoice ${extracted.invoiceNumber} from ${extracted.vendorName} already exists in active or posted state.`,
    });
  }

  if (!vendor) {
    discrepancies.push({
      code: 'UNKNOWN_VENDOR',
      severity: 'high',
      message: `Vendor "${extracted.vendorName}" is not registered in the vendor master table.`,
      actual: extracted.vendorName,
    });
  } else if (vendor.riskTier === 'high') {
    discrepancies.push({
      code: 'HIGH_RISK_VENDOR',
      severity: 'medium',
      message: `Vendor "${vendor.name}" is flagged as high risk and requires manual sign-off.`,
      actual: vendor.riskTier,
    });
  }

  if (!extracted.poNumber) {
    discrepancies.push({
      code: 'MISSING_PO',
      severity: 'high',
      message: 'Invoice does not reference a Purchase Order number.',
    });
  } else if (!po) {
    discrepancies.push({
      code: 'PO_NOT_FOUND',
      severity: 'high',
      message: `Purchase Order "${extracted.poNumber}" was not found.`,
      actual: extracted.poNumber,
    });
  } else {
    if (po.status === 'closed') {
      discrepancies.push({
        code: 'PO_ALREADY_CLOSED',
        severity: 'critical',
        message: `Purchase Order ${po.poNumber} is already closed.`,
        expected: 'open',
        actual: po.status,
      });
    }

    if (vendor && po.vendorId !== vendor.id) {
      discrepancies.push({
        code: 'VENDOR_PO_MISMATCH',
        severity: 'critical',
        message: `PO ${po.poNumber} belongs to a different vendor than "${vendor.name}".`,
      });
    }

    if (po.currency.toUpperCase() !== extracted.currency.toUpperCase()) {
      discrepancies.push({
        code: 'CURRENCY_MISMATCH',
        severity: 'high',
        message: `Currency mismatch: PO is ${po.currency}, invoice is ${extracted.currency}.`,
        expected: po.currency,
        actual: extracted.currency,
      });
    }

    const diff = Math.abs(extracted.totalAmount - po.totalAmount);
    const pctDiff = po.totalAmount > 0 ? diff / po.totalAmount : 1;
    if (pctDiff > 0.01) {
      discrepancies.push({
        code: 'AMOUNT_MISMATCH',
        severity: pctDiff > 0.1 ? 'high' : 'medium',
        message: `Invoice total ($${extracted.totalAmount.toFixed(2)}) differs from PO ${po.poNumber} ($${po.totalAmount.toFixed(2)}) by ${(pctDiff * 100).toFixed(1)}%.`,
        expected: po.totalAmount.toFixed(2),
        actual: extracted.totalAmount.toFixed(2),
      });
    }
  }

  return discrepancies;
}

export async function postLedgerEntry(
  pool: Pool,
  params: {
    invoiceId: string;
    runId: string;
    vendorId: string | null;
    poId: string | null;
    amount: number;
    currency: string;
  }
): Promise<string> {
  return withTransaction(async (client) => {
    // Idempotent insert: if already posted for this invoice, return existing entry id
    const ledgerRes = await client.query<{ id: string }>(
      `INSERT INTO ledger_entries (invoice_id, run_id, vendor_id, po_id, amount, currency)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (invoice_id) DO UPDATE SET invoice_id = EXCLUDED.invoice_id
       RETURNING id`,
      [
        params.invoiceId,
        params.runId,
        params.vendorId,
        params.poId,
        params.amount,
        params.currency,
      ]
    );

    await client.query(
      `UPDATE invoices SET status = 'posted', updated_at = NOW() WHERE id = $1`,
      [params.invoiceId]
    );

    if (params.poId) {
      await client.query(
        `UPDATE purchase_orders SET status = 'closed' WHERE id = $1`,
        [params.poId]
      );
    }

    return ledgerRes.rows[0].id;
  }, pool);
}
