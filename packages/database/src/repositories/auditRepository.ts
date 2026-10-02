import { PoolClient } from 'pg';
import dispatcherPool from '../pool-dispatcher';
import { withTenantContext } from '../transaction';

/**
 * Phase 3.18: append-only audit events.
 *
 * Idempotency contract
 * --------------------
 * Every emitted event MUST supply a deterministic `logicalEventKey`.
 * Retries of the same logical event (Temporal retries, HTTP retries,
 * duplicate activity attempts) collide on UNIQUE (organization_id,
 * logical_event_key) and are silently deduplicated via ON CONFLICT DO
 * NOTHING. Distinct legitimate events for the same resource carry distinct
 * keys by construction. The authoritative derivation table:
 *
 *   task.created                 -> task.created:${taskId}
 *   task.cancel.requested        -> task.cancel.requested:${taskId}:v${versionAtCancel}
 *   task.completed               -> task.completed:${taskId}:v${versionAtTerminal}
 *   task.failed                  -> task.failed:${taskId}:v${versionAtTerminal}
 *   research.company.requested   -> research.company.requested:${taskId}
 *   rate_limit.rejected          -> rate_limit.rejected:${requestId}
 *   concurrency_limit.rejected   -> concurrency_limit.rejected:${requestId}
 *   outreach.draft.approved      -> outreach.draft.approved:${draftId}
 *   outreach.draft.rejected      -> outreach.draft.rejected:${draftId}
 *
 * `deriveLogicalEventKey()` below is the single source of truth for callers.
 *
 * Metadata contract
 * -----------------
 * Only the typed allowlist below is accepted. A sensitive-key denylist is
 * additionally applied as a second layer. Per-value length and total
 * serialized JSON size are bounded. No raw request bodies, no prompts, no
 * page content, no credentials.
 */

export type AuditEventType =
  | 'task.created'
  | 'task.cancel.requested'
  | 'task.completed'
  | 'task.failed'
  | 'research.company.requested'
  | 'rate_limit.rejected'
  | 'concurrency_limit.rejected'
  | 'outreach.draft.approved'
  | 'outreach.draft.rejected';

export interface AuditMetadata {
  [key: string]: string | number | boolean | null | undefined;
}

export interface RecordAuditEventInput {
  organizationId: string;
  actorUserId: string | null;
  eventType: AuditEventType;
  resourceType: string;
  resourceId: string | null;
  requestId: string | null;
  logicalEventKey: string;
  metadata?: AuditMetadata;
}

export interface AuditEvent {
  id: string;
  organization_id: string;
  actor_user_id: string | null;
  event_type: string;
  resource_type: string;
  resource_id: string | null;
  request_id: string | null;
  logical_event_key: string;
  metadata: Record<string, unknown> | null;
  created_at: Date;
}

export interface RecordAuditResult {
  recorded: boolean;
  id: string | null;
}

export class AuditMetadataError extends Error {
  readonly code = 'AUDIT_METADATA_INVALID';
  constructor(message: string) {
    super(message);
    this.name = 'AuditMetadataError';
  }
}

const MAX_METADATA_KEYS = 20;
const MAX_METADATA_VALUE_LEN = 200;
const MAX_METADATA_BYTES = 8192;
const MAX_LOGICAL_EVENT_KEY_LEN = 255;
const MAX_REQUEST_ID_LEN = 128;

/**
 * Typed allowlist for the seven approved audit event types. Anything not in
 * this set is dropped before insertion — callers cannot smuggle arbitrary
 * fields into the audit log.
 */
const METADATA_ALLOWLIST = new Set<string>([
  'workflow_kind',
  'project_id',
  'previous_status',
  'task_status',
  'duration_ms',
  'error_code',
  'error_class',
  'company_name',
  'route',
  'limit',
  'active_count',
  'window_ms',
]);

/**
 * Second-layer deny-list. Redundant with the allowlist by construction, but
 * kept so that if the allowlist is ever loosened, these keys still cannot
 * reach the database.
 */
const REDACTED_KEYS = new Set<string>([
  'password',
  'token',
  'api_key',
  'apikey',
  'authorization',
  'cookie',
  'secret',
  'prompt',
  'pageText',
  'page_content',
  'response',
  'body',
]);

