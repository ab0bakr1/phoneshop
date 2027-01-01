import { Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { EXPENSE_CATEGORIES } from '@phoneshop/shared';
import { z } from 'zod';
import { Actor, CurrentActor, RequirePermissions } from '../auth/guard';
import { parse } from '../common/validate';
import { DeviceCostsService } from './device-costs.service';
import { DisbursementsService } from './disbursements.service';
import { ExpensesService } from './expenses.service';

const uuid = new ParseUUIDPipe();
const id = z.string().uuid().toLowerCase();
const amount = z.string().max(32);
const date = z.string().datetime({ offset: true });
const currencyCode = z.enum(['YER', 'USD']);
const Lines = z.array(z.object({ documentId: id, amount }).strict()).min(1).max(50);
const Disbursement = z.object({ method: z.enum(['CASH', 'BANK_TRANSFER']), currencyCode, amount, purpose: z.enum(['PURCHASE', 'EXPENSE', 'BUYBACK']),
  allocations: Lines, transfer: z.object({ bankAccountId: id, transactionReference: z.string().trim().min(1).max(64), transferredAt: date }).strict().optional(),
}).strict();
const Expense = z.object({ category: z.enum(EXPENSE_CATEGORIES), description: z.string().trim().min(3).max(300), amount, currencyCode, incurredAt: date }).strict();
const Reason = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
const Part = z.object({ variantId: id, quantity: z.number().int().min(1).max(1000) }).strict();
const Service = z.object({ expenseId: id, amount }).strict();
const Page = z.coerce.number().int().min(1).default(1);

@Controller()
export class FinanceController {
  constructor(@Inject(DisbursementsService) private readonly disbursements: DisbursementsService,
              @Inject(ExpensesService) private readonly expenses: ExpensesService,
              @Inject(DeviceCostsService) private readonly costs: DeviceCostsService) {}

  @RequirePermissions('disbursements.manage') @Get('disbursements')
  listDisbursements(@Query('page') page?: string) { return this.disbursements.list(parse(Page, page)); }

  @RequirePermissions('disbursements.manage') @Post('disbursements')
  record(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.disbursements.record(a.userId, key, parse(Disbursement, body));
  }

  @RequirePermissions('disbursements.manage') @Post('disbursements/:id/allocations') @HttpCode(200)
  allocate(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.disbursements.allocate(a.userId, key, target.toLowerCase(), parse(z.object({ allocations: Lines }).strict(), body).allocations);
  }

  @RequirePermissions('finance.reverse') @Post('disbursements/:id/reverse') @HttpCode(200)
  reverse(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.disbursements.reverse(a.userId, key, target.toLowerCase(), parse(Reason, body).reason);
  }

  @RequirePermissions('expenses.manage') @Get('expenses')
  listExpenses(@Query('page') page?: string) { return this.expenses.list(parse(Page, page)); }

  @RequirePermissions('expenses.manage') @Post('expenses')
  addExpense(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.expenses.create(a.userId, key, parse(Expense, body));
  }

  @RequirePermissions('expenses.manage') @Post('expenses/:id/cancel') @HttpCode(200)
  cancelExpense(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.expenses.cancel(a.userId, key, target.toLowerCase(), parse(Reason, body).reason);
  }

  @RequirePermissions('cost.view') @Get('product-units/:id/costs')
  getCosts(@Param('id', uuid) target: string) { return this.costs.get(target); }

  @RequirePermissions('cost.view', 'cost.parts') @Post('product-units/:id/costs/part')
  addPart(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.costs.addPart(a.userId, key, target.toLowerCase(), parse(Part, body));
  }

  @RequirePermissions('cost.view', 'expenses.manage') @Post('product-units/:id/costs/service')
  addService(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.costs.addService(a.userId, key, target.toLowerCase(), parse(Service, body));
  }

  @RequirePermissions('cost.view') @Post('cost-adjustments/:id/reverse') @HttpCode(200)
  reverseCost(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.costs.reverse(a.userId, a.permissions, key, target.toLowerCase(), parse(Reason, body).reason);
  }
}
