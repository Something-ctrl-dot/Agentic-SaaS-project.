-- Phase 3.14 Gate 2: enforce append-only semantics for app.llm_usage.
--
-- The default privileges from 003_roles.sql grant SELECT, INSERT, UPDATE,
-- DELETE on all tables in schema app to app_user and dispatcher_role.
-- For app.llm_usage we want true append-only semantics:
--
--   app_user        — INSERT + SELECT only (RLS already blocks UPDATE/DELETE,
--                     but the grants should reflect that intent at the role level)
--   dispatcher_role — INSERT + SELECT only (BYPASSRLS means RLS does not
--                     constrain this role; the grants are authoritative)
--
-- postgres (table owner, migration role) is intentionally left untouched.
--
-- This is a table-specific privilege change only. It does not alter the
-- schema-wide ALTER DEFAULT PRIVILEGES from 003_roles.sql, and it does not
-- affect any other table.

REVOKE UPDATE, DELETE ON app.llm_usage FROM app_user;
REVOKE UPDATE, DELETE ON app.llm_usage FROM dispatcher_role;
