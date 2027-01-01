import { Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CurrentActor, RequirePermissions } from '../auth/guard';
import { parse } from '../common/validate';
import { PurchasesService } from './purchases.service';
import { SuppliersService } from './suppliers.service';

const uuid = new ParseUUIDPipe();
const id = z.string().uuid().toLowerCase();
const name = z.string().trim().min(1).max(100);
const phone = z.string().trim().max(30).nullish();
const Supplier = z.object({ name, phone }).strict();
const SupplierPatch = z.object({ name: name.optional(), phone, isActive: z.boolean().optional() }).strict();
const quantity = z.number().int().min(1).max(100000);
const Order = z.object({ supplierId: id, currencyCode: z.enum(['YER', 'USD']), supplierInvoiceNumber: z.string().trim().min(1).max(64).nullish(),
  items: z.array(z.object({ variantId: id, quantity, unitCost: z.string().max(32) }).strict()).min(1).max(100) }).strict();
const Unit = z.object({ imei: z.string().regex(/^\d{14,16}$/).nullish(), serialNumber: z.string().trim().min(1).max(64).nullish() }).strict();
// 200 devices per receipt keeps the transaction well inside its timeout.
const Receipt = z.object({ lines: z.array(z.object({ purchaseItemId: id, quantity: quantity.optional(), units: z.array(Unit).min(1).max(200).optional() })
  .strict()).min(1).max(100) }).strict().refine((r) => r.lines.reduce((n, l) => n + (l.units?.length ?? 0), 0) <= 200);
const Reason = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
const Status = z.enum(['DRAFT', 'ORDERED', 'PARTIALLY_RECEIVED', 'RECEIVED', 'CLOSED', 'CANCELLED']).optional();

/** SRS 3.4, 6.3: every read shows costs, so it also needs cost.view. */
@Controller()
export class PurchasingController {
  constructor(@Inject(SuppliersService) private readonly suppliers: SuppliersService,
              @Inject(PurchasesService) private readonly purchases: PurchasesService) {}

  @RequirePermissions('purchases.view') @Get('suppliers')
  listSuppliers() { return this.suppliers.list(); }

  @RequirePermissions('purchases.manage') @Post('suppliers')
  addSupplier(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.suppliers.create(a.userId, key, parse(Supplier, body));
  }

  @RequirePermissions('purchases.manage') @Patch('suppliers/:id') @HttpCode(204)
  async updateSupplier(@CurrentActor() a: Actor, @Param('id', uuid) target: string, @Body() body: unknown) {
    await this.suppliers.update(a.userId, target, parse(SupplierPatch, body));
  }

  @RequirePermissions('purchases.view', 'cost.view') @Get('purchases')
  list(@Query('status') status?: string, @Query('page') page?: string) {
    return this.purchases.list(parse(Status, status || undefined), parse(z.coerce.number().int().min(1).default(1), page));
  }

  @RequirePermissions('purchases.view', 'cost.view') @Get('purchases/:id')
  get(@Param('id', uuid) target: string) { return this.purchases.get(target); }

  @RequirePermissions('purchases.manage') @Post('purchases')
  create(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.purchases.create(a.userId, key, parse(Order, body));
  }

  @RequirePermissions('purchases.manage') @Put('purchases/:id')
  update(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.purchases.update(a.userId, key, target.toLowerCase(), parse(Order, body));
  }

  @RequirePermissions('purchases.manage') @Post('purchases/:id/order') @HttpCode(200)
  order(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string) {
    return this.purchases.order(a.userId, key, target.toLowerCase());
  }

  @RequirePermissions('purchases.manage') @Post('purchases/:id/cancel') @HttpCode(200)
  cancel(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.purchases.cancel(a.userId, key, target.toLowerCase(), parse(Reason, body).reason);
  }

  @RequirePermissions('purchases.manage') @Post('purchases/:id/close') @HttpCode(200)
  close(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.purchases.close(a.userId, key, target.toLowerCase(), parse(Reason, body).reason);
  }

  @RequirePermissions('purchases.manage') @Post('purchases/:id/receipts')
  receive(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.purchases.receive(a.userId, key, target.toLowerCase(), parse(Receipt, body).lines);
  }

  @RequirePermissions('purchases.manage') @Post('purchase-receipts/:id/reverse') @HttpCode(200)
  reverse(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.purchases.reverse(a.userId, key, target.toLowerCase(), parse(Reason, body).reason);
  }
}
