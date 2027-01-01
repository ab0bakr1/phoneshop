import { Inject, Injectable } from '@nestjs/common';
import { parseSetting, SETTING_KEYS, SettingKey, SETTINGS } from '@phoneshop/shared';
import { AuditService } from '../common/audit.service';
import { DomainError } from '../common/errors';
import { inTransaction, Tx } from '../common/transaction';
import { PrismaService } from '../prisma/prisma.service';

export type SettingChanges = Partial<Record<SettingKey, string>>;

@Injectable()
export class SettingsService {
  constructor(@Inject(PrismaService) private readonly prisma: PrismaService,
              @Inject(AuditService) private readonly audit: AuditService) {}

  /** For other units: pass the operation's `tx`, and store the value on the document. */
  async get(key: SettingKey, tx: Tx = this.prisma): Promise<string> {
    return (await tx.systemSetting.findUnique({ where: { key } }))?.value ?? SETTINGS[key].default;
  }

  async list() {
    const rows = new Map((await this.prisma.systemSetting.findMany()).map((r) => [r.key, r]));
    return SETTING_KEYS.map((key) => ({ key, value: rows.get(key)?.value ?? SETTINGS[key].default,
      updatedAt: rows.get(key)?.updatedAt ?? null }));
  }

  /** All changes apply together or not at all. An unchanged value is not logged. */
  async update(actorId: string, changes: SettingChanges) {
    const values = (Object.entries(changes) as [SettingKey, string][]).map(([key, raw]) => {
      const value = parseSetting(key, raw);
      if (value === null) throw new DomainError('VALIDATION_FAILED', 400, { key });
      return { key, value };
    });
    await inTransaction(this.prisma, async (tx) => {
      // Keeps the audited "before" value correct when two admins save at once.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('system-settings'))`;
      for (const { key, value } of values) {
        const before = await this.get(key, tx);
        if (before === value) continue;
        const row = await tx.systemSetting.upsert({ where: { key }, create: { key, value, updatedBy: actorId },
          update: { value, updatedBy: actorId } });
        await this.audit.record(tx, { userId: actorId, action: 'SETTING_UPDATE', entityType: 'SystemSetting', entityId: row.id,
          before: { key, value: before }, after: { key, value } });
      }
    });
  }
}
