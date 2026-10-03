import { z } from 'zod';
import { getServerClient } from '@/lib/supabase';
import { apiError } from '@/lib/errors';
import { resolveRequestId, REQUEST_ID_HEADER } from '@agentic/observability';
import { withRequestIdHeader } from '@/lib/requestId';
import {
  decideOutreachDraft,
  findDraftOrganizationForUser,
} from '@agentic/database';
import { emitRateLimitAudit } from '@/lib/auditHelpers';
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
 * Organization context is derived server-side: the authenticated user's
 * membership is checked against the draft's owning organization. The
 * client MUST NOT supply an organizationId; the body schema rejects it.
 * A draft whose owning organization the caller is not a member of is
 * indistinguishable from a nonexistent draft — both return 404 NOT_FOUND.
 *
 * The endpoint performs HTTP concerns only. All persistence — approval
 * row, draft state transition, audit event — happens inside the database
 * layer's single transaction. The route performs no direct writes.
 *
 * No sending. Approval does NOT deliver the draft.
 */
const ROUTE_KEY = 'POST /api/outreach/drafts/[id]/decide';

const uuidSchema = z.string().uuid();

const decideBodySchema = z.object({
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

    const rl = checkRateLimit(user.id, ROUTE_KEY, getCancelLimit());
    if (!rl.allowed) {
      // Rate-limit audit anchor MUST be the draft's server-derived
      // organization. Using the user's arbitrary first org by name can
      // misattribute events in multi-org scenarios. Resolution is lazy
      // (only on the 429 path) so the happy path is unchanged. When
      // the draft is not resolvable for this user, no audit is emitted
      // — better to skip than to misattribute.
      const idParseForAudit = uuidSchema.safeParse(params.id);
      if (idParseForAudit.success) {
        void findDraftOrganizationForUser(idParseForAudit.data, user.id)
          .then((auditOrgId) => {
            if (!auditOrgId) return;
            emitRateLimitAudit({
              organizationId: auditOrgId,
              actorUserId: user.id,
              routeKey: ROUTE_KEY,
              requestId,
              limit: rl.limit,
            });
          })
          .catch(() => {
            /* best-effort; failure to audit does not affect the response */
          });
      }
      return buildRateLimitedResponse(rl);
    }

    const idParse = uuidSchema.safeParse(params.id);
    if (!idParse.success) {
      return apiError('VALIDATION_ERROR', 'id must be a UUID', 400);
    }

    const rawBody = await request.json().catch(() => ({}));
    const body: Record<string, unknown> =
      typeof rawBody === 'object' && rawBody !== null
        ? (rawBody as Record<string, unknown>)
        : {};

    const bodyParse = decideBodySchema.safeParse(body);
    if (!bodyParse.success) {
      const firstError = bodyParse.error.errors[0];
      return apiError(
        'VALIDATION_ERROR',
        firstError?.message || 'Invalid body',
        400
      );
    }

    const { decision, notes } = bodyParse.data;

    // Server-side organization resolution. No client-supplied org.
    const organizationId = await findDraftOrganizationForUser(
      idParse.data,
      user.id
    );
    if (!organizationId) {
      // Covers both nonexistent drafts and cross-tenant drafts — no
      // existence disclosure.
      return apiError('NOT_FOUND', 'Draft not found.', 404);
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
