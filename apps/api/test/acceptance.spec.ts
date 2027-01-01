import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PrismaService } from '../src/prisma/prisma.service';

if (!process.env.DATABASE_URL?.split('?')[0].endsWith('_test')) throw new Error('Use a *_test database');
const prisma = new PrismaService();
afterAll(() => prisma.$disconnect());

describe('acceptance map (SRS 17)', () => {
  it('covers 17.1 to 17.10 with tests that exist', () => {
    const rows = readFileSync(resolve(__dirname, '../../../ACCEPTANCE.md'), 'utf8')
      .split('\n').filter((l) => l.startsWith('| 17.')).map((l) => l.split('|').map((c) => c.trim()));
    expect(new Set(rows.map((r) => r[1])).size).toBe(10);
    const missing = rows.filter(([, , , file, title]) =>
      !readFileSync(resolve(__dirname, `${file.replaceAll('`', '')}.spec.ts`), 'utf8').includes(title)).map((r) => r[4]);
    expect(missing).toEqual([]);
  });
});

describe('actual money only, no cash shifts (SRS 12.2, 12.3, 17.8)', () => {
  it('has no cash shift tables, and money movements come only from a payment or a disbursement', async () => {
    const shifts = await prisma.$queryRaw<unknown[]>`
      SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename ~ '(shift|cash_register|drawer)'`;
    expect(shifts).toEqual([]);
    const [rule] = await prisma.$queryRaw<{ def: string }[]>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'movements_one_source'`;
    expect(rule.def).toMatch(/num_nonnulls.*paymentId.*disbursementId.*= 1/);
  });
});
