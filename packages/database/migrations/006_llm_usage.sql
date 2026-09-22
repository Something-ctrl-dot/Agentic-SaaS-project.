-- Phase 3.14: LLM usage accounting
--
-- Append-only. SELECT and INSERT policies only; no UPDATE or DELETE
-- policies. Rows are never mutated after creation.

CREATE TABLE IF NOT EXISTS app.llm_usage (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),

  organization_id UUID NOT NULL
    REFERENCES app.organizations(id),

  task_id UUID
    REFERENCES app.tasks(id)
    ON DELETE SET NULL,

  operation TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,

  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  total_tokens INTEGER,

  estimated_cost NUMERIC(14, 8),

  idempotency_key TEXT NOT NULL UNIQUE,

  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT llm_usage_prompt_tokens_nonnegative
    CHECK (prompt_tokens IS NULL OR prompt_tokens >= 0),

  CONSTRAINT llm_usage_completion_tokens_nonnegative
    CHECK (completion_tokens IS NULL OR completion_tokens >= 0),

  CONSTRAINT llm_usage_total_tokens_nonnegative
    CHECK (total_tokens IS NULL OR total_tokens >= 0),

  CONSTRAINT llm_usage_estimated_cost_nonnegative
    CHECK (estimated_cost IS NULL OR estimated_cost >= 0),

  CONSTRAINT llm_usage_operation_nonempty
    CHECK (length(trim(operation)) > 0),

  CONSTRAINT llm_usage_provider_nonempty
    CHECK (length(trim(provider)) > 0),

  CONSTRAINT llm_usage_model_nonempty
    CHECK (length(trim(model)) > 0)
);

CREATE INDEX IF NOT EXISTS idx_llm_usage_org_time
  ON app.llm_usage(organization_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_llm_usage_task
  ON app.llm_usage(task_id);

CREATE INDEX IF NOT EXISTS idx_llm_usage_org_provider_model_time
  ON app.llm_usage(
    organization_id,
    provider,
    model,
    created_at DESC
  );

ALTER TABLE app.llm_usage ENABLE ROW LEVEL SECURITY;

CREATE POLICY llm_usage_org_select
  ON app.llm_usage
  FOR SELECT
  USING (organization_id = app.current_org_id());

CREATE POLICY llm_usage_org_insert
  ON app.llm_usage
  FOR INSERT
  WITH CHECK (organization_id = app.current_org_id());