function sanitizeMetadata(meta: AuditMetadata | undefined): AuditMetadata | null {
  if (!meta) return null;
  const out: AuditMetadata = {};
  let count = 0;
  for (const key of Object.keys(meta)) {
    if (count >= MAX_METADATA_KEYS) break;
    if (!METADATA_ALLOWLIST.has(key)) continue;
    if (REDACTED_KEYS.has(key)) continue;
    const v = meta[key];
    if (v === undefined) continue;
    if (v === null) {
      out[key] = null;
      count++;
      continue;
    }
    if (typeof v === 'string') {
      out[key] = v.length > MAX_METADATA_VALUE_LEN ? v.slice(0, MAX_METADATA_VALUE_LEN) : v;
      count++;
      continue;
    }
    if (typeof v === 'number' || typeof v === 'boolean') {
      out[key] = v;
      count++;
      continue;
    }
    // Drop anything else (objects, arrays, functions, symbols).
  }
  if (Object.keys(out).length === 0) return null;
  const serialized = JSON.stringify(out);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_METADATA_BYTES) {
    throw new AuditMetadataError(
      `audit metadata serialized size exceeds ${MAX_METADATA_BYTES} bytes`
    );
  }
  return out;
}

function validateAuditInput(input: RecordAuditEventInput): void {
  if (
    typeof input.logicalEventKey !== 'string' ||
    input.logicalEventKey.length === 0 ||
    input.logicalEventKey.length > MAX_LOGICAL_EVENT_KEY_LEN
  ) {
    throw new AuditMetadataError(
      `logical_event_key must be 1..${MAX_LOGICAL_EVENT_KEY_LEN} characters`
    );
  }
  if (
    input.requestId !== null &&
    (typeof input.requestId !== 'string' ||
      input.requestId.length === 0 ||
      input.requestId.length > MAX_REQUEST_ID_LEN)
  ) {
    throw new AuditMetadataError(
      `request_id must be null or 1..${MAX_REQUEST_ID_LEN} characters`
    );
  }
}

/**
 * Shared INSERT path. Caller supplies the client so the caller controls
 * transaction scope. Used by both `recordAuditEvent` (own transaction) and
 * `recordAuditEventTx` (caller's transaction).
 */
async function insertAuditEvent(
  client: PoolClient,
  input: RecordAuditEventInput
): Promise<RecordAuditResult> {
  validateAuditInput(input);
  const meta = sanitizeMetadata(input.metadata);
  const result = await client.query<{ id: string }>(
    `INSERT INTO app.audit_events
       (organization_id, actor_user_id, event_type, resource_type,
        resource_id, request_id, logical_event_key, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (organization_id, logical_event_key) DO NOTHING
     RETURNING id`,
    [
      input.organizationId,
      input.actorUserId,
      input.eventType,
      input.resourceType,
      input.resourceId,
      input.requestId,
      input.logicalEventKey,
      meta ? JSON.stringify(meta) : null,
    ]
  );
  if (result.rows.length === 0) {
    return { recorded: false, id: null };
  }
  return { recorded: true, id: result.rows[0].id };
}

/**
 * Insert an audit event. Opens its own transaction via withTenantContext.
 * Use this from best-effort / non-transactional callers.
 */
export async function recordAuditEvent(
  input: RecordAuditEventInput
): Promise<RecordAuditResult> {
  return withTenantContext(input.organizationId, (client: PoolClient) =>
    insertAuditEvent(client, input)
  );
}

/**
 * Transaction-aware insert. Caller MUST pass a client already inside a
 * transaction with `app.current_org_id` set to `input.organizationId`.
 *
 * Use this for transactional business events whose audit row must commit
 * or roll back atomically with the state mutation. Internal to
 * packages/database — not exported from the barrel.
 */
export async function recordAuditEventTx(
  client: PoolClient,
  input: RecordAuditEventInput
): Promise<RecordAuditResult> {
  return insertAuditEvent(client, input);
}

export interface GetAuditEventsOptions {
  eventType?: AuditEventType;
  resourceType?: string;
  resourceId?: string;
  since?: Date;
  limit?: number;
}

