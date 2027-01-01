import { Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CurrentActor, RequirePermissions } from '../auth/guard';
import { isUniqueViolation } from '../catalog/price';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { parse } from '../common/validate';
import { PrismaService } from '../prisma/prisma.service';
import { InvoicesService } from './invoices.service';
import { PaymentsService } from './payments.service';

const uuid = new ParseUUIDPipe();
const id = z.string().uuid().toLowerCase();
const amount = z.string().max(32);
const date = z.string().datetime({ offset: true });
const Allocations = z.array(z.object({ invoiceId: id, amount }).strict()).min(1).max(50);
const Payment = z.object({ method: z.enum(['CASH', 'CASH_ON_DELIVERY', 'BANK_TRANSFER']), currencyCode: z.enum(['YER', 'USD']),
  amount, allocations: Allocations,
  transfer: z.object({ bankAccountId: id, transactionReference: z.string().trim().min(1).max(64), transferredAt: date }).strict().optional(),
}).strict();
const Verify = z.object({ transferredAt: date.optional(), keepExcessAsCredit: z.boolean().optional() }).strict();
const Reason = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
const text = z.string().trim().min(1).max(100);
const Account = z.object({ bankName: text, accountName: text, accountNumber: text }).strict();
const AccountPatch = z.object({ isActive: z.boolean() }).strict();
const Status = z.enum(['PENDING', 'CONFIRMED', 'REJECTED', 'REVERSED']).optional();
const Page = z.coerce.number().int().min(1).default(1);

@Controller()
export class BillingController {
  constructor(@Inject(InvoicesService) private readonly invoices: InvoicesService,
              @Inject(PaymentsService) private readonly payments: PaymentsService,
              @Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(IdempotencyService) private readonly idem: IdempotencyService,
              @Inject(AuditService) private readonly audit: AuditService) {}

  @RequirePermissions('invoices.view') @Get('invoices')
  listInvoices(@Query('page') page?: string, @Query('customerId') customerId?: string) {
    return this.invoices.list(parse(Page, page), parse(id.optional(), customerId || undefined));
  }

  @RequirePermissions('invoices.view') @Get('invoices/:id')
  getInvoice(@CurrentActor() a: Actor, @Param('id', uuid) target: string) {
    return this.invoices.get(target, a.permissions.has('cost.view'));
  }

  @RequirePermissions('invoices.cancel') @Post('invoices/:id/cancel') @HttpCode(200)
  async cancel(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    // A sale invoice is cancelled only with its sale, or the goods would stay sold (SRS 14.6).
    const invoice = await this.prisma.invoice.findUnique({ where: { id: target.toLowerCase() } });
    if (invoice?.saleId) throw new DomainError('SALE_INVOICE_CANCEL', 409);
    // Likewise a repair invoice: cancelling it alone would leave approved work unbilled (SRS 8.3).
    if (invoice?.repairTicketId) throw new DomainError('REPAIR_INVOICE_CANCEL', 409);
    if (invoice?.softwareRequestId) throw new DomainError('SOFTWARE_INVOICE_CANCEL', 409);
    return this.invoices.cancel(a.userId, key, target.toLowerCase(), parse(Reason, body).reason);
  }

  @RequirePermissions('invoices.view') @Get('payments')
  listPayments(@Query('status') status?: string, @Query('page') page?: string) {
    return this.payments.list(parse(Status, status || undefined), parse(Page, page));
  }

  @RequirePermissions('payments.record_cash') @Post('payments')
  record(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.payments.record(a.userId, key, parse(Payment, body));
  }

  @RequirePermissions('payments.verify_transfer') @Post('payments/:id/verify') @HttpCode(200)
  verify(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.payments.verify(a.userId, key, target.toLowerCase(), parse(Verify, body));
  }

  @RequirePermissions('payments.verify_transfer') @Post('payments/:id/reject') @HttpCode(200)
  reject(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.payments.reject(a.userId, key, target.toLowerCase(), parse(Reason, body).reason);
  }

  @RequirePermissions('payments.verify_transfer') @Post('payments/:id/allocations') @HttpCode(200)
  allocate(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.payments.allocate(a.userId, key, target.toLowerCase(), parse(z.object({ allocations: Allocations }).strict(), body).allocations);
  }

  @RequirePermissions('finance.reverse') @Post('payments/:id/reverse') @HttpCode(200)
  reverse(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.payments.reverse(a.userId, key, target.toLowerCase(), parse(Reason, body).reason);
  }

  @RequirePermissions('invoices.view') @Get('bank-accounts')
  accounts() { return this.prisma.bankAccount.findMany({ orderBy: [{ bankName: 'asc' }, { id: 'asc' }] }); }

  @RequirePermissions('settings.manage') @Post('bank-accounts')
  async addAccount(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    const data = parse(Account, body);
    try {
      return await this.idem.run({ actorKey: a.userId, scope: 'bank-account.create', key, payload: data }, async (tx) => {
        const row = await tx.bankAccount.create({ data });
        await this.audit.record(tx, { userId: a.userId, action: 'bank_account.create', entityType: 'bank_account', entityId: row.id, after: data });
        return { id: row.id };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('NAME_TAKEN', 409);
      throw e;
    }
  }

  @RequirePermissions('settings.manage') @Patch('bank-accounts/:id') @HttpCode(204)
  async updateAccount(@CurrentActor() a: Actor, @Param('id', uuid) target: string, @Body() body: unknown) {
    const data = parse(AccountPatch, body);
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.bankAccount.updateMany({ where: { id: target }, data });
      if (!count) throw new DomainError('NOT_FOUND', 404);
      await this.audit.record(tx, { userId: a.userId, action: 'bank_account.update', entityType: 'bank_account', entityId: target, after: data });
    });
  }
}
