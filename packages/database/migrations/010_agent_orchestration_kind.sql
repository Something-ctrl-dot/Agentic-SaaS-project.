-- V2-C: extend workflow_kind to include 'agent_orchestration'.
-- Append-only. Does not modify migrations 002-009.
--
-- Constraint handling: the original CHECK on workflow_kind was added inline
-- in 005_workflow_kind.sql without an explicit name, so Postgres auto-named
-- it. We do NOT assume the auto-generated name — we query pg_constraint for
-- any CHECK on app.tasks whose definition references workflow_kind, drop it,
-- and add a new explicitly-named constraint with the extended value set.

DO $$
DECLARE
  cname TEXT;
BEGIN
  FOR cname IN
    SELECT conname
    FROM pg_constraint
    WHERE conrelid = 'app.tasks'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) LIKE '%workflow_kind%'
  LOOP
    EXECUTE format('ALTER TABLE app.tasks DROP CONSTRAINT %I', cname);
  END LOOP;
END $$;

ALTER TABLE app.tasks
  ADD CONSTRAINT tasks_workflow_kind_check
  CHECK (workflow_kind IN ('ping', 'research_company', 'agent_orchestration'));
