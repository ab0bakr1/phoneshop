import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';

/** invoices.saleId now has a foreign key: billing tests need a real sale row. */
export async function testSale(prisma: PrismaService, userId: string) {
  const { id: branchId } = await prisma.branch.findUniqueOrThrow({ where: { code: 'MAIN' } });
  const id = randomUUID();
  await prisma.sale.create({ data: { id, branchId, createdBy: userId, channel: 'STORE', fulfillmentMethod: 'PICKUP',
    currencyCode: 'YER', discountTotal: 0, taxTotal: 0, totalAmount: 0, exchangeRate: 1, totalAmountYER: 0 } });
  return id;
}
