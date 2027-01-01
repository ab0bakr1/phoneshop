import { Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { APPROVAL_CHANNELS, BUYBACK_STATUSES, SELLER_ID_TYPES } from '@phoneshop/shared';
import { z } from 'zod';
import { Actor, CurrentActor, RequirePermissions } from '../auth/guard';
import { parse } from '../common/validate';
import { BuybackService } from './buyback.service';

const uuid = new ParseUUIDPipe();
const id = z.string().uuid().toLowerCase();
const text = (max: number, min = 1) => z.string().trim().min(min).max(max);
const Request = z.object({ customerId: id, deviceDescription: text(300), sellerIdType: z.enum(SELLER_ID_TYPES),
  sellerIdNumber: text(40), ownershipDeclared: z.literal(true) }).strict();
const Inspect = z.object({ variantId: id, imei: z.string().regex(/^\d{14,16}$/).optional(), serialNumber: text(64).optional(),
  condition: text(1000), ownershipCheck: z.enum(['PASSED', 'FAILED']), notes: text(1000).optional() }).strict();
const Offer = z.object({ amount: z.string().max(32), currencyCode: z.enum(['YER', 'USD']), validUntil: z.string().datetime({ offset: true }) }).strict();
const Respond = z.object({ accept: z.boolean(), approvalChannel: z.enum(APPROVAL_CHANNELS), evidenceReference: text(300).optional() }).strict();
const Close = z.object({ status: z.enum(['REJECTED', 'CANCELLED']), reason: text(300, 3) }).strict();
const Reason = z.object({ reason: text(300, 3) }).strict();

@Controller('buyback')
export class BuybackController {
  constructor(@Inject(BuybackService) private readonly buyback: BuybackService) {}

  @RequirePermissions('buyback.manage') @Get()
  list(@Query('status') status?: string, @Query('page') page?: string) {
    return this.buyback.list(parse(z.enum(BUYBACK_STATUSES).optional(), status || undefined), parse(z.coerce.number().int().min(1).default(1), page));
  }

  @RequirePermissions('disbursements.manage') @Get('payables')
  payables() { return this.buyback.payables(); }

  @RequirePermissions('buyback.manage') @Get('variants')
  variants() { return this.buyback.variants(); }

  @RequirePermissions('buyback.manage') @Get(':id')
  get(@Param('id', uuid) t: string) { return this.buyback.get(t.toLowerCase()); }

  @RequirePermissions('buyback.manage') @Post()
  open(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.buyback.open(a.userId, key, parse(Request, body));
  }

  @RequirePermissions('buyback.manage') @Post(':id/inspections')
  inspect(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string, @Body() body: unknown) {
    return this.buyback.inspect(a.userId, key, t.toLowerCase(), parse(Inspect, body));
  }

  @RequirePermissions('buyback.manage') @Post(':id/offers')
  offer(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string, @Body() body: unknown) {
    return this.buyback.offer(a.userId, key, t.toLowerCase(), parse(Offer, body));
  }

  @RequirePermissions('buyback.manage') @Post(':id/offers/:offerId/respond') @HttpCode(200)
  respond(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string,
    @Param('offerId', uuid) o: string, @Body() body: unknown) {
    return this.buyback.respond(a.userId, key, t.toLowerCase(), o.toLowerCase(), parse(Respond, body));
  }

  @RequirePermissions('buyback.manage') @Post(':id/close') @HttpCode(200)
  close(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string, @Body() body: unknown) {
    return this.buyback.close(a.userId, key, t.toLowerCase(), parse(Close, body));
  }

  @RequirePermissions('buyback.manage') @Post(':id/complete') @HttpCode(200)
  complete(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string) {
    return this.buyback.complete(a.userId, key, t.toLowerCase());
  }

  @RequirePermissions('finance.reverse') @Post(':id/reverse') @HttpCode(200)
  reverse(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) t: string, @Body() body: unknown) {
    return this.buyback.reverse(a.userId, key, t.toLowerCase(), parse(Reason, body).reason);
  }
}
