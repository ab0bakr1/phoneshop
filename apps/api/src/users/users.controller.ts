import { Body, Controller, Get, Headers, HttpCode, Inject, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { z } from 'zod';
import { Actor, CurrentActor, RequirePermissions } from '../auth/guard';
import { parse } from '../common/validate';
import { UsersService } from './users.service';

const password = z.string().min(8).max(128);
const roles = z.array(z.string().max(50)).min(1).max(10);
const Employee = z.object({ fullName: z.string().trim().min(2).max(100), phone: z.string().max(32), roles,
  branchId: z.string().uuid(), temporaryPassword: password });
const NewRole = z.object({ code: z.string().regex(/^[A-Z][A-Z0-9_]{2,49}$/), name: z.string().trim().min(2).max(100),
  permissions: z.array(z.string()).min(1) });

@Controller()
export class UsersController {
  constructor(@Inject(UsersService) private readonly users: UsersService) {}

  @RequirePermissions('users.manage') @Get('users')
  list(@Query('page') page?: string) { return this.users.list(parse(z.coerce.number().int().min(1).default(1), page)); }

  @RequirePermissions('users.manage') @Get('roles')
  roles() { return this.users.listRoles(); }

  @RequirePermissions('users.manage') @Get('branches')
  branches() { return this.users.listBranches(); }

  @RequirePermissions('users.manage') @Post('users')
  create(@CurrentActor() a: Actor, @Headers('idempotency-key') key: string, @Body() body: unknown) {
    return this.users.create(a.userId, key, parse(Employee, body));
  }

  @RequirePermissions('users.manage') @Patch('users/:id/active') @HttpCode(204)
  async active(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    await this.users.setActive(a.userId, id, parse(z.object({ isActive: z.boolean() }), body).isActive);
  }

  @RequirePermissions('users.manage', 'roles.manage') @Put('users/:id/roles') @HttpCode(204)
  async setRoles(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    await this.users.setRoles(a.userId, id, parse(z.object({ roles }), body).roles);
  }

  @RequirePermissions('users.manage') @Post('users/:id/reset-password') @HttpCode(204)
  async reset(@CurrentActor() a: Actor, @Param('id', ParseUUIDPipe) id: string, @Body() body: unknown) {
    await this.users.resetPassword(a.userId, id, parse(z.object({ temporaryPassword: password }), body).temporaryPassword);
  }

  @RequirePermissions('roles.manage') @Post('roles')
  createRole(@CurrentActor() a: Actor, @Body() body: unknown) {
    const r = parse(NewRole, body);
    return this.users.createRole(a.userId, r.code, r.name, r.permissions);
  }
}
