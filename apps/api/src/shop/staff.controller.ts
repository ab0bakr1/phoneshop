import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Post, Query, UploadedFile,
  UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { z } from 'zod';
import { Actor, CurrentActor, RequirePermissions } from '../auth/guard';
import { DomainError } from '../common/errors';
import { parse } from '../common/validate';
import { MAX_FILE_BYTES } from '../files/attachments.service';
import { ShopCatalogService } from './catalog.service';
import { OrdersService } from './orders.service';
import { RequestsService } from './requests.service';

const uuid = new ParseUUIDPipe();
const Page = z.coerce.number().int().min(1).default(1);
const Status = z.enum(['PENDING_CONFIRMATION', 'CONFIRMED', 'COMPLETED', 'CANCELLED', 'EXPIRED']).optional();
const Reason = z.object({ reason: z.string().trim().min(3).max(300) }).strict();
const Complete = z.object({ cashCollected: z.boolean() }).strict();
const Receive = z.object({ conditionOnIntake: z.string().trim().min(1).max(500), accessoriesReceived: z.string().trim().min(1).max(500) }).strict();

@Controller()
export class ShopStaffController {
  constructor(@Inject(OrdersService) private readonly orders: OrdersService,
              @Inject(RequestsService) private readonly requests: RequestsService,
              @Inject(ShopCatalogService) private readonly catalog: ShopCatalogService) {}

  @RequirePermissions('sales.manage') @Get('orders')
  list(@Query('status') status?: string, @Query('page') page?: string) { return this.orders.list(parse(Status, status || undefined), parse(Page, page)); }
  @RequirePermissions('sales.manage') @Get('orders/:id')
  get(@Param('id', uuid) id: string) { return this.orders.get(id); }
  @RequirePermissions('sales.manage') @Post('orders/:id/confirm') @HttpCode(200)
  confirm(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) id: string) {
    return this.orders.confirm(a.userId, key, id.toLowerCase());
  }
  @RequirePermissions('sales.manage') @Post('orders/:id/dispatch') @HttpCode(200)
  dispatch(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) id: string) {
    return this.orders.dispatch(a.userId, key, id.toLowerCase());
  }
  @RequirePermissions('sales.manage') @Post('orders/:id/delivery-failed') @HttpCode(200)
  failed(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) id: string, @Body() body: unknown) {
    return this.orders.deliveryFailed(a.userId, key, id.toLowerCase(), parse(Reason, body).reason);
  }
  @RequirePermissions('sales.manage') @Post('orders/:id/complete') @HttpCode(200)
  complete(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) id: string, @Body() body: unknown) {
    return this.orders.complete(a.userId, a.permissions, key, id.toLowerCase(), parse(Complete, body));
  }
  @RequirePermissions('sales.manage') @Post('orders/:id/cancel') @HttpCode(200)
  cancel(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) id: string, @Body() body: unknown) {
    return this.orders.cancel(a.userId, a.permissions, key, id.toLowerCase(), parse(Reason, body).reason);
  }

  @RequirePermissions('repairs.intake') @Post('repairs/:id/receive') @HttpCode(200)
  receiveRepair(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) id: string, @Body() body: unknown) {
    return this.requests.receive(a.userId, key, 'repair', id.toLowerCase(), parse(Receive, body));
  }
  @RequirePermissions('repairs.intake') @Post('software-requests/:id/receive') @HttpCode(200)
  receiveSoftware(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Param('id', uuid) id: string, @Body() body: unknown) {
    return this.requests.receive(a.userId, key, 'software', id.toLowerCase(), parse(Receive, body));
  }

  @RequirePermissions('products.manage') @Post('products/:id/images')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_FILE_BYTES + 1, files: 1, fields: 0 } }))
  addImage(@CurrentActor() a: Actor, @Param('id', uuid) id: string, @UploadedFile() file?: { buffer: Buffer }) {
    if (!file) throw new DomainError('VALIDATION_FAILED', 400, { key: 'file' });
    return this.catalog.addImage(a.userId, id, file.buffer);
  }
  @RequirePermissions('products.manage') @Delete('product-images/:id') @HttpCode(204)
  removeImage(@CurrentActor() a: Actor, @Param('id', uuid) id: string) { return this.catalog.removeImage(a.userId, id); }
}
