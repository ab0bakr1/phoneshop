import { Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CurrentActor, RequireAny, RequirePermissions } from '../auth/guard';
import { parse } from '../common/validate';
import { RefundsService } from './refunds.service';
import { ReturnsService } from './returns.service';

const uuid = new ParseUUIDPipe();
const id = z.string().uuid().toLowerCase();
const reason = z.string().trim().min(3).max(300);
const Reason = z.object({ reason }).strict();
const Return = z.object({ saleId: id, reason,
  items: z.array(z.object({ saleItemId: id, quantity: z.number().int().min(1).max(10000) }).strict()).min(1).max(50) }).strict();
const Accept = z.object({ items: z.array(z.object({ id, itemCondition: z.string().trim().min(1).max(300),
  restockDecision: z.enum(['RESTOCK', 'DAMAGED']) }).strict()).min(1).max(50) }).strict();
const payout = { method: z.enum(['CASH', 'BANK_TRANSFER']),
  transfer: z.object({ bankAccountId: id, transactionReference: z.string().trim().min(1).max(64),
    transferredAt: z.string().datetime({ offset: true }) }).strict().optional() };
const Payout = z.object(payout).strict();
const Credit = z.object({ ...payout, amount: z.string().max(32), reason }).strict();
const Page = z.coerce.number().int().min(1).default(1);
const ReturnStatus = z.enum(['REQUESTED', 'ACCEPTED', 'REJECTED', 'CANCELLED']).optional();
const RefundStatus = z.enum(['PENDING', 'EXECUTED', 'REVERSED']).optional();

@Controller()
export class ReturnsController {
  constructor(@Inject(ReturnsService) private readonly returns: ReturnsService,
              @Inject(RefundsService) private readonly refunds: RefundsService) {}

  @RequirePermissions('returns.create') @Post('returns')
  create(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.returns.create(a.userId, key, parse(Return, body));
  }

  @RequireAny('returns.create', 'returns.inspect', 'refunds.manage') @Get('returns')
  list(@Query('status') status?: string, @Query('page') page?: string) {
    return this.returns.list(parse(ReturnStatus, status || undefined), parse(Page, page));
  }

  @RequireAny('returns.create', 'returns.inspect', 'refunds.manage') @Get('returns/:id')
  get(@Param('id', uuid) target: string) { return this.returns.get(target); }

  @RequirePermissions('returns.inspect') @Post('returns/:id/accept') @HttpCode(200)
  accept(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.returns.accept(a.userId, key, target.toLowerCase(), parse(Accept, body));
  }

  @RequirePermissions('returns.inspect') @Post('returns/:id/reject') @HttpCode(200)
  reject(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.returns.reject(a.userId, key, target.toLowerCase(), parse(Reason, body).reason);
  }

  @RequirePermissions('returns.create') @Post('returns/:id/cancel') @HttpCode(200)
  cancel(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.returns.cancel(a.userId, key, target.toLowerCase(), parse(Reason, body).reason);
  }

  @RequirePermissions('refunds.manage') @Get('refunds')
  listRefunds(@Query('status') status?: string, @Query('page') page?: string) {
    return this.refunds.list(parse(RefundStatus, status || undefined), parse(Page, page));
  }

  @RequirePermissions('refunds.manage') @Post('refunds/:id/execute') @HttpCode(200)
  execute(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.refunds.execute(a.userId, key, target.toLowerCase(), parse(Payout, body));
  }

  @RequirePermissions('refunds.manage') @Post('payments/:id/refunds')
  fromCredit(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.refunds.fromCredit(a.userId, key, target.toLowerCase(), parse(Credit, body));
  }
}
