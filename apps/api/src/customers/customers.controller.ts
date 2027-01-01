import { Body, Controller, Delete, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CurrentActor, RequirePermissions } from '../auth/guard';
import { parse } from '../common/validate';
import { CustomersService } from './customers.service';

const Customer = z.object({ fullName: z.string().trim().min(2).max(100), phone: z.string().max(32),
  email: z.union([z.string().trim().email().max(254), z.literal('')]).nullish(), allowDuplicate: z.boolean().optional() });
const Address = z.object({ address: z.string().trim().min(3).max(300), isDefault: z.boolean().optional() });
const Merge = z.object({ sourceId: z.string().uuid().toLowerCase(), verificationNote: z.string().trim().min(5).max(500) });
const uuid = new ParseUUIDPipe();

@Controller('customers')
export class CustomersController {
  constructor(@Inject(CustomersService) private readonly customers: CustomersService) {}

  @RequirePermissions('customers.view') @Get()
  list(@Query('q') q?: string, @Query('page') page?: string) {
    return this.customers.list(parse(z.string().trim().max(100).default(''), q), parse(z.coerce.number().int().min(1).default(1), page));
  }

  @RequirePermissions('customers.view') @Get(':id')
  get(@Param('id', uuid) id: string) { return this.customers.get(id); }

  @RequirePermissions('customers.manage') @Post()
  create(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.customers.create(a.userId, key, parse(Customer, body));
  }

  @RequirePermissions('customers.manage') @Patch(':id') @HttpCode(204)
  async update(@CurrentActor() a: Actor, @Param('id', uuid) id: string, @Body() body: unknown) {
    await this.customers.update(a.userId, id, parse(Customer.partial(), body));
  }

  @RequirePermissions('customers.manage') @Post(':id/addresses')
  addAddress(@CurrentActor() a: Actor, @Param('id', uuid) id: string, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.customers.addAddress(a.userId, key, id, parse(Address, body));
  }

  @RequirePermissions('customers.manage') @Put(':id/addresses/:addressId/default') @HttpCode(204)
  async setDefault(@CurrentActor() a: Actor, @Param('id', uuid) id: string, @Param('addressId', uuid) addressId: string) {
    await this.customers.setDefaultAddress(a.userId, id, addressId);
  }

  @RequirePermissions('customers.manage') @Delete(':id/addresses/:addressId') @HttpCode(204)
  async removeAddress(@CurrentActor() a: Actor, @Param('id', uuid) id: string, @Param('addressId', uuid) addressId: string) {
    await this.customers.removeAddress(a.userId, id, addressId);
  }

  @RequirePermissions('customers.reset_password') @Post(':id/reset-password') @HttpCode(204)
  async resetPassword(@CurrentActor() a: Actor, @Param('id', uuid) id: string, @Body() body: unknown) {
    const b = parse(z.object({ temporaryPassword: z.string().min(8).max(128) }).strict(), body);
    await this.customers.resetPassword(a.userId, id, b.temporaryPassword);
  }

  @RequirePermissions('customers.merge') @Post(':id/merge') @HttpCode(200)
  merge(@CurrentActor() a: Actor, @Param('id', uuid) id: string, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    const m = parse(Merge, body);
    return this.customers.merge(a.userId, key, id.toLowerCase(), m.sourceId, m.verificationNote);
  }
}
