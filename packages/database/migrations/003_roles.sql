-- 003_roles.sql
-- Application roles for tenant isolation.
--
-- SECURITY MODEL:
--   app_user        — tenant-scoped application role (RLS enforced, NOBYPASSRLS)
--   dispatcher_role — trusted system role (BYPASSRLS, cross-tenant)
--
-- IMPORTANT: Passwords are NOT set in this migration.
-- After running this migration, set passwords out-of-band using ALTER ROLE.
-- Credentials must NEVER be committed to source control.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_user') THEN
    CREATE ROLE app_user LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'dispatcher_role') THEN
    CREATE ROLE dispatcher_role LOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
END $$;

GRANT USAGE ON SCHEMA app TO app_user, dispatcher_role;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app TO app_user, dispatcher_role;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA app TO app_user, dispatcher_role;

ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_user, dispatcher_role;

ALTER DEFAULT PRIVILEGES IN SCHEMA app
  GRANT USAGE, SELECT ON SEQUENCES TO app_user, dispatcher_role;

ALTER ROLE app_user SET search_path = public, app;
ALTER ROLE dispatcher_role SET search_path = public, app;
