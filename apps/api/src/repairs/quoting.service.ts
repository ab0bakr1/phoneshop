import { Inject, Injectable } from '@nestjs/common';
import { CurrencyCode, parseAmount } from '@phoneshop/shared';
import { InvoicesService, paidByInvoice } from '../billing/invoices.service';
import { PaymentsService } from '../billing/payments.service';
import { DomainError } from '../common/errors';
import { lockRows, Tx } from '../common/transaction';
import { Prisma } from '../generated/prisma/client';

export type Owner = { repairTicketId: string } | { softwareRequestId: string };
export type CloseStatus = 'REJECTED' | 'UNREPAIRABLE' | 'CANCELLED';
export interface NewEstimate {
  currencyCode: CurrencyCode; validUntil: string; closesAs?: CloseStatus;
  items: { itemType: 'SERVICE' | 'PART'; serviceId?: string; description: string; quantity: number; unitPrice: string; discountAmount?: string }[];
}
export interface Approval { estimateId: string; approvalChannel: 'IN_STORE' | 'PHONE' | 'WHATSAPP' | 'WEBSITE' | 'MOBILE_APP'; evidenceReference?: string }
/** `free`: warranty rework. `softwareOnly`: a standalone request has no parts. */
export interface QuoteRules { free: boolean; softwareOnly: boolean }

const invalid = (key: string) => new DomainError('VALIDATION_FAILED', 400, { key });

/**
 * Quotes, approval and billing, shared by repair tickets and software requests so that
 * SRS 8.3 and 14.8 are written once. The caller holds the owner's row lock and checks its status.
 */
@Injectable()
export class QuotingService {
  constructor(@Inject(InvoicesService) private readonly invoices: InvoicesService,
              @Inject(PaymentsService) private readonly payments: PaymentsService) {}

  latest(tx: Tx, owner: Owner) {
    return tx.repairEstimate.findFirst({ where: owner, orderBy: { version: 'desc' }, include: { items: { orderBy: { position: 'asc' } } } });
  }

  activeInvoice(tx: Tx, owner: Owner) {
    return tx.invoice.findFirst({ where: { ...owner, status: 'ISSUED' } });
  }

  /** SRS 8.3: a new version supersedes the pending one. */
  async create(tx: Tx, userId: string, permissions: Set<string>, owner: Owner, input: NewEstimate, rules: QuoteRules) {
    const validUntil = new Date(input.validUntil);
    if (!(validUntil.getTime() > Date.now())) throw invalid('validUntil');
    if (!input.items.length) throw invalid('items');
    const active = await this.activeInvoice(tx, owner);
    if (active && active.currencyCode !== input.currencyCode) throw invalid('currencyCode');
    const money = (value: string) => {
      const parsed = parseAmount(value, input.currencyCode, true);
      if (parsed === null) throw invalid('amount');
      return new Prisma.Decimal(parsed);
    };
    let total = new Prisma.Decimal(0);
    const items = [];
    for (const [position, item] of input.items.entries()) {
      const unitPrice = money(item.unitPrice), discountAmount = money(item.discountAmount ?? '0');
      const net = unitPrice.times(item.quantity).minus(discountAmount);
      if (!Number.isInteger(item.quantity) || item.quantity < 1 || net.lt(0)) throw invalid('items');
      if (rules.softwareOnly && item.itemType !== 'SERVICE') throw invalid('items');
      if (discountAmount.gt(0) && !permissions.has('discounts.grant')) throw new DomainError('FORBIDDEN', 403);
      if (item.serviceId) {
        const service = await tx.service.findUnique({ where: { id: item.serviceId } });
        if (!service) throw new DomainError('NOT_FOUND', 404);
        if (!service.isActive) throw new DomainError('ITEM_INACTIVE', 409);
        if (rules.softwareOnly && service.serviceType !== 'SOFTWARE') throw invalid('serviceId');
      }
      total = total.plus(net);
      items.push({ ...item, position, unitPrice, discountAmount });
    }
    // Warranty rework is always free; every other quote, fees included, charges something.
    if (total.isZero() !== rules.free || (rules.free && input.closesAs)) throw invalid('amount');
    const previous = await this.latest(tx, owner);
    await tx.repairEstimate.updateMany({ where: { ...owner, status: 'PENDING' }, data: { status: 'SUPERSEDED' } });
    const row = await tx.repairEstimate.create({ data: { ...owner, version: (previous?.version ?? 0) + 1,
      closesAs: input.closesAs, currencyCode: input.currencyCode, totalAmount: total, validUntil, createdBy: userId,
      items: { create: items } } });
    return { id: row.id, version: row.version };
  }

