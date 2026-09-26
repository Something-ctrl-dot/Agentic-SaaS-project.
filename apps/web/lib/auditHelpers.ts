import {
  recordAuditEvent,
  deriveLogicalEventKey,
  type AuditEventType,
  type AuditMetadata,
} from '@agentic/database';
import { createLogger } from '@agentic/observability';

const logger = createLogger({ service: 'web', component: 'audit' });

export interface BestEffortAuditInput {
  organizationId: string;
  actorUserId: string;
  eventType: AuditEventType;
  resourceType: string;
  resourceId: string;
  requestId: string;
  logicalEventKey: string;
  metadata?: AuditMetadata;
}

/**
 * Phase 3.18: fire-and-forget audit emission for rejection paths.
 *
 * Runs in its own transaction via recordAuditEvent. Any failure — DB down,
 * permission denied, validation — is logged and swallowed. The calling route
 * returns immediately; the audit either lands or it doesn't. This function
 * MUST NOT be awaited on a response path.
 */
export function emitBestEffortAudit(input: BestEffortAuditInput): void {
  void (async () => {
    try {
      await recordAuditEvent({
        organizationId: input.organizationId,
        actorUserId: input.actorUserId,
        eventType: input.eventType,
        resourceType: input.resourceType,
        resourceId: input.resourceId,
        requestId: input.requestId,
        logicalEventKey: input.logicalEventKey,
        metadata: input.metadata,
      });
    } catch (err) {
      logger.warn('best-effort audit emission failed', {
        event_type: input.eventType,
        request_id: input.requestId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}

export function emitRateLimitAudit(input: {
  organizationId: string | undefined;
  actorUserId: string;
  routeKey: string;
  requestId: string;
  limit: number;
}): void {
  if (!input.organizationId) return;
  emitBestEffortAudit({
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    eventType: 'rate_limit.rejected',
    resourceType: 'route',
    resourceId: input.routeKey,
    requestId: input.requestId,
    logicalEventKey: deriveLogicalEventKey({
      eventType: 'rate_limit.rejected',
      requestId: input.requestId,
    }),
    metadata: {
      route: input.routeKey,
      limit: input.limit,
    },
  });
}

export function emitConcurrencyLimitAudit(input: {
  organizationId: string;
  actorUserId: string;
  routeKey: string;
  requestId: string;
  limit: number;
}): void {
  emitBestEffortAudit({
    organizationId: input.organizationId,
    actorUserId: input.actorUserId,
    eventType: 'concurrency_limit.rejected',
    resourceType: 'route',
    resourceId: input.routeKey,
    requestId: input.requestId,
    logicalEventKey: deriveLogicalEventKey({
      eventType: 'concurrency_limit.rejected',
      requestId: input.requestId,
    }),
    metadata: {
      route: input.routeKey,
      limit: input.limit,
    },
  });
}
