import { Prisma } from '../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';

export type Tx = Prisma.TransactionClient;

/** Deadlock (40P01) or serialization failure (40001): safe to run the whole transaction again. */
export function isRetryable(error: unknown): boolean {
  const e = error as { code?: string; message?: string; meta?: unknown };
  return e?.code === 'P2034' || /40001|40P01|deadlock detected|could not serialize|TransactionWriteConflict/.test(
    `${e?.code} ${e?.message} ${JSON.stringify(e?.meta ?? '')}`);
}

/** SRS 14.11. `work` must touch the database only, because it can run more than once. */
export async function inTransaction<T>(prisma: PrismaService, work: (tx: Tx) => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await prisma.$transaction(work, { maxWait: 5000, timeout: 10000 });
    } catch (error) {
      if (attempt >= attempts || !isRetryable(error)) throw error;
      await new Promise((r) => setTimeout(r, 20 * attempt + Math.random() * 30));
    }
  }
}

/** SELECT ... FOR UPDATE. Table names are a closed list; ids are locked in a fixed order. */
const LOCKABLE = {
  sales: Prisma.raw('"sales"'), repair_tickets: Prisma.raw('"repair_tickets"'), refunds: Prisma.raw('"refunds"'), idempotency_keys: Prisma.raw('"idempotency_keys"'), users: Prisma.raw('"users"'), roles: Prisma.raw('"roles"'),
  customers: Prisma.raw('"customers"'), purchases: Prisma.raw('"purchases"'),
  invoices: Prisma.raw('"invoices"'), payments: Prisma.raw('"payments"'),
  expenses: Prisma.raw('"expenses"'), disbursements: Prisma.raw('"disbursements"'),
  buyback_requests: Prisma.raw('"buyback_requests"'), buyback_transactions: Prisma.raw('"buyback_transactions"'),
  product_units: Prisma.raw('"product_units"'), product_variants: Prisma.raw('"product_variants"'), services: Prisma.raw('"services"'), software_requests: Prisma.raw('"software_requests"') } as const;
export async function lockRows(tx: Tx, table: keyof typeof LOCKABLE, ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM ${LOCKABLE[table]} WHERE "id" = ANY(${ids}::uuid[]) ORDER BY "id" FOR UPDATE`;
  return rows.map((r) => r.id);
}
