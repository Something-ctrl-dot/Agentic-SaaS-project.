/**
 * V2-H.4.6 — focused tests for the reconciliation library and CLI.
 *
 * No DB. No Temporal. All classification is pure; the reconcile() driver
 * is exercised with a fake Pool and a fake Temporal client.
 */

import {
  classifyRecord,
  type ClassifyInput,
} from '../recovery/classify';
import {
  isTemporalNotFound,
  reconcile,
} from '../recovery/inspect';

interface Result { name: string; pass: boolean; detail: string; }
const results: Result[] = [];
function record(name: string, pass: boolean, detail = ''): void {
  results.push({ name, pass, detail });
}

function mkTemporal(name: string): ClassifyInput['temporal'] {
  return { kind: 'status', name: name as never };
}

function baseTask(status: string, cancel = false) {
  return { status: status as never, cancellation_requested: cancel };
}
function baseWr(status: string) {
  return { status: status as never };
}
function baseOutbox(status: string) {
  return { status: status as never };
}

function expectClass(
  name: string,
  input: ClassifyInput,
  expected: string
): void {
  const { classification, reason } = classifyRecord(input);
  record(name, classification === expected, classification + ' :: ' + reason);
}

async function main(): Promise<void> {
  // ------- Phase 10 cases A-O -------

  // A. Outbox PENDING; no Temporal execution found (pre-dispatch — expected).
  expectClass(
    'A. outbox PENDING, no temporal, task CREATED → REVIEW_REQUIRED',
    {
      task: baseTask('CREATED'),
      workflow_run: baseWr('DISPATCH_PENDING'),
      outbox: baseOutbox('PENDING'),
      workflow_id: 'task-1',
      temporal: { kind: 'not_found' },
    },
    'REVIEW_REQUIRED'
  );

  // A'. Outbox PENDING; no Temporal; task already RUNNING → conflict.
  expectClass(
    'A2. outbox PENDING, no temporal, task RUNNING → CONFLICT',
    {
      task: baseTask('RUNNING'),
      workflow_run: baseWr('DISPATCH_PENDING'),
      outbox: baseOutbox('PENDING'),
      workflow_id: 'task-1',
      temporal: { kind: 'not_found' },
    },
    'CONFLICT'
  );

  // B. Outbox PENDING; Temporal execution RUNNING.
  expectClass(
    'B. outbox PENDING, temporal RUNNING → CONFLICT',
    {
      task: baseTask('QUEUED'),
      workflow_run: baseWr('DISPATCH_PENDING'),
      outbox: baseOutbox('PENDING'),
      workflow_id: 'task-1',
      temporal: mkTemporal('RUNNING'),
    },
    'CONFLICT'
  );

  // C. Outbox PENDING; Temporal execution COMPLETED.
  expectClass(
    'C. outbox PENDING, temporal COMPLETED → CONFLICT',
    {
      task: baseTask('QUEUED'),
      workflow_run: baseWr('DISPATCH_PENDING'),
      outbox: baseOutbox('PENDING'),
      workflow_id: 'task-1',
      temporal: mkTemporal('COMPLETED'),
    },
    'CONFLICT'
  );

  // D. Outbox DISPATCHED; Temporal execution RUNNING.
  expectClass(
    'D. outbox DISPATCHED, temporal RUNNING → CONSISTENT',
    {
      task: baseTask('RUNNING'),
      workflow_run: baseWr('RUNNING'),
      outbox: baseOutbox('DISPATCHED'),
      workflow_id: 'task-1',
      temporal: mkTemporal('RUNNING'),
    },
    'CONSISTENT'
  );

  // E. Outbox DISPATCHED; Temporal execution COMPLETED.
  expectClass(
    'E. outbox DISPATCHED, temporal COMPLETED (task still RUNNING) → REVIEW_REQUIRED',
    {
      task: baseTask('RUNNING'),
      workflow_run: baseWr('RUNNING'),
      outbox: baseOutbox('DISPATCHED'),
      workflow_id: 'task-1',
      temporal: mkTemporal('COMPLETED'),
    },
    'REVIEW_REQUIRED'
  );

  // F. Outbox DISPATCHED; workflow not found.
  expectClass(
    'F. outbox DISPATCHED, no temporal → REVIEW_REQUIRED',
    {
      task: baseTask('RUNNING'),
      workflow_run: baseWr('RUNNING'),
      outbox: baseOutbox('DISPATCHED'),
      workflow_id: 'task-1',
      temporal: { kind: 'not_found' },
    },
    'REVIEW_REQUIRED'
  );

  // G. Task COMPLETED; Temporal execution is running.
  expectClass(
    'G. task COMPLETED, temporal RUNNING → CONFLICT',
    {
      task: baseTask('COMPLETED'),
      workflow_run: baseWr('COMPLETED'),
      outbox: baseOutbox('DISPATCHED'),
      workflow_id: 'task-1',
      temporal: mkTemporal('RUNNING'),
    },
    'CONFLICT'
  );

  // H. Task FAILED; Temporal execution is still running.
  expectClass(
    'H. task FAILED, temporal RUNNING → CONFLICT',
    {
      task: baseTask('FAILED'),
      workflow_run: baseWr('FAILED'),
      outbox: baseOutbox('DISPATCHED'),
      workflow_id: 'task-1',
      temporal: mkTemporal('RUNNING'),
    },
    'CONFLICT'
  );

  // I. Task absent; Temporal execution exists.
  expectClass(
    'I. task absent (orphaned workflow_run), temporal exists → CONFLICT',
    {
      task: null,
      workflow_run: baseWr('RUNNING'),
      outbox: null,
      workflow_id: 'task-1',
      temporal: mkTemporal('RUNNING'),
    },
    'CONFLICT'
  );

  // K. Temporal inspection timed out / unauthorized.
  expectClass(
    'K. temporal unavailable → TEMPORAL_UNAVAILABLE',
    {
      task: baseTask('RUNNING'),
      workflow_run: baseWr('RUNNING'),
      outbox: baseOutbox('DISPATCHED'),
      workflow_id: 'task-1',
      temporal: { kind: 'unavailable', reason: 'connection refused' },
    },
    'TEMPORAL_UNAVAILABLE'
  );

  // L. Workflow ID missing.
  expectClass(
    'L. workflow_id null → INSUFFICIENT_EVIDENCE',
    {
      task: baseTask('RUNNING'),
      workflow_run: baseWr('RUNNING'),
      outbox: baseOutbox('DISPATCHED'),
      workflow_id: null,
      temporal: { kind: 'missing_id' },
    },
    'INSUFFICIENT_EVIDENCE'
  );

  // M. Outbox refers to missing task — same as orphaned (task=null + outbox).
  expectClass(
    'M. outbox present but task null → CONFLICT (orphaned)',
    {
      task: null,
      workflow_run: baseWr('RUNNING'),
      outbox: baseOutbox('DISPATCHED'),
      workflow_id: 'task-1',
      temporal: mkTemporal('RUNNING'),
    },
    'CONFLICT'
  );

  // N. Workflow-run RUNNING but task terminal.
  expectClass(
    'N. wr RUNNING + task COMPLETED → CONFLICT',
    {
      task: baseTask('COMPLETED'),
      workflow_run: baseWr('RUNNING'),
      outbox: baseOutbox('DISPATCHED'),
      workflow_id: 'task-1',
      temporal: mkTemporal('COMPLETED'),
    },
    'CONFLICT'
  );

  // O. Cancellation requested but unconfirmed.
  expectClass(
    'O. cancel requested, temporal still RUNNING → REVIEW_REQUIRED',
    {
      task: baseTask('RUNNING', true),
      workflow_run: baseWr('RUNNING'),
      outbox: baseOutbox('DISPATCHED'),
      workflow_id: 'task-1',
      temporal: mkTemporal('RUNNING'),
    },
    'REVIEW_REQUIRED'
  );

  // Boundary — empty task list should not be "all consistent".

  // ------- isTemporalNotFound -------
  record(
    'isTemporalNotFound: grpc code 5',
    isTemporalNotFound({ code: 5 }) === true,
    'code=5'
  );
  record(
    'isTemporalNotFound: message "workflow not found"',
    isTemporalNotFound(new Error('workflow not found')) === true,
    'match'
  );
  record(
    'isTemporalNotFound: message "no rows in result set"',
    isTemporalNotFound(new Error('no rows in result set')) === true,
    'match'
  );
  record(
    'isTemporalNotFound: connection refused → false',
    isTemporalNotFound(new Error('connection refused')) === false,
    'false'
  );

  // ------- reconcile() with fake pool + fake temporal -------

  interface FakeRow {
    task_id: string;
    organization_id: string;
    workflow_run_id: string | null;
    workflow_run_status: string | null;
    task_status: string | null;
    task_cancellation_requested: boolean | null;
    workflow_id: string | null;
    outbox_event_id: string | null;
    outbox_status: string | null;
  }

  function fakePool(rows: FakeRow[]) {
    return {
      query: async () => ({ rows }),
    } as unknown as import('pg').Pool;
  }

  function fakeTemporal(
    describe: (id: string) => Promise<{ status: { name: string }; runId: string }>
  ) {
    return {
      workflow: {
        getHandle: (id: string) => ({ describe: () => describe(id) }),
      },
    };
  }

  // Empty DB → all_consistent = false, no throw.
  {
    const r = await reconcile({
      pool: fakePool([]),
      temporal: fakeTemporal(async () => ({ status: { name: 'RUNNING' }, runId: 'x' })),
    });
    record(
      'reconcile: empty rows → all_consistent false',
      r.all_consistent === false && r.totals.total === 0,
      'total=' + r.totals.total
    );
  }

  // One consistent row → all_consistent = true.
  {
    const row: FakeRow = {
      task_id: 't1',
      organization_id: 'o1',
      workflow_run_id: 'wr1',
      workflow_run_status: 'RUNNING',
      task_status: 'RUNNING',
      task_cancellation_requested: false,
      workflow_id: 'task-1',
      outbox_event_id: 'ob1',
      outbox_status: 'DISPATCHED',
    };
    const r = await reconcile({
      pool: fakePool([row]),
      temporal: fakeTemporal(async () => ({ status: { name: 'RUNNING' }, runId: 'r1' })),
    });
    record(
      'reconcile: one consistent row → all_consistent true',
      r.all_consistent === true && r.totals.CONSISTENT === 1,
      JSON.stringify(r.totals)
    );
  }

  // One conflict → all_consistent = false, count = 1.
  {
    const row: FakeRow = {
      task_id: 't1',
      organization_id: 'o1',
      workflow_run_id: 'wr1',
      workflow_run_status: 'RUNNING',
      task_status: 'RUNNING',
      task_cancellation_requested: false,
      workflow_id: 'task-1',
      outbox_event_id: 'ob1',
      outbox_status: 'PENDING',
    };
    const r = await reconcile({
      pool: fakePool([row]),
      temporal: fakeTemporal(async () => ({ status: { name: 'RUNNING' }, runId: 'r1' })),
    });
    record(
      'reconcile: conflict row → all_consistent false + CONFLICT count 1',
      r.all_consistent === false && r.totals.CONFLICT === 1,
      JSON.stringify(r.totals)
    );
  }

  // Temporal unreachable → all_consistent = false, temporal_reachable = false.
  {
    const row: FakeRow = {
      task_id: 't1',
      organization_id: 'o1',
      workflow_run_id: 'wr1',
      workflow_run_status: 'RUNNING',
      task_status: 'RUNNING',
      task_cancellation_requested: false,
      workflow_id: 'task-1',
      outbox_event_id: 'ob1',
      outbox_status: 'DISPATCHED',
    };
    const r = await reconcile({
      pool: fakePool([row]),
      temporal: fakeTemporal(async () => {
        throw new Error('connection refused');
      }),
    });
    record(
      'reconcile: temporal down → TEMPORAL_UNAVAILABLE + temporal_reachable false',
      r.all_consistent === false &&
        r.temporal_reachable === false &&
        r.totals.TEMPORAL_UNAVAILABLE === 1,
      JSON.stringify(r.totals) + ' reachable=' + r.temporal_reachable
    );
  }

  // Report schema_version and generated_at present.
  {
    const r = await reconcile({
      pool: fakePool([]),
      temporal: fakeTemporal(async () => ({ status: { name: 'RUNNING' }, runId: 'x' })),
    });
    record(
      'reconcile: report has schema_version=1 and generated_at',
      r.schema_version === 1 && typeof r.generated_at === 'string' && r.generated_at.length > 0,
      'schema_version=' + r.schema_version
    );
  }

  // ------- summary -------
  let pass = 0;
  let allPass = true;
  console.log('');
  console.log('[RECONCILE-TEST] Results:');
  for (const r of results) {
    console.log(
      '  [' + (r.pass ? 'PASS' : 'FAIL') + '] ' + r.name + (r.detail ? ': ' + r.detail : '')
    );
    if (r.pass) pass++;
    else allPass = false;
  }
  console.log('');
  console.log('[RECONCILE-TEST] ' + pass + '/' + results.length + ' passed');
  if (!allPass) {
    console.log('[RECONCILE-TEST] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[RECONCILE-TEST] All reconciliation tests passed');
}

main().catch((err) => {
  console.error('[RECONCILE-TEST] FATAL', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
