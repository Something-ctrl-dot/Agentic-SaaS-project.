-- Phase 3.8: Workflow discriminator for task routing

ALTER TABLE app.tasks
  ADD COLUMN IF NOT EXISTS workflow_kind TEXT NOT NULL DEFAULT 'ping'
    CHECK (workflow_kind IN ('ping', 'research_company'));

-- Existing rows default to 'ping' via the column default.
-- Existing API callers continue to create 'ping' tasks because the default
-- is applied when workflow_kind is not supplied.
--
-- RLS policies from 002_tasks.sql are unaffected (they key on organization_id).
-- Table-level grants from 003_roles.sql apply automatically to the new column.
