-- V2-E: enforce (lead_id, touch_index) uniqueness on outreach_drafts.
-- Append-only. Does not modify migrations 002-011.
--
-- Rationale: Maya generates exactly one draft per touch_index per lead.
-- A Temporal replay, activity retry, or duplicate workflow invocation must
-- not create a second row for the same (lead_id, touch_index) pair.

ALTER TABLE app.outreach_drafts
  ADD CONSTRAINT outreach_drafts_lead_touch_unique
  UNIQUE (lead_id, touch_index);
