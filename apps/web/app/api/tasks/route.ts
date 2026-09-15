import { z } from 'zod';
import { getServerClient } from '@/lib/supabase';
import { apiError } from '@/lib/errors';
import {
  checkMembership,
  checkProjectOwnership,
  createTaskWithOutbox,
  findWorkflowRunByTaskId,
} from '@agentic/database';

const createTaskSchema = z.object({
  organizationId: z.string().uuid('organizationId must be a UUID'),
  projectId: z.string().uuid('projectId must be a UUID').nullable().optional(),
  idempotencyKey: z.string().min(1, 'idempotencyKey is required').max(255),
  input: z.record(z.unknown()).optional(),
});

export async function POST(request: Request) {
  try {
    const supabase = await getServerClient();
    const { data: { user }, error: authError } = await supabase.auth.getUser();

    if (authError || !user) {
      return apiError('UNAUTHORIZED', 'Not authenticated.', 401);
    }

    const body = await request.json().catch(() => ({}));
    const parsed = createTaskSchema.safeParse(body);

    if (!parsed.success) {
      const firstError = parsed.error.errors[0];
      return apiError('VALIDATION_ERROR', firstError?.message || 'Invalid input', 400);
    }

    const { organizationId, projectId, idempotencyKey, input } = parsed.data;

    const membership = await checkMembership(user.id, organizationId);
    if (!membership.isMember) {
      return apiError('FORBIDDEN', 'Not a member of this organization.', 403);
    }

    if (projectId) {
      const ownsProject = await checkProjectOwnership(user.id, organizationId, projectId);
      if (!ownsProject) {
        return apiError('FORBIDDEN', 'Project does not belong to this organization.', 403);
      }
    }

    const { task, created } = await createTaskWithOutbox({
      organizationId,
      projectId: projectId ?? null,
      userId: user.id,
      idempotencyKey,
      input,
    });

    const workflowRun = await findWorkflowRunByTaskId(task.id, organizationId);

    return Response.json(
      { task, workflowRun, created },
      { status: created ? 201 : 200 }
    );
  } catch (err) {
    console.error('Task creation error:', err);
    return apiError('INTERNAL_ERROR', 'An unexpected error occurred.', 500);
  }
}