export async function getOrganizationAuditEvents(
  organizationId: string,
  options: GetAuditEventsOptions = {}
): Promise<AuditEvent[]> {
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 1000);
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const params: unknown[] = [organizationId];
    let where = 'organization_id = $1';
    if (options.eventType) {
      params.push(options.eventType);
      where += ` AND event_type = $${params.length}`;
    }
    if (options.resourceType) {
      params.push(options.resourceType);
      where += ` AND resource_type = $${params.length}`;
    }
    if (options.resourceId) {
      params.push(options.resourceId);
      where += ` AND resource_id = $${params.length}`;
    }
    if (options.since) {
      params.push(options.since);
      where += ` AND created_at >= $${params.length}`;
    }
    params.push(limit);

    const result = await client.query<AuditEvent>(
      `SELECT id, organization_id, actor_user_id, event_type, resource_type,
              resource_id, request_id, logical_event_key, metadata, created_at
       FROM app.audit_events
       WHERE ${where}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      params
    );
    return result.rows;
  });
}

/**
 * Bypass-RLS read for tests and system introspection only. Intentionally
 * NOT re-exported from packages/database/src/index.ts; consumers inside
 * this package may import it directly, but the public barrel does not
 * surface it to tenant-facing callers.
 */
export async function getAuditEventsAdmin(
  organizationId: string,
  eventType?: AuditEventType
): Promise<AuditEvent[]> {
  const params: unknown[] = [organizationId];
  let where = 'organization_id = $1';
  if (eventType) {
    params.push(eventType);
    where += ` AND event_type = $${params.length}`;
  }
  const result = await dispatcherPool.query<AuditEvent>(
    `SELECT * FROM app.audit_events WHERE ${where} ORDER BY created_at DESC LIMIT 500`,
    params
  );
  return result.rows;
}

// ---------------------------------------------------------------------------
// Logical event key derivation
// ---------------------------------------------------------------------------

export interface DeriveLogicalEventKeyInput {
  eventType: AuditEventType;
  taskId?: string;
  requestId?: string;
  version?: number;
  draftId?: string;
}

function requireField(
  value: string | undefined,
  name: string,
  eventType: AuditEventType
): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new AuditMetadataError(
      `${name} is required to derive logical_event_key for ${eventType}`
    );
  }
  return value;
}

function requireVersion(
  value: number | undefined,
  eventType: AuditEventType
): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new AuditMetadataError(
      `version is required to derive logical_event_key for ${eventType}`
    );
  }
  return value;
}

/**
 * Single source of truth for logical_event_key derivation. Callers MUST use
 * this rather than constructing keys by hand, so retries of the same logical
 * event are guaranteed to collide.
 */
export function deriveLogicalEventKey(input: DeriveLogicalEventKeyInput): string {
  switch (input.eventType) {
    case 'task.created':
      return `task.created:${requireField(input.taskId, 'taskId', input.eventType)}`;
    case 'task.cancel.requested':
      return `task.cancel.requested:${requireField(input.taskId, 'taskId', input.eventType)}:v${requireVersion(input.version, input.eventType)}`;
    case 'task.completed':
      return `task.completed:${requireField(input.taskId, 'taskId', input.eventType)}:v${requireVersion(input.version, input.eventType)}`;
    case 'task.failed':
      return `task.failed:${requireField(input.taskId, 'taskId', input.eventType)}:v${requireVersion(input.version, input.eventType)}`;
    case 'research.company.requested':
      return `research.company.requested:${requireField(input.taskId, 'taskId', input.eventType)}`;
    case 'rate_limit.rejected':
      return `rate_limit.rejected:${requireField(input.requestId, 'requestId', input.eventType)}`;
    case 'concurrency_limit.rejected':
      return `concurrency_limit.rejected:${requireField(input.requestId, 'requestId', input.eventType)}`;
    case 'outreach.draft.approved':
      return `outreach.draft.approved:${requireField(input.draftId, 'draftId', input.eventType)}`;
    case 'outreach.draft.rejected':
      return `outreach.draft.rejected:${requireField(input.draftId, 'draftId', input.eventType)}`;
  }
}
