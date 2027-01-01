import { Inject, Injectable } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';

type Row = { id: string; currencyCode: string; due: Prisma.Decimal };

/** Totals are per document currency: adding YER to USD would need a rate nobody approved. */
function section(rows: Row[]) {
  const totals: Record<string, Prisma.Decimal> = {};
  for (const r of rows) totals[r.currencyCode] = (totals[r.currencyCode] ?? new Prisma.Decimal(0)).plus(r.due);
  return { rows: rows.map((r) => ({ ...r, due: r.due.toFixed(2) })),
    totals: Object.fromEntries(Object.entries(totals).map(([c, v]) => [c, v.toFixed(2)])) };
}

@Injectable()
export class ReportsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  /**
   * SRS 12.1, estimated profit in YER. Revenue without tax: sales when handed over; repair and software
   * when the device is handed back, or at closing if it never arrived. Dates are Aden days, inclusive.
   */
  async profit(from: string, to: string) {
    const start = new Date(`${from}T00:00:00+03:00`), end = new Date(new Date(`${to}T00:00:00+03:00`).getTime() + 86_400_000);
    const [r] = await this.prisma.$queryRaw<Record<string, Prisma.Decimal>[]>`
      WITH jobs AS (
        SELECT t.id, coalesce((SELECT max("handedAt") FROM repair_handovers WHERE "repairTicketId" = t.id),
            CASE WHEN t."receivedAt" IS NULL THEN (SELECT max("changedAt") FROM repair_status_history
              WHERE "repairTicketId" = t.id AND "toStatus" IN ('REJECTED','UNREPAIRABLE','CANCELLED')) END) AS at
          FROM repair_tickets t
        UNION ALL
        SELECT t.id, coalesce((SELECT max("handedAt") FROM software_handovers WHERE "softwareRequestId" = t.id),
            CASE WHEN t."receivedAt" IS NULL THEN (SELECT max("changedAt") FROM software_status_history
              WHERE "softwareRequestId" = t.id AND "toStatus" IN ('REJECTED','UNREPAIRABLE','CANCELLED')) END)
          FROM software_requests t),
      sold AS (SELECT id, coalesce("completedAt", "createdAt") AS at FROM sales WHERE status = 'COMPLETED'),
      billed AS (
        SELECT i."totalAmountYER" - i."taxTotal" * i."exchangeRate" AS net FROM invoices i
          LEFT JOIN sold s ON s.id = i."saleId" LEFT JOIN jobs j ON j.id = coalesce(i."repairTicketId", i."softwareRequestId")
          WHERE i.status = 'ISSUED' AND coalesce(s.at, j.at) >= ${start} AND coalesce(s.at, j.at) < ${end}),
      returned AS (
        SELECT (ri.amount - si."taxAmount" * ri.quantity / si.quantity) * sr."exchangeRate" AS net,
          CASE WHEN ri."restockDecision" = 'RESTOCK' THEN ri.quantity * coalesce(si."unitCostSnapshot", 0) ELSE 0 END AS cost
          FROM sales_returns sr JOIN sales_return_items ri ON ri."salesReturnId" = sr.id JOIN sale_items si ON si.id = ri."saleItemId"
          WHERE sr.status = 'ACCEPTED' AND sr."inspectedAt" >= ${start} AND sr."inspectedAt" < ${end})
      SELECT
        round(coalesce((SELECT sum(net) FROM billed), 0), 2) AS revenue,
        round(coalesce((SELECT sum(net) FROM returned), 0), 2) AS returns,
        round(coalesce((SELECT sum(si.quantity * coalesce(si."unitCostSnapshot", 0)) FROM sale_items si JOIN sold s ON s.id = si."saleId"
            WHERE s.at >= ${start} AND s.at < ${end}), 0) - coalesce((SELECT sum(cost) FROM returned), 0), 2) AS "goodsCost",
        round(coalesce((SELECT sum(CASE m."movementType" WHEN 'REPAIR_PART' THEN 1 ELSE -1 END * abs(m.quantity) * coalesce(m."unitCostYER", 0))
            FROM stock_movements m JOIN jobs j ON j.id = m."sourceId"
            WHERE m."movementType" IN ('REPAIR_PART','REPAIR_PART_RETURN') AND j.at >= ${start} AND j.at < ${end}), 0), 2) AS "partsCost",
        round(coalesce((SELECT sum(CASE "movementType" WHEN 'ADJUSTMENT_OUT' THEN 1 ELSE -1 END * abs(quantity) * coalesce("unitCostYER", 0))
            FROM stock_movements WHERE "movementType" IN ('ADJUSTMENT_OUT','ADJUSTMENT_IN')
            AND "createdAt" >= ${start} AND "createdAt" < ${end}), 0), 2) AS "stockLoss",
        round(coalesce((SELECT sum(e."amountYER" - coalesce((SELECT sum("amountYER") FROM unit_cost_adjustments WHERE "expenseId" = e.id), 0))
            FROM expenses e WHERE e.status = 'RECORDED' AND e."incurredAt" >= ${start} AND e."incurredAt" < ${end}), 0), 2) AS expenses,
        -- Gain is positive: more YER came in, or less went out, than the document was booked at.
        round(coalesce((SELECT sum(gain) FROM (
          SELECT a."allocatedAmount" * p."exchangeRate" - a."invoiceCurrencyAmount" * i."exchangeRate" AS gain, p."paidAt" AS at
            FROM payment_allocations a JOIN payments p ON p.id = a."paymentId" JOIN invoices i ON i.id = a."invoiceId"
            WHERE a."reversedAt" IS NULL AND p.status = 'CONFIRMED'
          UNION ALL SELECT rf.amount * p."exchangeRate" - rf."amountYER", d."paidAt"
            FROM refunds rf JOIN payments p ON p.id = rf."paymentId" JOIN disbursements d ON d.id = rf."disbursementId" WHERE rf.status = 'EXECUTED'
          UNION ALL SELECT a."documentCurrencyAmount" * doc.rate - a."allocatedAmount" * d."exchangeRate", d."paidAt"
            FROM disbursements d JOIN (
              SELECT "disbursementId", "allocatedAmount", "documentCurrencyAmount", "purchaseId" AS doc, 'P' AS kind FROM purchase_payment_allocations WHERE "reversedAt" IS NULL
              UNION ALL SELECT "disbursementId", "allocatedAmount", "documentCurrencyAmount", "expenseId", 'E' FROM expense_payment_allocations WHERE "reversedAt" IS NULL
              UNION ALL SELECT "disbursementId", "allocatedAmount", "documentCurrencyAmount", "buybackTransactionId", 'B' FROM buyback_payment_allocations WHERE "reversedAt" IS NULL
            ) a ON a."disbursementId" = d.id
            JOIN (
              SELECT r."purchaseId" AS doc, 'P' AS kind, sum(ri."receivedQuantity" * pi."unitCost" * r."exchangeRate")
                  / nullif(sum(ri."receivedQuantity" * pi."unitCost"), 0) AS rate
                FROM purchase_receipts r JOIN purchase_receipt_items ri ON ri."receiptId" = r.id
                JOIN purchase_items pi ON pi.id = ri."purchaseItemId" WHERE r."reversedAt" IS NULL GROUP BY 1
              UNION ALL SELECT id, 'E', "exchangeRate" FROM expenses
              UNION ALL SELECT id, 'B', "exchangeRate" FROM buyback_transactions
            ) doc ON doc.doc = a.doc AND doc.kind = a.kind
            WHERE d.status = 'CONFIRMED') x WHERE at >= ${start} AND at < ${end}), 0), 2) AS "exchangeDifference"`;
    const profit = r.revenue.minus(r.returns).minus(r.goodsCost).minus(r.partsCost).minus(r.stockLoss).minus(r.expenses);
    return Object.fromEntries(Object.entries({ ...r, profit }).map(([k, v]) => [k, v.toFixed(2)]));
  }

  /** SRS 12.1: open balances now. RepeatableRead so the four lists describe the same moment. */
  balances() {
    return this.prisma.$transaction(async (tx) => {
      // SRS 11.2: remaining = total - accepted returns - live allocations.
      const customers = await tx.$queryRaw<Row[]>`
        SELECT * FROM (SELECT i.id, i."currencyCode", i."totalAmount"
          - coalesce((SELECT sum("totalAmount") FROM sales_returns WHERE "invoiceId" = i.id AND status = 'ACCEPTED'), 0)
          - coalesce((SELECT sum("invoiceCurrencyAmount") FROM payment_allocations WHERE "invoiceId" = i.id AND "reversedAt" IS NULL), 0) AS due
          FROM invoices i WHERE i.status <> 'CANCELLED') x WHERE due > 0 ORDER BY id`;
      // SRS 10.2: only what arrived is owed; reversed receipts and allocations do not count.
      const suppliers = await tx.$queryRaw<Row[]>`
        SELECT * FROM (SELECT p.id, p."currencyCode",
          coalesce((SELECT sum(ri."receivedQuantity" * pi."unitCost") FROM purchase_receipts r
            JOIN purchase_receipt_items ri ON ri."receiptId" = r.id JOIN purchase_items pi ON pi.id = ri."purchaseItemId"
            WHERE r."purchaseId" = p.id AND r."reversedAt" IS NULL), 0)
          - coalesce((SELECT sum("documentCurrencyAmount") FROM purchase_payment_allocations WHERE "purchaseId" = p.id AND "reversedAt" IS NULL), 0) AS due
          FROM purchases p) x WHERE due > 0 ORDER BY id`;
      // SRS 9.2: reversed buybacks are not owed.
      const buybacks = await tx.$queryRaw<Row[]>`
        SELECT * FROM (SELECT b.id, b."currencyCode", b."agreedAmount"
          - coalesce((SELECT sum("documentCurrencyAmount") FROM buyback_payment_allocations WHERE "buybackTransactionId" = b.id AND "reversedAt" IS NULL), 0) AS due
          FROM buyback_transactions b WHERE b.status = 'COMPLETED') x WHERE due > 0 ORDER BY id`;
      const refunds = await tx.$queryRaw<Row[]>`
        SELECT id, "currencyCode", amount AS due FROM refunds WHERE status = 'PENDING' ORDER BY id`;
      // Money received that no invoice or refund holds is still the customer's.
      const credit = await tx.$queryRaw<Row[]>`
        SELECT * FROM (SELECT p.id, p."currencyCode", p.amount
          - coalesce((SELECT sum("allocatedAmount") FROM payment_allocations WHERE "paymentId" = p.id AND "reversedAt" IS NULL), 0)
          - coalesce((SELECT sum(amount) FROM refunds WHERE "paymentId" = p.id AND status IN ('PENDING','EXECUTED')), 0) AS due
          FROM payments p WHERE p.status = 'CONFIRMED') x WHERE due > 0 ORDER BY id`;
      return { unallocatedCredit: section(credit), receivables: section(customers), supplierPayables: section(suppliers),
        buybackPayables: section(buybacks), pendingRefunds: section(refunds) };
    }, { isolationLevel: 'RepeatableRead' });
  }
}
