import { Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CurrentActor, RequirePermissions } from '../auth/guard';
import { parse } from '../common/validate';
import { StockService } from './stock.service';

const uuid = new ParseUUIDPipe();
const id = z.string().uuid().toLowerCase();
const reason = z.string().trim().min(3).max(300);
const cost = { unitCost: z.string().max(32), currencyCode: z.enum(['YER', 'USD']) };
const Opening = z.object({ variantId: id, reason, quantity: z.number().int().min(1).max(100000).optional(),
  imei: z.string().regex(/^\d{14,16}$/).nullish(), serialNumber: z.string().trim().min(1).max(64).nullish(), ...cost }).strict();
const Request = z.object({ variantId: id, productUnitId: id.nullish(), reason,
  quantityDelta: z.number().int().min(-100000).max(100000).refine((n) => n !== 0) }).strict();
const Approve = z.object(cost).strict().optional();

@Controller('stock')
export class StockController {
  constructor(@Inject(StockService) private readonly stock: StockService) {}

  @RequirePermissions('stock.view') @Get('variants/:id')
  levels(@CurrentActor() a: Actor, @Param('id', uuid) target: string) {
    return this.stock.levels(target, a.permissions.has('cost.view'));
  }

  /** Opening balance is admin only: stock.adjust.approve belongs to ADMIN alone. */
  @RequirePermissions('stock.adjust.approve') @Post('opening')
  opening(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.stock.opening(a.userId, key, parse(Opening, body));
  }

  @RequirePermissions('stock.adjust.request') @Post('adjustments')
  request(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.stock.request(a.userId, key, parse(Request, body));
  }

  @RequirePermissions('stock.adjust.approve') @Get('adjustments')
  pending(@Query('page') page?: string) { return this.stock.pending(parse(z.coerce.number().int().min(1).default(1), page)); }

  @RequirePermissions('stock.adjust.approve') @Post('adjustments/:id/approve') @HttpCode(200)
  approve(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.stock.approve(a.userId, key, target, parse(Approve, body && Object.keys(body).length ? body : undefined));
  }

  @RequirePermissions('stock.adjust.approve') @Post('adjustments/:id/reject') @HttpCode(200)
  reject(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.stock.reject(a.userId, key, target, parse(z.object({ reason }).strict(), body).reason);
  }
}
