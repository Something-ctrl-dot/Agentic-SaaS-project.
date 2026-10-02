import { z } from 'zod';
import { getServerClient } from '@/lib/supabase';
import { apiError } from '@/lib/errors';
import { resolveRequestId, REQUEST_ID_HEADER } from '@agentic/observability';
import { withRequestIdHeader } from '@/lib/requestId';
import { emitRateLimitAudit } from '@/lib/auditHelpers';
import {
  checkMembership,
  decideOutreachDraft,
} from '@agentic/database';
import {
  checkRateLimit,
  getCancelLimit,
  buildRateLimitedResponse,
} from '@/lib/rateLimit';

/**
 * V2-F: POST /api/outreach/drafts/[id]/decide
 *
 * Human approval endpoint. Makes an explicit decision on a Maya-generated
 * outreach draft. Decision is either 'approved' or 'rejected'.
 *
 * The endpoint performs HTTP concerns only:
 *   auth → rate limit → validate → membership → delegate to the atomic
 *   decideOutreachDraft repository function → map result to HTTP status.
 *
 * All persistence — approval row, draft state transition, audit event —
 * happens inside the database layer's single transaction. The route
 * performs no direct writes.
 *
 * No sending. Approval does NOT deliver the draft.
 */
const ROUTE_KEY = 'POST /api/outreach/drafts/[id]/decide';

const uuidSchema = z.string().uuid();

const decideBodySchema = z.object({
  organizationId: uuidSchema,
  decision: z.enum(['approved', 'rejected']),
  notes: z.string().max(2000).nullable().optional(),
});

async function handlePost(
  request: Request,
  requestId: string,
  { params }: { params: { id: string } }
): Promise<Response> {
  try {
    const supabase = await getServerClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return apiError('UNAUTHORIZED', 'Not authenticated.', 401);
    }

    const rawBody = await request.json().catch(() => ({}));
    const body: Record<string, unknown> =
      typeof rawBody === 'object' && rawBody !== null
        ? (rawBody as Record<string, unknown>)
        : {};
    const auditOrgId =
      typeof body.organizationId === 'string' ? body.organizationId : undefined;

    const rl = checkRateLimit(user.id, ROUTE_KEY, getCancelLimit());
    if (!rl.allowed) {
      emitRateLimitAudit({
        organizationId: auditOrgId,
        actorUserId: user.id,
        routeKey: ROUTE_KEY,
        requestId,
        limit: rl.limit,
      });
      return buildRateLimitedResponse(rl);
    }

    const idParse = uuidSchema.safeParse(params.id);
    if (!idParse.success) {
      return apiError('VALIDATION_ERROR', 'id must be a UUID', 400);
    }

    const bodyParse = decideBodySchema.safeParse(body);
    if (!bodyParse.success) {
      const firstError = bodyParse.error.errors[0];
      return apiError(
        'VALIDATION_ERROR',
        firstError?.message || 'Invalid body',
        400
      );
    }

    const { organizationId, decision, notes } = bodyParse.data;

    const membership = await checkMembership(user.id, organizationId);
    if (!membership.isMember) {
      return apiError('FORBIDDEN', 'Not a member of this organization.', 403);
    }

    const result = await decideOutreachDraft({
      organizationId,
      draftId: idParse.data,
      decision,
      decidedBy: user.id,
      notes: notes ?? null,
      requestId,
    });

    if (result.status === 'not_found') {
      return apiError('NOT_FOUND', 'Draft not found.', 404);
    }
    if (result.status === 'conflict') {
      return apiError('CONFLICT', 'Draft has already been decided.', 409);
    }

    return Response.json(
      {
        draftId: result.draftId,
        decision: result.decision,
        state: result.state,
      },
      { status: 200 }
    );
  } catch (err) {
    console.error('Outreach draft decision error:', err);
    return apiError('INTERNAL_ERROR', 'An unexpected error occurred.', 500);
  }
}

export async function POST(
  request: Request,
  ctx: { params: { id: string } }
): Promise<Response> {
  const { id: requestId } = resolveRequestId(request.headers.get(REQUEST_ID_HEADER));
  const response = await handlePost(request, requestId, ctx);
  return withRequestIdHeader(response, requestId);
}
