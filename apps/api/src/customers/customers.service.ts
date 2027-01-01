import { Inject, Injectable } from '@nestjs/common';
import { normalizePhone, phoneSearchDigits } from '@phoneshop/shared';
import { hashPassword, revokeSessions } from '../auth/auth.service';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { IdempotencyService } from '../common/idempotency.service';
import { inTransaction, lockRows, Tx } from '../common/transaction';
import type { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { customerGroupIds } from './customer-group';

export interface NewCustomer { fullName: string; phone: string; email?: string | null; allowDuplicate?: boolean }
export type CustomerChanges = Partial<NewCustomer>;
export interface AddressInput { address: string; isDefault?: boolean }

// SRS 15.1: an employee verifies identity, then sets a temporary password.
const SUMMARY = { id: true, fullName: true, phoneNormalized: true } as const;

@Injectable()
export class CustomersService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(IdempotencyService) private readonly idempotency: IdempotencyService) {}

  async resetPassword(actorId: string, customerId: string, temporaryPassword: string) {
    const passwordHash = await hashPassword(temporaryPassword);
    await inTransaction(this.prisma, async (tx) => {
      const account = await tx.customerAccount.findUnique({ where: { customerId }, include: { user: { include: { roles: true } } } });
      if (!account) throw new DomainError('NOT_FOUND', 404);
      // This permission must never reach an employee account.
      if (account.user.roles.length) throw new DomainError('FORBIDDEN', 403);
      await lockRows(tx, 'users', [account.userId]);
      await tx.user.update({ where: { id: account.userId }, data: { passwordHash, mustChangePassword: true, failedLoginCount: 0, lockedUntil: null } });
      await revokeSessions(tx, { userId: account.userId });
      await this.audit.record(tx, { userId: actorId, action: 'PASSWORD_RESET', entityType: 'User', entityId: account.userId });
    });
  }

  /** Returns primary files only; a match on a merged file leads to its primary. */
  async list(q: string, page: number) {
    let match: Prisma.CustomerWhereInput | undefined;
    if (q) {
      const digits = phoneSearchDigits(q);
      if (digits) match = { phoneNormalized: { contains: digits } };
      else {
        // Same database function as the stored column, so the two cannot drift apart.
        const [{ name }] = await this.prisma.$queryRaw<{ name: string }[]>`SELECT normalize_name(${q}) AS name`;
        match = { nameSearch: { contains: name } };
      }
    }
    return this.prisma.customer.findMany({
      where: { mergedIntoCustomerId: null, ...(match && { OR: [match, { mergedFiles: { some: match } }] }) },
      select: SUMMARY, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }], skip: (page - 1) * 50, take: 50,
    });
  }

  async get(id: string) {
    const file = await this.prisma.customer.findUnique({ where: { id }, include: {
      mergedInto: { select: SUMMARY }, mergedFiles: { select: SUMMARY }, account: { select: { id: true } } } });
    if (!file) throw new DomainError('NOT_FOUND', 404);
    const ids = file.mergedIntoCustomerId ? [id] : await customerGroupIds(this.prisma, id);
    const addresses = await this.prisma.customerAddress.findMany({ where: { customerId: { in: ids } }, orderBy: { createdAt: 'asc' } });
    const { account, nameSearch: _, ...rest } = file;
    return { ...rest, hasAccount: !!account,
      // Only the primary file's default counts; addresses of merged files are read-only.
      addresses: addresses.map((a) => ({ id: a.id, address: a.address, own: a.customerId === id, isDefault: a.isDefault && a.customerId === id })) };
  }

  async create(actorId: string, key: string, input: NewCustomer) {
    const phoneNormalized = this.phone(input.phone);
    return this.idempotency.run({ actorKey: `user:${actorId}`, scope: 'customer.create', key, payload: input }, async (tx) => {
      if (!input.allowDuplicate) await this.rejectDuplicate(tx, phoneNormalized);
      const c = await tx.customer.create({ data: { fullName: input.fullName, phoneNormalized, email: input.email || null } });
      await this.audit.record(tx, { userId: actorId, action: 'CUSTOMER_CREATE', entityType: 'Customer', entityId: c.id,
        after: { fullName: c.fullName, phoneNormalized, email: c.email, allowDuplicate: !!input.allowDuplicate } });
      return { id: c.id };
    });
  }

  async update(actorId: string, id: string, input: CustomerChanges) {
    const phoneNormalized = input.phone === undefined ? undefined : this.phone(input.phone);
    await inTransaction(this.prisma, async (tx) => {
      const before = await this.lockPrimary(tx, id);
      if (phoneNormalized && phoneNormalized !== before.phoneNormalized && !input.allowDuplicate)
        await this.rejectDuplicate(tx, phoneNormalized, id);
      const after = await tx.customer.update({ where: { id }, data: {
        fullName: input.fullName, phoneNormalized, email: input.email === undefined ? undefined : input.email || null } });
      const pick = (c: typeof after) => ({ fullName: c.fullName, phoneNormalized: c.phoneNormalized, email: c.email });
      await this.audit.record(tx, { userId: actorId, action: 'CUSTOMER_UPDATE', entityType: 'Customer', entityId: id,
        before: pick(before), after: pick(after) });
    });
  }

  addAddress(actorId: string, key: string, customerId: string, input: AddressInput) {
    return this.idempotency.run({ actorKey: `user:${actorId}`, scope: `customer.address:${customerId}`, key, payload: input }, async (tx) => {
      await this.lockPrimary(tx, customerId);
      const first = (await tx.customerAddress.count({ where: { customerId } })) === 0;
      const isDefault = first || !!input.isDefault;
      if (isDefault) await this.clearDefault(tx, customerId);
      const a = await tx.customerAddress.create({ data: { customerId, address: input.address, isDefault } });
      await this.audit.record(tx, { userId: actorId, action: 'CUSTOMER_ADDRESS_ADD', entityType: 'Customer', entityId: customerId,
        after: { addressId: a.id, address: a.address, isDefault } });
      return { id: a.id };
    });
  }

  async setDefaultAddress(actorId: string, customerId: string, addressId: string) {
    await inTransaction(this.prisma, async (tx) => {
      await this.lockPrimary(tx, customerId);
      await this.ownAddress(tx, customerId, addressId);
      await this.clearDefault(tx, customerId);
      await tx.customerAddress.update({ where: { id: addressId }, data: { isDefault: true } });
      await this.audit.record(tx, { userId: actorId, action: 'CUSTOMER_ADDRESS_DEFAULT', entityType: 'Customer', entityId: customerId,
        after: { addressId } });
    });
  }

  /** Addresses are not financial records; sales keep their own text snapshot (SRS 6.1). */
  async removeAddress(actorId: string, customerId: string, addressId: string) {
    await inTransaction(this.prisma, async (tx) => {
      await this.lockPrimary(tx, customerId);
      const { address } = await this.ownAddress(tx, customerId, addressId);
      await tx.customerAddress.delete({ where: { id: addressId } });
      await this.audit.record(tx, { userId: actorId, action: 'CUSTOMER_ADDRESS_REMOVE', entityType: 'Customer', entityId: customerId,
        before: { addressId, address } });
    });
  }

  /** SRS 3.1. Records stay on their file; only the pointer and the account move. */
  merge(actorId: string, key: string, targetId: string, sourceId: string, verificationNote: string) {
    if (targetId === sourceId) throw new DomainError('MERGE_SAME_CUSTOMER', 400);
    return this.idempotency.run({ actorKey: `user:${actorId}`, scope: `customer.merge:${targetId}`, key,
      payload: { sourceId, verificationNote } }, async (tx) => {
      // One locking statement in id order, so opposite merges cannot deadlock.
      if ((await lockRows(tx, 'customers', [targetId, sourceId])).length !== 2) throw new DomainError('NOT_FOUND', 404);
      const files = await tx.customer.findMany({ where: { id: { in: [targetId, sourceId] } }, include: { account: true } });
      if (files.some((f) => f.mergedIntoCustomerId)) throw new DomainError('CUSTOMER_MERGED', 409);
      const source = files.find((f) => f.id === sourceId)!, target = files.find((f) => f.id === targetId)!;
      if (source.account && target.account) throw new DomainError('MERGE_BOTH_HAVE_ACCOUNTS', 409);

      const earlier = await tx.customer.findMany({ where: { mergedIntoCustomerId: sourceId }, select: { id: true } });
      // No chains: files already merged into the source now point at the target.
      await tx.customer.updateMany({ where: { mergedIntoCustomerId: sourceId }, data: { mergedIntoCustomerId: targetId } });
      await tx.customer.update({ where: { id: sourceId }, data: { mergedIntoCustomerId: targetId } });
      if (source.account) await tx.customerAccount.update({ where: { id: source.account.id }, data: { customerId: targetId } });

      await this.audit.record(tx, { userId: actorId, action: 'CUSTOMER_MERGE', entityType: 'Customer', entityId: sourceId,
        before: { fullName: source.fullName, phoneNormalized: source.phoneNormalized },
        after: { targetId, verificationNote, movedAccountId: source.account?.id ?? null, repointedIds: earlier.map((e) => e.id) } });
      return { id: targetId };
    });
  }

  private phone(input: string): string {
    const p = normalizePhone(input);
    if (!p) throw new DomainError('VALIDATION_FAILED', 400);
    return p;
  }

  /** The advisory lock stops two staff from creating the same number at once. */
  private async rejectDuplicate(tx: Tx, phoneNormalized: string, exceptId?: string) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'customer-phone:' + phoneNormalized}))`;
    const found = await tx.customer.findMany({ where: { phoneNormalized, id: exceptId ? { not: exceptId } : undefined },
      select: { ...SUMMARY, mergedInto: { select: SUMMARY } } });
    const matches = new Map(found.map((f) => { const { mergedInto, ...own } = f; const p = mergedInto ?? own; return [p.id, p]; }));
    if (exceptId) matches.delete(exceptId);
    if (matches.size) throw new DomainError('CUSTOMER_PHONE_EXISTS', 409, { matches: [...matches.values()] });
  }

  private async lockPrimary(tx: Tx, id: string) {
    await lockRows(tx, 'customers', [id]);
    const file = await tx.customer.findUnique({ where: { id } });
    if (!file) throw new DomainError('NOT_FOUND', 404);
    if (file.mergedIntoCustomerId) throw new DomainError('CUSTOMER_MERGED', 409);
    return file;
  }

  private async ownAddress(tx: Tx, customerId: string, id: string) {
    const address = await tx.customerAddress.findFirst({ where: { id, customerId } });
    if (!address) throw new DomainError('NOT_FOUND', 404);
    return address;
  }

  private clearDefault(tx: Tx, customerId: string) {
    return tx.customerAddress.updateMany({ where: { customerId, isDefault: true }, data: { isDefault: false } });
  }
}
