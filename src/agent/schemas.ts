import { z } from 'zod';

export const LineItemSchema = z.object({
  description: z.string().min(1),
  quantity: z.number().nonnegative(),
  unitPrice: z.number().nonnegative(),
  lineTotal: z.number().nonnegative().optional(),
});

export const ExtractedInvoiceSchema = z.object({
  vendorName: z.string().min(1),
  invoiceNumber: z.string().min(1),
  poNumber: z.string().nullable().optional(),
  currency: z.string().min(3).max(3).default('USD'),
  lineItems: z.array(LineItemSchema).default([]),
  subtotal: z.number().nonnegative(),
  taxAmount: z.number().nonnegative().default(0),
  totalAmount: z.number().nonnegative(),
  invoiceDate: z.string().optional(),
});

export type ExtractedInvoice = z.infer<typeof ExtractedInvoiceSchema>;

export const DiscrepancySchema = z.object({
  code: z.enum([
    'UNKNOWN_VENDOR',
    'HIGH_RISK_VENDOR',
    'MISSING_PO',
    'PO_NOT_FOUND',
    'PO_ALREADY_CLOSED',
    'VENDOR_PO_MISMATCH',
    'CURRENCY_MISMATCH',
    'AMOUNT_MISMATCH',
    'DUPLICATE_INVOICE',
  ]),
  severity: z.enum(['low', 'medium', 'high', 'critical']),
  message: z.string(),
  expected: z.string().optional(),
  actual: z.string().optional(),
});

export type Discrepancy = z.infer<typeof DiscrepancySchema>;

export const PolicyDecisionSchema = z.object({
  action: z.enum(['auto_approve', 'require_approval']),
  confidence: z.number().min(0).max(1),
  summary: z.string().min(1),
});

export type PolicyDecision = z.infer<typeof PolicyDecisionSchema>;

export interface VendorRecord {
  id: string;
  name: string;
  taxId: string | null;
  paymentTermsDays: number;
  riskTier: 'low' | 'medium' | 'high';
}

export interface PurchaseOrderRecord {
  id: string;
  poNumber: string;
  vendorId: string;
  currency: string;
  totalAmount: number;
  status: 'open' | 'partially_billed' | 'closed';
  lineItems: Array<{ description: string; quantity: number; unitPrice: number }>;
}

export interface AgentRunState {
  extracted?: ExtractedInvoice;
  vendor?: VendorRecord | null;
  purchaseOrder?: PurchaseOrderRecord | null;
  isDuplicate?: boolean;
  discrepancies?: Discrepancy[];
  policyDecision?: PolicyDecision;
  ledgerEntryId?: string;
}
