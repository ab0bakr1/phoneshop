-- SRS 13.3: the application connects with a role that owns nothing, so it cannot disable the
-- audit_logs triggers. Run as the owner after every migration:
--   psql -v app_password=... -f grants.sql
\set ON_ERROR_STOP on
SELECT 'CREATE ROLE phoneshop_app' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'phoneshop_app') \gexec
ALTER ROLE phoneshop_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD :'app_password';
SELECT format('GRANT CONNECT ON DATABASE %I TO phoneshop_app', current_database()) \gexec
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO phoneshop_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO phoneshop_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO phoneshop_app;
REVOKE UPDATE, DELETE ON audit_logs FROM phoneshop_app;
SELECT 'REVOKE ALL ON _prisma_migrations FROM phoneshop_app' WHERE to_regclass('_prisma_migrations') IS NOT NULL \gexec
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO phoneshop_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO phoneshop_app;
