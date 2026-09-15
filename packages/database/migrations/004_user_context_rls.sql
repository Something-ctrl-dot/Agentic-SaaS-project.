-- 004_user_context_rls.sql
-- Adds user-context RLS policies for organization/membership/project reads.
-- Uses transaction-local app.current_user_id, fail-closed when unset.

CREATE OR REPLACE FUNCTION app.current_user_id()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_user_id', true), '')::uuid;
$$;

-- organization_memberships: user can read only their own rows
DROP POLICY IF EXISTS membership_user_own ON app.organization_memberships;

CREATE POLICY membership_user_own ON app.organization_memberships
  FOR SELECT
  USING (user_id = app.current_user_id());

-- organizations: user can read only orgs where they have a membership
DROP POLICY IF EXISTS org_member_read ON app.organizations;

CREATE POLICY org_member_read ON app.organizations
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM app.organization_memberships m
      WHERE m.organization_id = app.organizations.id
        AND m.user_id = app.current_user_id()
    )
  );

-- projects: user can read only projects in orgs where they have membership
DROP POLICY IF EXISTS project_member_read ON app.projects;

CREATE POLICY project_member_read ON app.projects
  FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM app.organization_memberships m
      WHERE m.organization_id = app.projects.organization_id
        AND m.user_id = app.current_user_id()
    )
  );
