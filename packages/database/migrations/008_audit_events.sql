-- Phase 3.18: audit events
--
-- Append-only, tenant-isolated audit log.
--
--   * SELECT and INSERT policies only. No UPDATE or DELETE policies.
--   * UPDATE and DELETE privileges are explicitly REVOKEd from both
--     app_user and dispatcher_role. 003_roles.sql grants them by default
--     via ALTER DEFAULT PRIVILEGES; the REVOKEs at the bottom of this file
--     restore true append-only semantics for this table only.
--   * RLS keyed on app.current_org_id() matches the convention established
--     in 002_tasks.sql and 006_llm_usage.sql.
--
-- Idempotency: UNIQUE (organization_id, logical_event_key).
-- Retries of the same logical event (Temporal retries, HTTP retries,
-- duplicate activity attempts) collide on this constraint and are silently
-- deduplicated via ON CONFLICT DO NOTHING in auditRepository.recordAuditEvent.
-- Distinct legitimate events for the same resource carry distinct keys by
-- construction; see the derivation table in auditRepository.ts.

CREATE TABLE IF NOT EXISTS app.audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  organization_id UUID NOT NULL
    REFERENCES app.organizations(id),

  actor_user_id UUID
    REFERENCES app.users(id)
    ON DELETE SET NULL,

  event_type TEXT NOT NULL,

  resource_type TEXT NOT NULL,
  resource_id TEXT,

  request_id TEXT,

  logical_event_key TEXT NOT NULL,

  metadata JSONB,

  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT audit_events_event_type_nonempty
    CHECK (length(trim(event_type)) > 0),

  CONSTRAINT audit_events_resource_type_nonempty
    CHECK (length(trim(resource_type)) > 0),

  CONSTRAINT audit_events_logical_event_key_nonempty
    CHECK (length(trim(logical_event_key)) > 0),

  CONSTRAINT audit_events_logical_event_key_length
    CHECK (char_length(logical_event_key) <= 255),

  CONSTRAINT audit_events_request_id_length
    CHECK (request_id IS NULL OR char_length(request_id) <= 128),

  CONSTRAINT audit_events_metadata_size
    CHECK (metadata IS NULL OR octet_length(metadata::text) <= 8192),

  CONSTRAINT audit_events_org_logical_key_unique
    UNIQUE (organization_id, logical_event_key)
);

CREATE INDEX IF NOT EXISTS idx_audit_events_org_time
  ON app.audit_events(organization_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_events_org_event_type_time
  ON app.audit_events(organization_id, event_type, created_at DESC);

ALTER TABLE app.audit_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY audit_events_org_select
  ON app.audit_events
  FOR SELECT
  USING (organization_id = app.current_org_id());

CREATE POLICY audit_events_org_insert
  ON app.audit_events
  FOR INSERT
  WITH CHECK (organization_id = app.current_org_id());

-- Append-only enforcement at the privilege layer. app_user is RLS-bound;
-- dispatcher_role is BYPASSRLS so the grants are authoritative.
REVOKE UPDATE, DELETE ON app.audit_events FROM app_user;
REVOKE UPDATE, DELETE ON app.audit_events FROM dispatcher_role;
