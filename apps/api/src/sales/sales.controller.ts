import { Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CurrentActor, RequirePermissions } from '../auth/guard';
import { parse } from '../common/validate';
import { SalesService } from './sales.service';

const uuid = new ParseUUIDPipe();
const id = z.string().uuid().toLowerCase();
const amount = z.string().max(32);
const note = z.string().trim().max(1000);
const Sale = z.object({
  customerId: id.optional(), currencyCode: z.enum(['YER', 'USD']).default('YER'), orderDiscount: amount.optional(),
  items: z.array(z.object({ variantId: id, productUnitId: id.optional(), quantity: z.number().int().min(1).max(10000),
    discountAmount: amount.optional(), warrantyDays: z.number().int().min(0).max(3650).optional(),
    warrantyTerms: note.optional(), warrantyExclusions: note.optional() }).strict()).min(1).max(50),
  payments: z.array(z.object({ method: z.enum(['CASH', 'BANK_TRANSFER']), currencyCode: z.enum(['YER', 'USD']), amount,
    transfer: z.object({ bankAccountId: id, transactionReference: z.string().trim().min(1).max(64),
      transferredAt: z.string().datetime({ offset: true }) }).strict().optional() }).strict()).max(5),
}).strict();
const Cancel = z.object({ reason: z.string().trim().min(3).max(300), goodsReturned: z.literal(true) }).strict();
const Page = z.coerce.number().int().min(1).default(1);

@Controller()
export class SalesController {
  constructor(@Inject(SalesService) private readonly sales: SalesService) {}

  @RequirePermissions('sales.manage') @Post('sales')
  create(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.sales.create(a.userId, a.permissions, key, parse(Sale, body));
  }

  @RequirePermissions('sales.manage') @Post('sales/quote') @HttpCode(200)
  quote(@CurrentActor() a: Actor, @Body() body: unknown) {
    return this.sales.quote(a.userId, a.permissions, parse(Sale, body));
  }

  @RequirePermissions('sales.manage') @Get('sales')
  list(@Query('page') page?: string) { return this.sales.list(parse(Page, page)); }

  @RequirePermissions('invoices.view') @Get('sales/:id')
  get(@CurrentActor() a: Actor, @Param('id', uuid) target: string) {
    return this.sales.get(target, a.permissions.has('cost.view'));
  }

  @RequirePermissions('invoices.cancel') @Post('sales/:id/cancel') @HttpCode(200)
  cancel(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.sales.cancel(a.userId, key, target.toLowerCase(), parse(Cancel, body));
  }

  @RequirePermissions('invoices.view') @Get('warranties')
  warranties(@Query('q') q?: string) { return this.sales.warranties(parse(z.string().trim().min(3).max(40), q)); }
}
