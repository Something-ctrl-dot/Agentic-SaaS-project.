-- V2-H.3G — base schema for the Agentic SaaS application.
--
-- This migration owns the application-side base objects that migrations
-- 002–012 depend on:
--   schema           app
--   tables           app.organizations, app.users, app.projects,
--                    app.organization_memberships
--   trigger function app.sync_user_from_auth()
--
-- It does NOT own:
--   - Supabase-managed schemas (auth, public, storage, realtime, ...)
--   - Supabase-internal migration tables (auth.schema_migrations,
--     public.schema_migrations)
--   - any auth.users rows (rows are inserted by GoTrue, mirrored by the
--     trigger installed below when the auth schema is present)
--   - cluster roles (app_user, dispatcher_role) — owned by 003_roles.sql
--   - RLS policies — owned by 004_user_context_rls.sql
--   - schema-level grants — owned by 003_roles.sql
--   - extension `vector` — owned by 011_product_knowledge.sql
--
-- On a bare pgvector/pgvector:pg16 database (no Supabase initialization)
-- this migration succeeds without creating the auth.users FK or the
-- trigger on auth.users; those are added by the conditional DO blocks
-- only when auth.users exists. Both DO blocks are idempotent.

CREATE SCHEMA IF NOT EXISTS app;

-- ---------------------------------------------------------------------------
-- app.organizations
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app.organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- app.users
--
-- Mirrored from auth.users by app.sync_user_from_auth() when that schema
-- exists. The FK linking app.users.id → auth.users.id is installed
-- conditionally below so this migration is portable to environments
-- without Supabase.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app.users (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  full_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- app.projects
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app.projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES app.organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- app.organization_memberships
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app.organization_memberships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES app.organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT organization_memberships_role_check
    CHECK (role IN ('owner', 'admin', 'member')),
  CONSTRAINT organization_memberships_organization_id_user_id_key
    UNIQUE (organization_id, user_id)
);

-- ---------------------------------------------------------------------------
-- RLS enablement. The policies themselves are created by 004.
-- ---------------------------------------------------------------------------
ALTER TABLE app.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.organization_memberships ENABLE ROW LEVEL SECURITY;

-- ---------------------------------------------------------------------------
-- app.sync_user_from_auth() — trigger function that mirrors auth.users rows
-- into app.users. The function is compilable on a bare pgvector image; it
-- is only *invoked* if the trigger on auth.users is installed (below).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION app.sync_user_from_auth()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
AS $function$
BEGIN
  INSERT INTO app.users (id, email, full_name)
  VALUES (
    NEW.id,
    NEW.email,
    COALESCE(NEW.raw_user_meta_data->>'full_name', '')
  )
  ON CONFLICT (id) DO NOTHING;
  RETURN NEW;
END;
$function$;

-- ---------------------------------------------------------------------------
-- Conditional Supabase integration.
-- On a bare pgvector database there is no auth schema; the FK and trigger
-- cannot be created and this migration still succeeds. On a Supabase-
-- provisioned database the auth.users table exists and the integration is
-- installed. Both blocks are idempotent (constraint / trigger existence is
-- checked first).
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('auth.users') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM pg_constraint
       WHERE conrelid = 'app.users'::regclass AND conname = 'users_id_fkey'
     )
  THEN
    ALTER TABLE app.users
      ADD CONSTRAINT users_id_fkey
      FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;
  END IF;
END $$;

DO $$
BEGIN
  IF to_regclass('auth.users') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM pg_trigger
       WHERE tgname = 'sync_user_from_auth_trigger'
         AND tgrelid = to_regclass('auth.users')
     )
  THEN
    CREATE TRIGGER sync_user_from_auth_trigger
      AFTER INSERT ON auth.users
      FOR EACH ROW
      EXECUTE FUNCTION app.sync_user_from_auth();
  END IF;
END $$;
