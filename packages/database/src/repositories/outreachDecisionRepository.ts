
import { PoolClient } from 'pg';
import { withTenantContext } from '../transaction';
import dispatcherPool from '../pool-dispatcher';
import {
  recordAuditEventTx,
  deriveLogicalEventKey,
  type AuditEventType,
} from './auditRepository';

export type OutreachDecision = 'approved' | 'rejected';

export interface DecideOutreachDraftInput {
  organizationId: string;
  draftId: string;
  decision: OutreachDecision;
  decidedBy: string;
  notes?: string | null;
  requestId?: string | null;
}

export type DecideOutreachDraftOutcome =
  | {
      status: 'ok';
      draftId: string;
      decision: OutreachDecision;
      state: OutreachDecision;
    }
  | { status: 'not_found' }
  | { status: 'conflict' };

/**
 * V2-F: atomic human approval of an outreach draft.
 *
 * The three persistence operations — approval insert, draft state
 * transition, audit event — all execute inside ONE withTenantContext
 * transaction using the same PoolClient. No partial success is possible.
 *
 * Concurrency: SELECT ... FOR UPDATE on the draft row serialises
 * concurrent decisions. The winner is the first transaction to acquire
 * the row lock and commit. The loser sees the draft no longer in
 * 'draft' state, returns { status: 'conflict' }, and writes nothing.
 *
 * No deterministic preference between approved and rejected.
 *
 * Cross-tenant safety: the lock predicate includes
 * organization_id = input.organizationId. Drafts belonging to other
 * organizations are indistinguishable from nonexistent drafts —
 * both return { status: 'not_found' }.
 */
export async function decideOutreachDraft(
  input: DecideOutreachDraftInput
): Promise<DecideOutreachDraftOutcome> {
  return withTenantContext(input.organizationId, async (client: PoolClient) => {
    // Step 1 — lock the target draft within the caller's tenant scope.
    const lock = await client.query<{ id: string; state: string }>(
      `SELECT id, state
         FROM app.outreach_drafts
        WHERE id = $1
          AND organization_id = $2
        FOR UPDATE`,
      [input.draftId, input.organizationId]
    );

    if (lock.rows.length === 0) {
      return { status: 'not_found' };
    }

    if (lock.rows[0].state !== 'draft') {
      // Already decided (or otherwise not approvable). No writes.
      return { status: 'conflict' };
    }

    // Step 2 — insert the approval row.
    await client.query(
      `INSERT INTO app.approvals
         (organization_id, draft_id, decision, decided_by, notes)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        input.organizationId,
        input.draftId,
        input.decision,
        input.decidedBy,
        input.notes ?? null,
      ]
    );

    // Step 3 — transition the draft state.
    await client.query(
      `UPDATE app.outreach_drafts
          SET state = $3,
              updated_at = now()
        WHERE id = $1
          AND organization_id = $2`,
      [input.draftId, input.organizationId, input.decision]
    );

    // Step 4 — audit event inside the same transaction.
    const eventType: AuditEventType =
      input.decision === 'approved'
        ? 'outreach.draft.approved'
        : 'outreach.draft.rejected';

    await recordAuditEventTx(client, {
      organizationId: input.organizationId,
      actorUserId: input.decidedBy,
      eventType,
      resourceType: 'outreach_draft',
      resourceId: input.draftId,
      requestId: input.requestId ?? null,
      logicalEventKey: deriveLogicalEventKey({
        eventType,
        draftId: input.draftId,
      }),
      metadata: {
        decision: input.decision,
        draft_id: input.draftId,
      },
    });

    return {
      status: 'ok',
      draftId: input.draftId,
      decision: input.decision,
      state: input.decision,
    };
  });
}

/**
 * V2-F: server-side organization resolution for an outreach draft decision.
 *
 * Given a draft ID and the authenticated user's ID, return the
 * organization_id of the draft — but ONLY IF the user is a member of that
 * organization. Returns null in every other case, including:
 *   - draft does not exist
 *   - draft exists but the user is not a member of its owning organization
 *
 * The client MUST NOT supply an organizationId. This resolver is the sole
 * authority for deriving it.
 *
 * Why dispatcherPool: the caller cannot know the organization_id before
 * resolution, so app.current_org_id cannot be set on the connection, and
 * the outreach_drafts RLS policy would block a tenant-scoped read. This
 * mirrors the existing findTaskByIdAdmin / findWorkflowRunByTaskIdAdmin
 * pattern — trusted system reads that must see across tenants.
 *
 * Why EXISTS instead of JOIN ... LIMIT: a JOIN with LIMIT would silently
 * absorb a hypothetical duplicate-membership row. The EXISTS clause is a
 * boolean gate; the outer SELECT returns at most one row because
 * app.outreach_drafts.id is the primary key. No arbitrary ordering, no
 * first-match semantics.
 */
export async function findDraftOrganizationForUser(
  draftId: string,
  userId: string
): Promise<string | null> {
  const result = await dispatcherPool.query<{ organization_id: string }>(
    `SELECT d.organization_id
       FROM app.outreach_drafts d
      WHERE d.id = $1
        AND EXISTS (
          SELECT 1
            FROM app.organization_memberships m
           WHERE m.organization_id = d.organization_id
             AND m.user_id = $2
        )`,
    [draftId, userId]
  );
  return result.rows[0]?.organization_id ?? null;
}
