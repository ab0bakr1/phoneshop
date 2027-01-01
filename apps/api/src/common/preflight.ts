import type { PrismaService } from '../prisma/prisma.service';

/** Refuses to start on a deployment that would fail later or lose a protection. */
export async function preflight(prisma: PrismaService, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  if ((env.JWT_SECRET?.length ?? 0) < 32) throw new Error('JWT_SECRET must be at least 32 characters');
  const [db] = await prisma.$queryRaw<{ encoding: string; owns: boolean }[]>`
    SELECT current_setting('server_encoding') AS encoding,
      pg_has_role(current_user, (SELECT tableowner::text FROM pg_tables
        WHERE schemaname = current_schema() AND tablename = 'audit_logs'), 'MEMBER') AS owns`;
  // Name search uses normalize(), which PostgreSQL only offers on UTF8 databases.
  if (db.encoding !== 'UTF8') throw new Error(`The database must be UTF8, not ${db.encoding}`);
  if (env.NODE_ENV !== 'production') return;
  // SRS 13.3: an owner could disable the triggers that keep audit_logs append-only.
  if (db.owns) throw new Error('DATABASE_URL must use a role that does not own the tables (see deploy/grants.sql)');
  if (env.FILES_DRIVER !== 's3') throw new Error('FILES_DRIVER=s3 is required in production');
}
