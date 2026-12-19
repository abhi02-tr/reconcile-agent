import { describe, expect, it } from 'vitest';
import type { ExtractedInvoice, PurchaseOrderRecord, VendorRecord } from '../src/agent/schemas.js';
import { computeDiscrepancies } from '../src/agent/tools.js';

const baseVendor: VendorRecord = {
  id: 'v-1',
  name: 'Acme Cloud Services',
  taxId: 'US-94-3829104',
  paymentTermsDays: 30,
  riskTier: 'low',
};

const basePo: PurchaseOrderRecord = {
  id: 'po-1',
  poNumber: 'PO-2026-1001',
  vendorId: 'v-1',
  currency: 'USD',
  totalAmount: 750,
  status: 'open',
  lineItems: [{ description: 'Cluster', quantity: 1, unitPrice: 750 }],
};

const baseInvoice: ExtractedInvoice = {
  vendorName: 'Acme Cloud Services',
  invoiceNumber: 'INV-100',
  poNumber: 'PO-2026-1001',
  currency: 'USD',
  lineItems: [{ description: 'Cluster', quantity: 1, unitPrice: 750 }],
  subtotal: 750,
  taxAmount: 0,
  totalAmount: 750,
};

describe('computeDiscrepancies', () => {
  it('returns empty array for exact match with low-risk vendor', () => {
    const result = computeDiscrepancies(baseInvoice, baseVendor, basePo, false);
    expect(result).toEqual([]);
  });

  it('flags amount mismatch exceeding 1% tolerance', () => {
    const result = computeDiscrepancies(
      { ...baseInvoice, totalAmount: 900 },
      baseVendor,
      basePo,
      false
    );
    expect(result.map((d) => d.code)).toContain('AMOUNT_MISMATCH');
  });

  it('flags unknown vendor, missing PO, and duplicate invoice', () => {
    const result = computeDiscrepancies(
      { ...baseInvoice, poNumber: null },
      null,
      null,
      true
    );
    const codes = result.map((d) => d.code);
    expect(codes).toContain('DUPLICATE_INVOICE');
    expect(codes).toContain('UNKNOWN_VENDOR');
    expect(codes).toContain('MISSING_PO');
  });

  it('flags currency mismatch and high-risk vendor', () => {
    const result = computeDiscrepancies(
      { ...baseInvoice, currency: 'EUR' },
      { ...baseVendor, riskTier: 'high' },
      basePo,
      false
    );
    const codes = result.map((d) => d.code);
    expect(codes).toContain('HIGH_RISK_VENDOR');
    expect(codes).toContain('CURRENCY_MISMATCH');
  });
});
