import { Inject, Injectable } from '@nestjs/common';
import { Locale, normalizePhone } from '@phoneshop/shared';
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { hashPassword } from '../auth/auth.service';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { inTransaction, lockRows, Tx } from '../common/transaction';
import { PrismaService } from '../prisma/prisma.service';
import { customerOf } from './customer';
import { OTP_SENDER, OtpSender } from './otp';

export interface Registration {
  fullName: string; phone: string; password: string; language?: Locale; code?: string; skipVerification?: boolean;
}
const PURPOSE = 'REGISTER_LINK';
const MAX_ATTEMPTS = 3, TTL_MS = 5 * 60_000, RESEND_MS = 60_000, SENDS_PER_HOUR = 3;
const codeHash = (phone: string, code: string) =>
  createHmac('sha256', process.env.JWT_SECRET!).update(`otp:${phone}:${code}`).digest('hex');
const taken = () => new DomainError('PHONE_TAKEN', 409);

@Injectable()
export class AccountService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(AuditService) private readonly audit: AuditService,
              @Inject(OTP_SENDER) private readonly otp: OtpSender) {}

  /** An unlinked file with this phone. Two or more are left for staff to sort out. */
  private async match(db: Tx, phoneNormalized: string) {
    const files = await db.customer.findMany({ where: { phoneNormalized, mergedIntoCustomerId: null, account: null }, take: 2 });
    return files.length === 1 ? files[0] : null;
  }

  /** SRS 3.1. */
  async register(input: Registration) {
    const phone = normalizePhone(input.phone);
    if (!phone) throw new DomainError('VALIDATION_FAILED', 400, { key: 'phone' });
    if (await this.prisma.user.findUnique({ where: { phoneNormalized: phone } })) throw taken();

    let linkId: string | null = null;
    if (this.otp.enabled && !input.skipVerification && (await this.match(this.prisma, phone))) {
      if (!input.code) {
        if (await this.sendCode(phone)) return { otpRequired: true as const };
      } else {
        if (!(await this.checkCode(phone, input.code))) throw new DomainError('OTP_INVALID', 400, { canSkip: true });
        linkId = (await this.match(this.prisma, phone))?.id ?? null;
      }
    }

    const passwordHash = await hashPassword(input.password);
    try {
      return await inTransaction(this.prisma, async (tx) => {
        const user = await tx.user.create({ data: { fullName: input.fullName, phoneNormalized: phone, passwordHash,
          preferredLanguage: input.language ?? 'ar' } });
        let customerId = linkId;
        if (customerId) {
          await lockRows(tx, 'customers', [customerId]);
          // It may have been linked or merged while the code was being typed.
          if ((await this.match(tx, phone))?.id !== customerId) customerId = null;
        }
        customerId ??= (await tx.customer.create({ data: { fullName: input.fullName, phoneNormalized: phone } })).id;
        await tx.customerAccount.create({ data: { customerId, userId: user.id } });
        await this.audit.record(tx, { userId: user.id, action: 'customer.register', entityType: 'Customer', entityId: customerId,
          after: { linkedExistingFile: customerId === linkId } });
        return { otpRequired: false as const };
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw taken();
      throw e;
    }
  }

  /** False when no code could be sent: the registration continues with a new file. */
  private async sendCode(phone: string) {
    const code = String(randomInt(0, 1e6)).padStart(6, '0');
    const fresh = await inTransaction(this.prisma, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'otp:' + phone}))`;
      const recent = await tx.otpChallenge.findMany({ where: { phoneNormalized: phone, purpose: PURPOSE,
        createdAt: { gt: new Date(Date.now() - 3_600_000) } }, orderBy: { createdAt: 'desc' } });
      if (recent[0] && !recent[0].consumedAt && Date.now() - recent[0].createdAt.getTime() < RESEND_MS) return 'WAIT';
      if (recent.length >= SENDS_PER_HOUR) return 'LIMIT';
      return (await tx.otpChallenge.create({ data: { id: randomUUID(), phoneNormalized: phone, purpose: PURPOSE,
        codeHash: codeHash(phone, code), expiresAt: new Date(Date.now() + TTL_MS) } })).id;
    });
    if (fresh === 'WAIT') return true;
    if (fresh === 'LIMIT') return false;
    try { await this.otp.send(phone, code); return true; }
    catch {
      await this.prisma.otpChallenge.delete({ where: { id: fresh } });
      return false;
    }
  }

  /** The attempt counter commits even when the code is wrong. */
  private checkCode(phone: string, code: string) {
    return inTransaction(this.prisma, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'otp:' + phone}))`;
      const c = await tx.otpChallenge.findFirst({ where: { phoneNormalized: phone, purpose: PURPOSE }, orderBy: { createdAt: 'desc' } });
      if (!c || c.consumedAt || c.expiresAt <= new Date() || c.attempts >= MAX_ATTEMPTS) return false;
      const ok = c.codeHash === codeHash(phone, code);
      await tx.otpChallenge.update({ where: { id: c.id }, data: { attempts: c.attempts + 1, consumedAt: ok ? new Date() : null } });
      return ok;
    });
  }

  async me(userId: string) {
    const a = await customerOf(this.prisma, userId);
    return { fullName: a.user.fullName, phone: a.user.phoneNormalized, language: a.user.preferredLanguage,
      addresses: await this.prisma.customerAddress.findMany({ where: { customerId: a.customerId },
        orderBy: { createdAt: 'asc' }, select: { id: true, address: true, isDefault: true } }) };
  }

  addAddress(userId: string, address: string) {
    return inTransaction(this.prisma, async (tx) => {
      const { customerId } = await customerOf(tx, userId);
      await lockRows(tx, 'customers', [customerId]);
      const count = await tx.customerAddress.count({ where: { customerId } });
      if (count >= 10) throw new DomainError('VALIDATION_FAILED', 400, { key: 'address' });
      const row = await tx.customerAddress.create({ data: { customerId, address, isDefault: count === 0 } });
      return { id: row.id };
    });
  }

  async removeAddress(userId: string, id: string) {
    const { customerId } = await customerOf(this.prisma, userId);
    const { count } = await this.prisma.customerAddress.deleteMany({ where: { id, customerId } });
    if (!count) throw new DomainError('NOT_FOUND', 404);
  }
}
