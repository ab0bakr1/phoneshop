CREATE TABLE "branches" ("id" UUID PRIMARY KEY, "name" TEXT NOT NULL, "code" TEXT NOT NULL, "isActive" BOOLEAN NOT NULL DEFAULT true);
CREATE UNIQUE INDEX "branches_code_key" ON "branches" ("code");
CREATE TABLE "users" (
  "id" UUID PRIMARY KEY,
  "branchId" UUID REFERENCES "branches"("id") ON DELETE SET NULL ON UPDATE CASCADE,
  "fullName" TEXT NOT NULL, "phoneNormalized" TEXT NOT NULL, "passwordHash" TEXT NOT NULL,
  "isActive" BOOLEAN NOT NULL DEFAULT true, "preferredLanguage" TEXT NOT NULL DEFAULT 'ar',
  "mustChangePassword" BOOLEAN NOT NULL DEFAULT false, "failedLoginCount" INTEGER NOT NULL DEFAULT 0,
  "lockedUntil" TIMESTAMPTZ(3), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "users_language_check" CHECK ("preferredLanguage" IN ('ar','en'))
);
CREATE UNIQUE INDEX "users_phoneNormalized_key" ON "users" ("phoneNormalized");
CREATE TABLE "roles" ("id" UUID PRIMARY KEY, "code" TEXT NOT NULL, "name" TEXT NOT NULL);
CREATE UNIQUE INDEX "roles_code_key" ON "roles" ("code");
CREATE TABLE "permissions" ("id" UUID PRIMARY KEY, "code" TEXT NOT NULL, "description" TEXT NOT NULL);
CREATE UNIQUE INDEX "permissions_code_key" ON "permissions" ("code");
CREATE TABLE "user_roles" (
  "userId" UUID NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "roleId" UUID NOT NULL REFERENCES "roles"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  PRIMARY KEY ("userId", "roleId"));
CREATE TABLE "role_permissions" (
  "roleId" UUID NOT NULL REFERENCES "roles"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "permissionId" UUID NOT NULL REFERENCES "permissions"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  PRIMARY KEY ("roleId", "permissionId"));
CREATE TABLE "auth_sessions" (
  "id" UUID PRIMARY KEY,
  "userId" UUID NOT NULL REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "familyId" UUID NOT NULL, "refreshTokenHash" TEXT NOT NULL, "clientType" TEXT NOT NULL, "deviceName" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "lastUsedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL, "revokedAt" TIMESTAMPTZ(3),
  CONSTRAINT "auth_sessions_client_check" CHECK ("clientType" IN ('WEB','MOBILE')));
CREATE UNIQUE INDEX "auth_sessions_refreshTokenHash_key" ON "auth_sessions" ("refreshTokenHash");
CREATE UNIQUE INDEX "auth_sessions_one_active_per_family" ON "auth_sessions" ("familyId") WHERE "revokedAt" IS NULL;
CREATE INDEX "auth_sessions_userId_idx" ON "auth_sessions" ("userId");
CREATE INDEX "auth_sessions_familyId_idx" ON "auth_sessions" ("familyId");
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE RESTRICT;
