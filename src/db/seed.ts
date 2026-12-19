import { fileURLToPath } from 'node:url';
import { pool } from './pool.js';
import { logger } from '../utils/logger.js';

export async function seedDatabase(): Promise<void> {
  const vendors = [
    {
      name: 'Acme Cloud Services',
      taxId: 'US-94-3829104',
      paymentTermsDays: 30,
      riskTier: 'low',
    },
    {
      name: 'Northstar Logistics',
      taxId: 'US-22-9104482',
      paymentTermsDays: 45,
      riskTier: 'medium',
    },
    {
      name: 'Apex Hardware Supply',
      taxId: 'US-77-5501923',
      paymentTermsDays: 15,
      riskTier: 'high',
    },
  ];

  const vendorIds: Record<string, string> = {};

  for (const v of vendors) {
    const res = await pool.query<{ id: string }>(
      `INSERT INTO vendors (name, tax_id, payment_terms_days, risk_tier)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (name) DO UPDATE SET
         tax_id = EXCLUDED.tax_id,
         payment_terms_days = EXCLUDED.payment_terms_days,
         risk_tier = EXCLUDED.risk_tier
       RETURNING id`,
      [v.name, v.taxId, v.paymentTermsDays, v.riskTier]
    );
    vendorIds[v.name] = res.rows[0].id;
  }

  const purchaseOrders = [
    {
      poNumber: 'PO-2026-1001',
      vendorId: vendorIds['Acme Cloud Services'],
      currency: 'USD',
      lineItems: [
        { description: 'Managed Kubernetes Cluster', quantity: 1, unitPrice: 450.0 },
        { description: 'Postgres Dedicated Storage (500GB)', quantity: 2, unitPrice: 150.0 },
      ],
      totalAmount: 750.0,
      status: 'open',
    },
    {
      poNumber: 'PO-2026-1002',
      vendorId: vendorIds['Northstar Logistics'],
      currency: 'USD',
      lineItems: [
        { description: 'Freight Shipping - West Coast', quantity: 4, unitPrice: 320.0 },
      ],
      totalAmount: 1280.0,
      status: 'open',
    },
    {
      poNumber: 'PO-2026-1003',
      vendorId: vendorIds['Apex Hardware Supply'],
      currency: 'USD',
      lineItems: [
        { description: 'NVMe Enterprise SSD 4TB', quantity: 5, unitPrice: 280.0 },
      ],
      totalAmount: 1400.0,
      status: 'open',
    },
  ];

  for (const po of purchaseOrders) {
    await pool.query(
      `INSERT INTO purchase_orders (po_number, vendor_id, currency, line_items, total_amount, status)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6)
       ON CONFLICT (po_number) DO UPDATE SET
         vendor_id = EXCLUDED.vendor_id,
         line_items = EXCLUDED.line_items,
         total_amount = EXCLUDED.total_amount,
         status = EXCLUDED.status`,
      [
        po.poNumber,
        po.vendorId,
        po.currency,
        JSON.stringify(po.lineItems),
        po.totalAmount,
        po.status,
      ]
    );
  }

  logger.info('Seeded vendors and purchase orders');
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  seedDatabase()
    .then(() => pool.end())
    .catch((err) => {
      logger.error({ err }, 'Seed failed');
      process.exit(1);
    });
}
