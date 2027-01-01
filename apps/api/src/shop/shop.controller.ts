import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query, Res, StreamableFile,
  UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { z } from 'zod';
import { Actor, Authenticated, CurrentActor, Public } from '../auth/guard';
import { DomainError } from '../common/errors';
import { parse } from '../common/validate';
import { MAX_FILE_BYTES } from '../files/attachments.service';
import { AccountService } from './account.service';
import { ShopCatalogService } from './catalog.service';
import { OrdersService } from './orders.service';
import { RequestsService } from './requests.service';
import { RateLimit } from '../common/rate-limit';

const uuid = new ParseUUIDPipe();
const id = z.string().uuid().toLowerCase();
const text = (max: number) => z.string().trim().min(1).max(max);
const channel = z.enum(['WEBSITE', 'MOBILE_APP']).default('WEBSITE');
const Page = z.coerce.number().int().min(1).default(1);
const Register = z.object({ fullName: text(100), phone: z.string().max(32), password: z.string().min(8).max(128),
  language: z.enum(['ar', 'en']).optional(), code: z.string().regex(/^\d{6}$/).optional(), skipVerification: z.boolean().optional() }).strict();
const Order = z.object({ channel, fulfillmentMethod: z.enum(['PICKUP', 'DELIVERY']),
  paymentMethod: z.enum(['CASH', 'CASH_ON_DELIVERY', 'BANK_TRANSFER']),
  items: z.array(z.object({ variantId: id, quantity: z.number().int().min(1).max(10) }).strict()).min(1).max(20),
  delivery: z.object({ recipientName: text(100), recipientPhone: text(32), address: text(500) }).strict().optional() }).strict();
const Transfer = z.object({ bankAccountId: id, transactionReference: text(64), transferredAt: z.string().datetime({ offset: true }),
  currencyCode: z.enum(['YER', 'USD']), amount: z.string().max(32) }).strict();
const Kind = z.enum(['repair', 'software']);
const Request = z.object({ channel, deviceBrand: text(60), deviceModel: text(60), imei: z.string().trim().max(20).optional(),
  problemDescription: text(1000) }).strict();
const Approve = z.object({ estimateId: id, channel }).strict();
interface Upload { buffer: Buffer; originalname: string }
const file = () => UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE_BYTES + 1, files: 1, fields: 0 } }));
const required = (f?: Upload) => { if (!f) throw new DomainError('VALIDATION_FAILED', 400, { key: 'file' }); return f; };

/** Anyone: registration and the catalog (SRS 3.1). */
@Controller('shop')
export class ShopPublicController {
  constructor(@Inject(AccountService) private readonly account: AccountService,
              @Inject(ShopCatalogService) private readonly catalog: ShopCatalogService) {}

  @Public() @RateLimit('register') @Post('register') @HttpCode(200)
  register(@Body() body: unknown) { return this.account.register(parse(Register, body)); }

  @Public() @Get('products')
  products(@Query('q') q?: string, @Query('page') page?: string) {
    return this.catalog.products(parse(z.string().trim().max(60).optional(), q), parse(Page, page));
  }
  @Public() @Get('products/:id')
  product(@Param('id', uuid) target: string) { return this.catalog.product(target); }

  @Public() @Get('services')
  services() { return this.catalog.services(); }

  @Public() @Get('checkout-info')
  info() { return this.catalog.checkoutInfo(); }

  @Public() @Get('images/:id')
  async image(@Param('id', uuid) target: string, @Res({ passthrough: true }) res: { setHeader(n: string, v: string): void }) {
    const f = await this.catalog.image(target);
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('cache-control', 'public, max-age=86400');
    res.setHeader('cache-control', 'public, max-age=3600');
    return new StreamableFile(f.data, { type: f.mimeType });
  }
}

/** A signed-in customer. Each service resolves the customer from the session and refuses employees. */
@Authenticated()
@Controller('shop/me')
export class ShopCustomerController {
  constructor(@Inject(AccountService) private readonly account: AccountService,
              @Inject(OrdersService) private readonly orders: OrdersService,
              @Inject(RequestsService) private readonly requests: RequestsService) {}

  @Get() me(@CurrentActor() a: Actor) { return this.account.me(a.userId); }
  @Post('addresses') addAddress(@CurrentActor() a: Actor, @Body() body: unknown) {
    return this.account.addAddress(a.userId, parse(z.object({ address: text(500) }).strict(), body).address);
  }
  @Delete('addresses/:id') @HttpCode(204) removeAddress(@CurrentActor() a: Actor, @Param('id', uuid) target: string) {
    return this.account.removeAddress(a.userId, target);
  }
  @Get('bank-accounts') banks(@CurrentActor() a: Actor) { return this.orders.bankAccounts(a.userId); }

  @Get('orders') list(@CurrentActor() a: Actor, @Query('page') page?: string) { return this.orders.mine(a.userId, parse(Page, page)); }
  @Post('orders') create(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.orders.create(a.userId, key, parse(Order, body));
  }
  @Get('orders/:id') get(@CurrentActor() a: Actor, @Param('id', uuid) target: string) { return this.orders.getMine(a.userId, target); }
  @Post('orders/:id/cancel') @HttpCode(200)
  cancel(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string) {
    return this.orders.cancelMine(a.userId, key, target.toLowerCase());
  }
  @Post('orders/:id/transfers')
  transfer(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.orders.transfer(a.userId, key, target.toLowerCase(), parse(Transfer, body));
  }
  @Post('orders/:id/transfers/:paymentId/proof') @file()
  proof(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) target: string,
    @Param('paymentId', uuid) paymentId: string, @UploadedFile() upload?: Upload) {
    const f = required(upload);
    return this.orders.proof(a.userId, key, target.toLowerCase(), paymentId.toLowerCase(), f.buffer,
      Buffer.from(f.originalname, 'latin1').toString('utf8'));
  }

  @Get('requests') mine(@CurrentActor() a: Actor) { return this.requests.mine(a.userId); }
  @Post('requests/:kind')
  request(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('kind') kind: string, @Body() body: unknown) {
    return this.requests.create(a.userId, key, parse(Kind, kind), parse(Request, body));
  }
  @Get('requests/:kind/:id') one(@CurrentActor() a: Actor, @Param('kind') kind: string, @Param('id', uuid) target: string) {
    return this.requests.get(a.userId, parse(Kind, kind), target);
  }
  @Post('requests/:kind/:id/approve') @HttpCode(200)
  approve(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('kind') kind: string,
    @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.requests.approve(a.userId, key, parse(Kind, kind), target.toLowerCase(), parse(Approve, body));
  }
  @Post('requests/:kind/:id/decline') @HttpCode(200)
  decline(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('kind') kind: string,
    @Param('id', uuid) target: string, @Body() body: unknown) {
    return this.requests.decline(a.userId, key, parse(Kind, kind), target.toLowerCase(), parse(z.object({ estimateId: id }).strict(), body).estimateId);
  }
  @Post('requests/:kind/:id/cancel') @HttpCode(200)
  cancelRequest(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('kind') kind: string, @Param('id', uuid) target: string) {
    return this.requests.cancel(a.userId, key, parse(Kind, kind), target.toLowerCase());
  }
}