  /** SRS 8.3, 14.8: approval, invoice (and replacement of the old one) commit together. */
  async approve(tx: Tx, userId: string, owner: Owner, customerId: string, input: Approval) {
    const estimate = await this.latest(tx, owner);
    if (!estimate || estimate.id !== input.estimateId || estimate.status !== 'PENDING') throw new DomainError('ESTIMATE_OUTDATED', 409);
    if (estimate.validUntil <= new Date()) throw new DomainError('ESTIMATE_EXPIRED', 409);
    const old = await this.activeInvoice(tx, owner);
    let allocations: Awaited<ReturnType<PaymentsService['detach']>> = [];
    if (old) {
      allocations = await this.payments.detach(tx, old.id);
      await this.invoices.cancelIn(tx, userId, old.id, `replaced by estimate v${estimate.version}`);
    }
    const customer = await tx.customer.findUniqueOrThrow({ where: { id: customerId } });
    const invoice = await this.invoices.issue(tx, userId, {
      source: owner, customerId: customer.mergedIntoCustomerId ?? customer.id,
      currencyCode: estimate.currencyCode as CurrencyCode, replacesInvoiceId: old?.id,
      items: estimate.items.map((i) => ({ description: i.description, itemType: i.itemType as 'SERVICE' | 'PART',
        quantity: i.quantity, unitPrice: i.unitPrice.toFixed(), discountAmount: i.discountAmount.toFixed(),
        serviceId: i.serviceId ?? undefined })),
    });
    if (old) await this.payments.carryOver(tx, userId, allocations, invoice.id, `replacement of ${old.invoiceNumber}`);
    await tx.repairEstimate.update({ where: { id: estimate.id }, data: { status: 'APPROVED', invoiceId: invoice.id } });
    await tx.repairEstimateApproval.create({ data: { ...input, recordedBy: userId } });
    return { closesAs: estimate.closesAs as CloseStatus | null, invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber };
  }

  /** SRS 17.6: the latest version is approved and its invoice stands. */
  async authorized(tx: Tx, owner: Owner) {
    const estimate = await this.latest(tx, owner);
    const invoice = await this.activeInvoice(tx, owner);
    return estimate?.status === 'APPROVED' && !!invoice && estimate.invoiceId === invoice.id;
  }

  /** The shop is owed nothing: the money stays as credit on its payment (SRS 7.3). */
  async dropOpen(tx: Tx, userId: string, owner: Owner, reason: string) {
    await tx.repairEstimate.updateMany({ where: { ...owner, status: 'PENDING' }, data: { status: 'REJECTED' } });
    const invoice = await this.activeInvoice(tx, owner);
    if (invoice) await this.invoices.cancelIn(tx, userId, invoice.id, reason);
  }

  async hasBalance(tx: Tx, owner: Owner) {
    const invoice = await this.activeInvoice(tx, owner);
    if (!invoice) return false;
    await lockRows(tx, 'invoices', [invoice.id]);
    const paid = (await paidByInvoice(tx, [invoice.id])).get(invoice.id) ?? new Prisma.Decimal(0);
    return paid.lt(invoice.totalAmount);
  }
}
