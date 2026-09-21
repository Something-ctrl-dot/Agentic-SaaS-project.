import { z } from 'zod';
import { getServerClient } from '@/lib/supabase';
import { apiError } from '@/lib/errors';
import {
  checkMembership,
  checkProjectOwnership,
  createTaskWithOutbox,
  findWorkflowRunByTaskId,
} from '@agentic/database';

/**
 * POST /api/research/company
 *
 * Thin domain adapter over the existing durable task system.
 *
 * Security boundary: `workflowKind` is hardcoded to 'research_company'
 * and the request schema is `.strict()` — clients cannot select or
 * influence internal workflow routing. Unknown fields (including
 * `workflowKind`, `kind`, `taskType`, `workflow`) are rejected with
 * VALIDATION_ERROR rather than silently ignored.
 *
 * Flow:
 *   HTTP → this route → createTaskWithOutbox(workflow_kind='research_company')
 *        → outbox → dispatcher → researchCompanyWorkflow
 *
 * No direct Temporal start. No generic input pass-through. No new
 * idempotency mechanism (reuses the existing task idempotency key).
 */
const createResearchCompanySchema = z
  .object({
    organizationId: z.string().uuid('organizationId must be a UUID'),
    projectId: z.string().uuid('projectId must be a UUID').nullable().optional(),
    idempotencyKey: z
      .string()
      .min(1, 'idempotencyKey is required')
      .max(255, 'idempotencyKey must be at most 255 characters'),
    companyName: z
      .string({ invalid_type_error: 'companyName must be a string' })
      .transform((v) => v.trim())
      .pipe(
        z
          .string()
          .min(1, 'companyName must not be empty')
          .max(200, 'companyName must be at most 200 characters')
      ),
  })
  .strict();

export async function POST(request: Request) {
  try {
    const supabase = await getServerClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return apiError('UNAUTHORIZED', 'Not authenticated.', 401);
    }

    const body = await request.json().catch(() => ({}));
    const parsed = createResearchCompanySchema.safeParse(body);

    if (!parsed.success) {
      const firstError = parsed.error.errors[0];
      return apiError(
        'VALIDATION_ERROR',
        firstError?.message || 'Invalid input',
        400
      );
    }

    const { organizationId, projectId, idempotencyKey, companyName } =
      parsed.data;

    const membership = await checkMembership(user.id, organizationId);
    if (!membership.isMember) {
      return apiError('FORBIDDEN', 'Not a member of this organization.', 403);
    }

    if (projectId) {
      const ownsProject = await checkProjectOwnership(
        user.id,
        organizationId,
        projectId
      );
      if (!ownsProject) {
        return apiError(
          'FORBIDDEN',
          'Project does not belong to this organization.',
          403
        );
      }
    }

    const { task, created } = await createTaskWithOutbox({
      organizationId,
      projectId: projectId ?? null,
      userId: user.id,
      idempotencyKey,
      input: { companyName },
      workflowKind: 'research_company',
    });

    const workflowRun = await findWorkflowRunByTaskId(task.id, organizationId);

    return Response.json(
      { task, workflowRun, created },
      { status: created ? 201 : 200 }
    );
  } catch (err) {
    console.error('Research company creation error:', err);
    return apiError('INTERNAL_ERROR', 'An unexpected error occurred.', 500);
  }
}
