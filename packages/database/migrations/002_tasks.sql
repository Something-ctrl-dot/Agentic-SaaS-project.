-- Phase 2: Tasks, Workflow Runs, Outbox Events

CREATE TABLE IF NOT EXISTS app.tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES app.organizations(id) ON DELETE CASCADE,
  project_id UUID REFERENCES app.projects(id) ON DELETE SET NULL,
  created_by UUID NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'CREATED'
    CHECK (status IN ('CREATED','QUEUED','RUNNING','COMPLETED','FAILED','CANCELLED')),
  cancellation_requested BOOLEAN NOT NULL DEFAULT FALSE,
  input JSONB,
  output JSONB,
  error_message TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS app.workflow_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id UUID NOT NULL UNIQUE REFERENCES app.tasks(id) ON DELETE CASCADE,
  organization_id UUID NOT NULL REFERENCES app.organizations(id) ON DELETE CASCADE,
  temporal_workflow_id TEXT NOT NULL UNIQUE,
  temporal_run_id TEXT,
  status TEXT NOT NULL DEFAULT 'DISPATCH_PENDING'
    CHECK (status IN ('DISPATCH_PENDING','RUNNING','COMPLETED','FAILED','CANCELLED')),
  error_message TEXT,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS app.outbox_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES app.organizations(id) ON DELETE CASCADE,
  task_id UUID NOT NULL REFERENCES app.tasks(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING'
    CHECK (status IN ('PENDING','DISPATCHING','DISPATCHED','FAILED')),
  payload JSONB,
  attempts INTEGER NOT NULL DEFAULT 0,
  lease_expires_at TIMESTAMPTZ,
  lease_owner TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tasks_org_status ON app.tasks(organization_id, status);
CREATE INDEX IF NOT EXISTS idx_tasks_org_idempotency ON app.tasks(organization_id, idempotency_key);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_task ON app.workflow_runs(task_id);
CREATE INDEX IF NOT EXISTS idx_workflow_runs_org ON app.workflow_runs(organization_id);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON app.outbox_events(status, created_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_outbox_lease ON app.outbox_events(lease_expires_at) WHERE status = 'DISPATCHING';
CREATE INDEX IF NOT EXISTS idx_outbox_task ON app.outbox_events(task_id);

CREATE OR REPLACE FUNCTION app.current_org_id()
RETURNS uuid
LANGUAGE sql
STABLE
AS $$
  SELECT NULLIF(current_setting('app.current_org_id', true), '')::uuid;
$$;

ALTER TABLE app.tasks ENABLE ROW LEVEL SECURITY;

CREATE POLICY task_org_isolation ON app.tasks
  FOR ALL
  USING (organization_id = app.current_org_id())
  WITH CHECK (organization_id = app.current_org_id());

ALTER TABLE app.workflow_runs ENABLE ROW LEVEL SECURITY;

CREATE POLICY workflow_run_org_isolation ON app.workflow_runs
  FOR ALL
  USING (organization_id = app.current_org_id())
  WITH CHECK (organization_id = app.current_org_id());

ALTER TABLE app.outbox_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY outbox_org_isolation ON app.outbox_events
  FOR ALL
  USING (organization_id = app.current_org_id())
  WITH CHECK (organization_id = app.current_org_id());
