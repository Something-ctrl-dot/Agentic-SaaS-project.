import { PoolClient } from 'pg';
import dispatcherPool from '../pool-dispatcher';
import { withTenantContext } from '../transaction';

export type OutboxStatus = 'PENDING' | 'DISPATCHING' | 'DISPATCHED' | 'FAILED';

export interface OutboxEvent {
  id: string;
  organization_id: string;
  task_id: string;
  event_type: string;
  status: OutboxStatus;
  payload: Record<string, unknown> | null;
  attempts: number;
  lease_expires_at: Date | null;
  lease_owner: string | null;
  created_at: Date;
  updated_at: Date;
}

export async function createStartWorkflowEvent(
  taskId: string,
  organizationId: string
): Promise<OutboxEvent> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<OutboxEvent>(
      `INSERT INTO app.outbox_events (organization_id, task_id, event_type)
       VALUES ($1, $2, 'START_WORKFLOW')
       RETURNING *`,
      [organizationId, taskId]
    );
    return result.rows[0];
  });
}

export async function claimPendingEvent(workerId: string): Promise<OutboxEvent | null> {
  const client = await dispatcherPool.connect();
  try {
    await client.query('BEGIN');

    const result = await client.query<OutboxEvent>(
      `SELECT * FROM app.outbox_events
       WHERE status = 'PENDING'
       ORDER BY created_at
       FOR UPDATE SKIP LOCKED
       LIMIT 1`
    );

    if (result.rows.length === 0) {
      await client.query('COMMIT');
      return null;
    }

    const event = result.rows[0];

    const claimResult = await client.query<OutboxEvent>(
      `UPDATE app.outbox_events
       SET status = 'DISPATCHING',
           lease_expires_at = now() + interval '30 seconds',
           lease_owner = $2,
           attempts = attempts + 1,
           updated_at = now()
       WHERE id = $1 AND status = 'PENDING'
       RETURNING *`,
      [event.id, workerId]
    );

    await client.query('COMMIT');
    return claimResult.rows[0] || null;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function markOutboxDispatched(
  eventId: string,
  leaseOwner: string
): Promise<boolean> {
  const result = await dispatcherPool.query(
    `UPDATE app.outbox_events
     SET status = 'DISPATCHED',
         lease_expires_at = NULL,
         updated_at = now()
     WHERE id = $1
       AND status = 'DISPATCHING'
       AND lease_owner = $2`,
    [eventId, leaseOwner]
  );
  return (result.rowCount ?? 0) > 0;
}

export async function markOutboxFailed(
  eventId: string,
  leaseOwner: string
): Promise<boolean> {
  const result = await dispatcherPool.query(
    `UPDATE app.outbox_events
     SET status = 'FAILED',
         lease_expires_at = NULL,
         updated_at = now()
     WHERE id = $1
       AND status = 'DISPATCHING'
       AND lease_owner = $2`,
    [eventId, leaseOwner]
  );
  return (result.rowCount ?? 0) > 0;
}

export async function findExpiredLeases(): Promise<OutboxEvent[]> {
  const result = await dispatcherPool.query<OutboxEvent>(
    `SELECT * FROM app.outbox_events
     WHERE status = 'DISPATCHING'
       AND lease_expires_at < now()`
  );
  return result.rows;
}

export async function reclaimExpiredLeases(): Promise<OutboxEvent[]> {
  const result = await dispatcherPool.query<OutboxEvent>(
    `UPDATE app.outbox_events
     SET status = 'PENDING',
         lease_expires_at = NULL,
         lease_owner = NULL,
         updated_at = now()
     WHERE status = 'DISPATCHING'
       AND lease_expires_at < now()
     RETURNING *`
  );
  return result.rows;
}

export async function findOutboxByTaskId(
  taskId: string,
  organizationId: string
): Promise<OutboxEvent | null> {
  return withTenantContext(organizationId, async (client: PoolClient) => {
    const result = await client.query<OutboxEvent>(
      'SELECT * FROM app.outbox_events WHERE task_id = $1 AND organization_id = $2',
      [taskId, organizationId]
    );
    return result.rows[0] || null;
  });
}
