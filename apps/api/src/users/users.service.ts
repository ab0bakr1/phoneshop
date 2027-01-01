import { Inject, Injectable } from '@nestjs/common';
import { normalizePhone, PERMISSIONS, ROLE_CODES } from '@phoneshop/shared';
import { hashPassword, revokeSessions } from '../auth/auth.service';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { inTransaction, lockRows, Tx } from '../common/transaction';
import { PrismaService } from '../prisma/prisma.service';

export interface NewEmployee { fullName: string; phone: string; roles: string[]; branchId: string; temporaryPassword: string }
const isUniqueViolation = (e: unknown) => (e as { code?: string }).code === 'P2002';

@Injectable()
export class UsersService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(IdempotencyService) private readonly idempotency: IdempotencyService) {}

  /** Employees only: accounts that have at least one role. */
  list(page: number) {
    return this.prisma.user.findMany({
      where: { roles: { some: {} } }, orderBy: { createdAt: 'desc' }, skip: (page - 1) * 50, take: 50,
      select: { id: true, fullName: true, phoneNormalized: true, isActive: true, branchId: true,
        roles: { select: { role: { select: { code: true } } } } },
    });
  }

  listRoles() { return this.prisma.role.findMany({ select: { code: true, name: true }, orderBy: { code: 'asc' } }); }
  listBranches() { return this.prisma.branch.findMany({ where: { isActive: true }, select: { id: true, name: true } }); }

  async create(actorId: string, key: string, input: NewEmployee) {
    const phoneNormalized = normalizePhone(input.phone);
    if (!phoneNormalized) throw new DomainError('VALIDATION_FAILED', 400);
    const passwordHash = await hashPassword(input.temporaryPassword);
    const { temporaryPassword: _, ...safe } = input; // never keep a fast hash of a password
    try {
      return await this.idempotency.run({ actorKey: `user:${actorId}`, scope: 'user.create', key, payload: safe }, async (tx) => {
        const roles = await this.findRoles(tx, input.roles);
        const branch = await tx.branch.findFirst({ where: { id: input.branchId, isActive: true } });
        if (!branch) throw new DomainError('VALIDATION_FAILED', 400);
        const user = await tx.user.create({ data: {
          fullName: input.fullName, phoneNormalized, passwordHash, branchId: branch.id, mustChangePassword: true,
          roles: { create: roles.map((r) => ({ roleId: r.id })) } } });
        await this.audit.record(tx, { userId: actorId, action: 'USER_CREATE', entityType: 'User', entityId: user.id,
          after: { fullName: user.fullName, phoneNormalized, roles: input.roles } });
        return { id: user.id };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('PHONE_TAKEN', 409);
      throw e;
    }
  }

  setActive(actorId: string, userId: string, isActive: boolean) {
    return this.change(actorId, userId, 'USER_SET_ACTIVE', async (tx, user) => {
      if (!isActive) await this.keepOneAdmin(tx, userId);
      await tx.user.update({ where: { id: userId }, data: { isActive, failedLoginCount: 0, lockedUntil: null } });
      if (!isActive) await revokeSessions(tx, { userId });
      return { before: { isActive: user.isActive }, after: { isActive } };
    });
  }

  setRoles(actorId: string, userId: string, codes: string[]) {
    return this.change(actorId, userId, 'USER_SET_ROLES', async (tx, user) => {
      const roles = await this.findRoles(tx, codes);
      if (!codes.includes('ADMIN')) await this.keepOneAdmin(tx, userId);
      await tx.userRole.deleteMany({ where: { userId } });
      await tx.userRole.createMany({ data: roles.map((r) => ({ userId, roleId: r.id })) });
      return { before: { roles: user.roles.map((r) => r.role.code) }, after: { roles: codes } };
    });
  }

  async resetPassword(actorId: string, userId: string, temporaryPassword: string) {
    const passwordHash = await hashPassword(temporaryPassword);
    await this.change(actorId, userId, 'PASSWORD_RESET', async (tx) => {
      await tx.user.update({ where: { id: userId }, data: {
        passwordHash, mustChangePassword: true, failedLoginCount: 0, lockedUntil: null } });
      await revokeSessions(tx, { userId });
      return {};
    });
  }

  /** Extra grants (SRS 3.4): an additional role. System roles cannot be edited. */
  async createRole(actorId: string, code: string, name: string, permissions: string[]) {
    if ((ROLE_CODES as readonly string[]).includes(code) || permissions.some((p) => !(PERMISSIONS as string[]).includes(p)))
      throw new DomainError('VALIDATION_FAILED', 400);
    try {
      return await inTransaction(this.prisma, async (tx) => {
        const found = await tx.permission.findMany({ where: { code: { in: permissions } } });
        const role = await tx.role.create({ data: { code, name, permissions: { create: found.map((p) => ({ permissionId: p.id })) } } });
        await this.audit.record(tx, { userId: actorId, action: 'ROLE_CREATE', entityType: 'Role', entityId: role.id, after: { code, permissions } });
        return { id: role.id };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw new DomainError('ROLE_CODE_TAKEN', 409);
      throw e;
    }
  }

  private async change(actorId: string, userId: string, action: string,
    work: (tx: Tx, user: { isActive: boolean; roles: { role: { code: string } }[] }) => Promise<{ before?: object; after?: object }>) {
    await inTransaction(this.prisma, async (tx) => {
      // Lock order everywhere: ADMIN role, then user.
      const admin = await tx.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
      await lockRows(tx, 'roles', [admin.id]);
      await lockRows(tx, 'users', [userId]);
      const user = await tx.user.findFirst({ where: { id: userId, roles: { some: {} } }, include: { roles: { include: { role: true } } } });
      if (!user) throw new DomainError('NOT_FOUND', 404);
      const data = await work(tx, user);
      await this.audit.record(tx, { userId: actorId, action, entityType: 'User', entityId: userId, ...data });
    });
  }

  private async findRoles(tx: Tx, codes: string[]) {
    const roles = await tx.role.findMany({ where: { code: { in: codes } } });
    if (codes.length === 0 || roles.length !== new Set(codes).size) throw new DomainError('VALIDATION_FAILED', 400);
    return roles;
  }

  private async keepOneAdmin(tx: Tx, userId: string) {
    const admins = await tx.user.findMany({ where: { isActive: true, roles: { some: { role: { code: 'ADMIN' } } } }, select: { id: true } });
    if (admins.length === 1 && admins[0].id === userId) throw new DomainError('LAST_ADMIN', 409);
  }
}
