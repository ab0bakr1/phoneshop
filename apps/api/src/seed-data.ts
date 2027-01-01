import { normalizePhone, PERMISSIONS, permissionsOf, ROLE_CODES } from '@phoneshop/shared';
import { hashPassword } from './auth/auth.service';
import { inTransaction } from './common/transaction';
import type { PrismaService } from './prisma/prisma.service';

/** Safe to run again: syncs the system roles with the matrix. */
export async function seed(prisma: PrismaService, admin?: { phone: string; password: string; name: string }) {
  await inTransaction(prisma, async (tx) => {
    const branch = await tx.branch.upsert({ where: { code: 'MAIN' }, update: {}, create: { code: 'MAIN', name: 'الفرع الرئيسي' } });
    await tx.permission.createMany({ data: PERMISSIONS.map((code) => ({ code, description: code })), skipDuplicates: true });
    const all = await tx.permission.findMany();
    for (const code of ROLE_CODES) {
      const role = await tx.role.upsert({ where: { code }, update: {}, create: { code, name: code } });
      const wanted: string[] = permissionsOf(code);
      await tx.rolePermission.deleteMany({ where: { roleId: role.id } });
      await tx.rolePermission.createMany({ data: all.filter((p) => wanted.includes(p.code)).map((p) => ({ roleId: role.id, permissionId: p.id })) });
    }
    const adminRole = await tx.role.findUniqueOrThrow({ where: { code: 'ADMIN' } });
    if (!admin || (await tx.userRole.count({ where: { roleId: adminRole.id } })) > 0) return;
    const phoneNormalized = normalizePhone(admin.phone);
    if (!phoneNormalized || admin.password.length < 8) throw new Error('Invalid ADMIN_PHONE or ADMIN_PASSWORD');
    await tx.user.create({ data: { fullName: admin.name, phoneNormalized, passwordHash: await hashPassword(admin.password),
      branchId: branch.id, mustChangePassword: true, roles: { create: { roleId: adminRole.id } } } });
  });
}
