-- V2-A: CRM foundation
-- Additive migration. Does not modify migrations 002-008.
--
-- Conventions followed (verified from 002/003/004/005/006/008):
--   * schema app
--   * UUID PKs via gen_random_uuid()
--   * organization_id tenancy with ON DELETE CASCADE (matches 002 working-entity pattern)
--   * created_at / updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
--   * inline CHECK for enum columns (matches 002/005)
--   * named CHECK for validation rules (matches 006/008)
--   * RLS via app.current_org_id() (matches 002/006/008)
--   * index naming idx_<table>_<cols>
--   * JSONB for flexible evidence / payload fields
--   * mutable tables use a single FOR ALL policy (matches 002 entity style)

-- ---------------------------------------------------------------------------
-- app.accounts
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app.accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES app.organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  domain TEXT,
  location TEXT,
  industry TEXT,
  evidence JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT accounts_name_nonempty CHECK (length(trim(name)) > 0),
  UNIQUE (organization_id, name)
);

CREATE INDEX IF NOT EXISTS idx_accounts_org_name
  ON app.accounts(organization_id, name);
CREATE INDEX IF NOT EXISTS idx_accounts_org_time
  ON app.accounts(organization_id, created_at DESC);

ALTER TABLE app.accounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY accounts_org_isolation ON app.accounts
  FOR ALL
  USING (organization_id = app.current_org_id())
  WITH CHECK (organization_id = app.current_org_id());

-- ---------------------------------------------------------------------------
-- app.leads
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app.leads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES app.organizations(id) ON DELETE CASCADE,
  account_id UUID NOT NULL REFERENCES app.accounts(id) ON DELETE CASCADE,
  task_id UUID REFERENCES app.tasks(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'qualified', 'review', 'rejected')),
  score INTEGER,
  rationale TEXT,
  evidence_refs JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT leads_score_range
    CHECK (score IS NULL OR (score >= 0 AND score <= 100))
);

CREATE INDEX IF NOT EXISTS idx_leads_org_status
  ON app.leads(organization_id, status);
CREATE INDEX IF NOT EXISTS idx_leads_org_account
  ON app.leads(organization_id, account_id);
CREATE INDEX IF NOT EXISTS idx_leads_task
  ON app.leads(task_id);

ALTER TABLE app.leads ENABLE ROW LEVEL SECURITY;
CREATE POLICY leads_org_isolation ON app.leads
  FOR ALL
  USING (organization_id = app.current_org_id())
  WITH CHECK (organization_id = app.current_org_id());

-- ---------------------------------------------------------------------------
-- app.product_fits
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app.product_fits (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES app.organizations(id) ON DELETE CASCADE,
  lead_id UUID NOT NULL REFERENCES app.leads(id) ON DELETE CASCADE,
  recommendation TEXT,
  citations JSONB NOT NULL DEFAULT '[]'::jsonb,
  refused BOOLEAN NOT NULL DEFAULT FALSE,
  refusal_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT product_fits_citations_is_array
    CHECK (jsonb_typeof(citations) = 'array'),
  CONSTRAINT product_fits_refusal_reason_present
    CHECK (refused = FALSE OR refusal_reason IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_product_fits_org_lead
  ON app.product_fits(organization_id, lead_id);

ALTER TABLE app.product_fits ENABLE ROW LEVEL SECURITY;
CREATE POLICY product_fits_org_isolation ON app.product_fits
  FOR ALL
  USING (organization_id = app.current_org_id())
  WITH CHECK (organization_id = app.current_org_id());

-- ---------------------------------------------------------------------------
-- app.outreach_drafts
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app.outreach_drafts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES app.organizations(id) ON DELETE CASCADE,
  lead_id UUID NOT NULL REFERENCES app.leads(id) ON DELETE CASCADE,
  language TEXT NOT NULL DEFAULT 'en'
    CHECK (language IN ('en', 'hi-en')),
  touch_index INTEGER NOT NULL,
  subject TEXT,
  body TEXT,
  state TEXT NOT NULL DEFAULT 'draft'
    CHECK (state IN ('draft', 'approved', 'edited', 'rejected')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT outreach_drafts_touch_index_nonnegative
    CHECK (touch_index >= 0)
);

CREATE INDEX IF NOT EXISTS idx_outreach_drafts_org_state
  ON app.outreach_drafts(organization_id, state);
CREATE INDEX IF NOT EXISTS idx_outreach_drafts_org_lead
  ON app.outreach_drafts(organization_id, lead_id);

ALTER TABLE app.outreach_drafts ENABLE ROW LEVEL SECURITY;
CREATE POLICY outreach_drafts_org_isolation ON app.outreach_drafts
  FOR ALL
  USING (organization_id = app.current_org_id())
  WITH CHECK (organization_id = app.current_org_id());

-- ---------------------------------------------------------------------------
-- app.approvals
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app.approvals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES app.organizations(id) ON DELETE CASCADE,
  draft_id UUID NOT NULL UNIQUE REFERENCES app.outreach_drafts(id) ON DELETE CASCADE,
  decision TEXT NOT NULL
    CHECK (decision IN ('approved', 'edited', 'rejected')),
  decided_by UUID NOT NULL REFERENCES app.users(id) ON DELETE CASCADE,
  decided_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  notes TEXT
);

CREATE INDEX IF NOT EXISTS idx_approvals_org_time
  ON app.approvals(organization_id, decided_at DESC);

ALTER TABLE app.approvals ENABLE ROW LEVEL SECURITY;
CREATE POLICY approvals_org_isolation ON app.approvals
  FOR ALL
  USING (organization_id = app.current_org_id())
  WITH CHECK (organization_id = app.current_org_id());

-- ---------------------------------------------------------------------------
-- app.agent_tasks
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS app.agent_tasks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES app.organizations(id) ON DELETE CASCADE,
  task_id UUID REFERENCES app.tasks(id) ON DELETE CASCADE,
  agent TEXT NOT NULL
    CHECK (agent IN ('sam', 'aria', 'leo', 'kai', 'maya')),
  state TEXT NOT NULL DEFAULT 'pending',
  payload JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT agent_tasks_state_nonempty CHECK (length(trim(state)) > 0)
);

CREATE INDEX IF NOT EXISTS idx_agent_tasks_org_task
  ON app.agent_tasks(organization_id, task_id);
CREATE INDEX IF NOT EXISTS idx_agent_tasks_org_agent
  ON app.agent_tasks(organization_id, agent);

ALTER TABLE app.agent_tasks ENABLE ROW LEVEL SECURITY;
CREATE POLICY agent_tasks_org_isolation ON app.agent_tasks
  FOR ALL
  USING (organization_id = app.current_org_id())
  WITH CHECK (organization_id = app.current_org_id());
