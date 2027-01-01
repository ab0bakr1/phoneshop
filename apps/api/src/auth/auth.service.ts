import { Inject, Injectable } from '@nestjs/common';
import { normalizePhone } from '@phoneshop/shared';
import * as argon2 from 'argon2';
import { randomUUID } from 'node:crypto';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { inTransaction, lockRows, Tx } from '../common/transaction';
import { PrismaService } from '../prisma/prisma.service';
import { ClientType, csrfMatches, hashToken, newRefreshToken, REFRESH_DAYS, signAccess } from './tokens';

const MAX_FAILURES = 5, LOCK_MINUTES = 15;
export const hashPassword = (p: string) => argon2.hash(p, { type: argon2.argon2id });
const dummyHash = hashPassword('timing-equalizer');

export const revokeSessions = (tx: Tx, where: { userId?: string; familyId?: string | { not: string } }) =>
  tx.authSession.updateMany({ where: { ...where, revokedAt: null }, data: { revokedAt: new Date() } });

@Injectable()
export class AuthService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(AuditService) private readonly audit: AuditService) {}

  async login(phone: string, password: string, clientType: ClientType, deviceName?: string) {
    const phoneNormalized = normalizePhone(phone) ?? '';
    const found = await this.prisma.user.findUnique({ where: { phoneNormalized }, select: { id: true } });
    if (!found) {
      await argon2.verify(await dummyHash, password);
      throw new DomainError('LOGIN_FAILED', 401);
    }
    // Failures are returned, not thrown, so the counter is committed.
    const tokens = await inTransaction(this.prisma, async (tx) => {
      await lockRows(tx, 'users', [found.id]);
      const user = await tx.user.findUniqueOrThrow({ where: { id: found.id } });
      if (!user.isActive || (user.lockedUntil && user.lockedUntil > new Date())) return null;
      const who = { userId: user.id, entityType: 'User', entityId: user.id };
      if (!(await argon2.verify(user.passwordHash, password))) {
        const failures = user.failedLoginCount + 1;
        const lock = failures >= MAX_FAILURES;
        await tx.user.update({ where: { id: user.id }, data: {
          failedLoginCount: lock ? 0 : failures,
          lockedUntil: lock ? new Date(Date.now() + LOCK_MINUTES * 60000) : null } });
        if (lock) await this.audit.record(tx, { ...who, action: 'LOGIN_LOCKED' });
        return null;
      }
      await tx.user.update({ where: { id: user.id }, data: { failedLoginCount: 0, lockedUntil: null } });
      await this.audit.record(tx, { ...who, action: 'LOGIN' });
      const expiresAt = new Date(Date.now() + REFRESH_DAYS[clientType] * 86400000);
      return this.issue(tx, { userId: user.id, familyId: randomUUID(), clientType, deviceName, expiresAt });
    });
    if (!tokens) throw new DomainError('LOGIN_FAILED', 401);
    return tokens;
  }

  /** Rotation. A used token revokes the whole family. `csrf` is required for web. */
  async refresh(refreshToken: string, clientType: ClientType, csrf?: unknown) {
    const found = await this.prisma.authSession.findUnique({ where: { refreshTokenHash: hashToken(refreshToken) } });
    if (!found || found.clientType !== clientType) throw new DomainError('UNAUTHENTICATED', 401);
    if (clientType === 'WEB' && !csrfMatches(found.familyId, csrf)) throw new DomainError('CSRF_FAILED', 403);

    const tokens = await inTransaction(this.prisma, async (tx) => {
      await lockRows(tx, 'users', [found.userId]);
      const session = await tx.authSession.findUniqueOrThrow({ where: { id: found.id }, include: { user: true } });
      if (session.revokedAt) {
        const revoked = await revokeSessions(tx, { familyId: session.familyId });
        if (revoked.count > 0) await this.audit.record(tx, {
          userId: session.userId, action: 'REFRESH_REUSE', entityType: 'AuthSession', entityId: session.familyId });
        return null;
      }
      if (session.expiresAt <= new Date() || !session.user.isActive) return null;
      await tx.authSession.update({ where: { id: session.id }, data: { revokedAt: new Date(), lastUsedAt: new Date() } });
      return this.issue(tx, { userId: session.userId, familyId: session.familyId, clientType,
        deviceName: session.deviceName ?? undefined, expiresAt: session.expiresAt }); // no extension
    });
    if (!tokens) throw new DomainError('UNAUTHENTICATED', 401);
    return tokens;
  }

  async logout(userId: string, familyId: string) {
    await inTransaction(this.prisma, async (tx) => {
      await lockRows(tx, 'users', [userId]);
      await revokeSessions(tx, { familyId });
    });
  }

  async changePassword(userId: string, familyId: string, current: string, next: string) {
    const passwordHash = await hashPassword(next);
    await inTransaction(this.prisma, async (tx) => {
      await lockRows(tx, 'users', [userId]);
      const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
      if (current === next || !(await argon2.verify(user.passwordHash, current))) throw new DomainError('VALIDATION_FAILED', 400);
      await tx.user.update({ where: { id: userId }, data: { passwordHash, mustChangePassword: false } });
      await revokeSessions(tx, { userId, familyId: { not: familyId } });
      await this.audit.record(tx, { userId, action: 'PASSWORD_CHANGE', entityType: 'User', entityId: userId });
    });
  }

  private async issue(tx: Tx, s: { userId: string; familyId: string; clientType: ClientType; deviceName?: string; expiresAt: Date }) {
    const refreshToken = newRefreshToken();
    await tx.authSession.create({ data: { ...s, refreshTokenHash: hashToken(refreshToken) } });
    return { accessToken: signAccess(s.userId, s.familyId), refreshToken, familyId: s.familyId, expiresAt: s.expiresAt };
  }
}
