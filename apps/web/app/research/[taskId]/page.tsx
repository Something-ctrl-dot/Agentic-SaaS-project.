'use client';

import { useState, useEffect, useRef, useCallback } from 'react';

type TaskStatus =
  | 'CREATED'
  | 'QUEUED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

type VerificationStatus =
  | 'SUPPORTED'
  | 'UNSUPPORTED'
  | 'CONTRADICTED'
  | 'UNCERTAIN';

interface Organization {
  id: string;
  name: string;
  role: string;
}

interface ResearchOutput {
  companyName: string;
  brief: {
    summary: string;
    sections: { title: string; claimIds: string[] }[];
  };
  verification: {
    passed: boolean;
    claimVerifications: {
      claimId: string;
      status: VerificationStatus;
      rationale: string;
    }[];
  };
  sourceIds: string[];
}

interface TaskResponse {
  task?: {
    id: string;
    status: TaskStatus;
    output?: ResearchOutput | null;
  };
}

const POLL_INTERVAL_MS = 2500;
const MAX_POLL_DURATION_MS = 10 * 60 * 1000;
const MAX_CONSECUTIVE_FAILURES = 5;

const styles = {
  page: {
    maxWidth: '720px',
    margin: '50px auto',
    padding: '20px',
    fontFamily: 'sans-serif',
  } as const,
  h1: { marginBottom: '8px' } as const,
  subtitle: { color: '#666', marginBottom: '24px' } as const,
  card: {
    border: '1px solid #e5e5e5',
    borderRadius: '8px',
    padding: '20px',
    marginBottom: '16px',
    backgroundColor: '#fff',
  } as const,
  chip: {
    display: 'inline-block',
    padding: '3px 8px',
    margin: '2px 4px 2px 0',
    fontSize: '12px',
    backgroundColor: '#f0f0f0',
    borderRadius: '4px',
    fontFamily: 'monospace',
    color: '#444',
  } as const,
  error: {
    marginTop: '16px',
    padding: '12px',
    backgroundColor: '#fee',
    border: '1px solid #fcc',
    borderRadius: '5px',
    color: '#900',
  } as const,
  sectionTitle: {
    marginBottom: '6px',
    fontSize: '15px',
    fontWeight: 600,
  } as const,
  rationale: {
    fontSize: '13px',
    color: '#444',
    marginTop: '4px',
    marginLeft: '8px',
  } as const,
  passed: {
    padding: '8px 12px',
    borderRadius: '5px',
    backgroundColor: '#efe',
    color: '#070',
    fontWeight: 600,
    display: 'inline-block',
  } as const,
  notPassed: {
    padding: '8px 12px',
    borderRadius: '5px',
    backgroundColor: '#fee',
    color: '#900',
    fontWeight: 600,
    display: 'inline-block',
  } as const,
};

function statusColor(status: VerificationStatus): string {
  switch (status) {
    case 'SUPPORTED':
      return '#16a34a';
    case 'CONTRADICTED':
      return '#dc2626';
    case 'UNSUPPORTED':
      return '#6b7280';
    case 'UNCERTAIN':
      return '#d97706';
  }
}

function statusChip(color: string) {
  return {
    display: 'inline-block',
    padding: '3px 10px',
    fontSize: '12px',
    fontWeight: 600,
    backgroundColor: color,
    color: 'white',
    borderRadius: '12px',
  } as const;
}

function isTerminal(status: TaskStatus): boolean {
  return status === 'COMPLETED' || status === 'FAILED' || status === 'CANCELLED';
}

function statusLabel(status: TaskStatus): string {
  switch (status) {
    case 'CREATED':
      return 'Preparing task…';
    case 'QUEUED':
      return 'Queued…';
    case 'RUNNING':
      return 'Researching company…';
    case 'COMPLETED':
      return 'Completed';
    case 'FAILED':
      return 'Research failed';
    case 'CANCELLED':
      return 'Research was cancelled';
  }
}

export default function ResearchTaskPage({
  params,
}: {
  params: { taskId: string };
}) {
  const taskId = params.taskId;

  const [orgLoading, setOrgLoading] = useState(true);
  const [orgs, setOrgs] = useState<Organization[]>([]);
  const [selectedOrgId, setSelectedOrgId] = useState<string>('');

  const [status, setStatus] = useState<TaskStatus | null>(null);
  const [output, setOutput] = useState<ResearchOutput | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [terminal, setTerminal] = useState(false);

  const failuresRef = useRef(0);
  const startedAtRef = useRef<number>(0);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const meRes = await fetch('/api/auth/me');
        if (!meRes.ok) {
          if (!cancelled) setPollError('Please sign in to continue.');
          return;
        }
        const orgRes = await fetch('/api/me/organizations');
        if (!orgRes.ok) {
          if (!cancelled)
            setPollError('Could not load your organization context.');
          return;
        }
        const data = (await orgRes.json()) as { organizations: Organization[] };
        if (cancelled) return;
        setOrgs(data.organizations);
        if (data.organizations.length === 1) {
          setSelectedOrgId(data.organizations[0].id);
        }
      } catch {
        if (!cancelled)
          setPollError('Network error while loading organization context.');
      } finally {
        if (!cancelled) setOrgLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, []);

  const pollOnce = useCallback(async () => {
    if (!selectedOrgId) return;
    try {
      const res = await fetch(
        `/api/tasks/${encodeURIComponent(taskId)}?organizationId=${encodeURIComponent(selectedOrgId)}`
      );

      if (res.status === 401) {
        setPollError('Please sign in to continue.');
        setTerminal(true);
        return;
      }
      if (res.status === 403) {
        setPollError("You don't have access to this organization.");
        setTerminal(true);
        return;
      }
      if (res.status === 404) {
        setPollError('Task not found.');
        setTerminal(true);
        return;
      }
      if (!res.ok) {
        failuresRef.current += 1;
        if (failuresRef.current >= MAX_CONSECUTIVE_FAILURES) {
          setPollError('Lost connection to the server. Please refresh the page.');
          setTerminal(true);
        } else {
          setReconnecting(true);
        }
        return;
      }

      failuresRef.current = 0;
      setReconnecting(false);

      const body = (await res.json()) as TaskResponse;
      if (!body.task) {
        setPollError('Unexpected response from server.');
        setTerminal(true);
        return;
      }

      setStatus(body.task.status);
      if (body.task.status === 'COMPLETED' && body.task.output) {
        setOutput(body.task.output);
      }
      if (isTerminal(body.task.status)) {
        setTerminal(true);
      }
    } catch {
      failuresRef.current += 1;
      if (failuresRef.current >= MAX_CONSECUTIVE_FAILURES) {
        setPollError('Lost connection to the server. Please refresh the page.');
        setTerminal(true);
      } else {
        setReconnecting(true);
      }
    }
  }, [taskId, selectedOrgId]);

  useEffect(() => {
    if (!selectedOrgId || terminal) return;
    startedAtRef.current = Date.now();
    void pollOnce();

    intervalRef.current = setInterval(() => {
      if (Date.now() - startedAtRef.current > MAX_POLL_DURATION_MS) {
        setPollError('Research is taking longer than expected. Please refresh later.');
        setTerminal(true);
        if (intervalRef.current) clearInterval(intervalRef.current);
        intervalRef.current = null;
        return;
      }
      void pollOnce();
    }, POLL_INTERVAL_MS);

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };
  }, [selectedOrgId, terminal, pollOnce]);

  if (orgLoading) {
    return (
      <div style={styles.page}>
        <p>Loading…</p>
      </div>
    );
  }

  if (orgs.length === 0) {
    return (
      <div style={styles.page}>
        <h1 style={styles.h1}>Research</h1>
        <div style={styles.error} role="alert">
          No organization is available for your account.
        </div>
        <p style={{ marginTop: '16px' }}>
          <a href="/research" style={{ color: '#0070f3' }}>
            Back to research
          </a>
        </p>
      </div>
    );
  }

  if (orgs.length > 1 && !selectedOrgId) {
    return (
      <div style={styles.page}>
        <h1 style={styles.h1}>Research</h1>
        <p style={styles.subtitle}>Choose an organization to view this task.</p>
        <select
          value={selectedOrgId}
          onChange={(e) => setSelectedOrgId(e.target.value)}
          style={{
            padding: '10px',
            fontSize: '16px',
            width: '100%',
            maxWidth: '360px',
          }}
        >
          <option value="">Select organization…</option>
          {orgs.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </select>
      </div>
    );
  }

  return (
    <div style={styles.page}>
      <h1 style={styles.h1}>Research</h1>
      {status && <p style={styles.subtitle}>{statusLabel(status)}</p>}
      {!status && <p style={styles.subtitle}>Loading task…</p>}

      {reconnecting && (
        <p style={{ color: '#d97706', fontSize: '14px' }}>
          Connection issue — reconnecting…
        </p>
      )}

      {pollError && (
        <div style={styles.error} role="alert">
          {pollError}
        </div>
      )}

      {status === 'FAILED' && !pollError && (
        <div style={styles.error} role="alert">
          Research failed. Please try again.
        </div>
      )}

      {status === 'CANCELLED' && !pollError && (
        <div style={styles.card}>Research was cancelled.</div>
      )}

      {status === 'COMPLETED' && output && (
        <>
          <div style={styles.card}>
            <h2 style={{ marginTop: 0 }}>{output.companyName}</h2>
            <p style={{ whiteSpace: 'pre-wrap' }}>{output.brief.summary}</p>
          </div>

          {output.brief.sections.map((section, i) => (
            <div key={i} style={styles.card}>
              <div style={styles.sectionTitle}>{section.title}</div>
              {section.claimIds.length > 0 ? (
                <div>
                  {section.claimIds.map((cid) => (
                    <span key={cid} style={styles.chip}>
                      {cid}
                    </span>
                  ))}
                </div>
              ) : (
                <p style={{ color: '#999', fontSize: '13px' }}>
                  No evidence references.
                </p>
              )}
            </div>
          ))}

          <div style={styles.card}>
            <div style={{ marginBottom: '12px' }}>
              <strong>Verification: </strong>
              <span
                style={
                  output.verification.passed ? styles.passed : styles.notPassed
                }
              >
                {output.verification.passed ? 'Passed' : 'Did not pass'}
              </span>
            </div>
            {output.verification.claimVerifications.map((v) => (
              <div key={v.claimId} style={{ marginBottom: '12px' }}>
                <span style={statusChip(statusColor(v.status))}>
                  {v.status}
                </span>{' '}
                <span style={styles.chip}>{v.claimId}</span>
                <div style={styles.rationale}>{v.rationale}</div>
              </div>
            ))}
          </div>

          {output.sourceIds.length > 0 && (
            <div style={styles.card}>
              <div style={styles.sectionTitle}>Source references</div>
              <div>
                {output.sourceIds.map((sid) => (
                  <span key={sid} style={styles.chip}>
                    {sid}
                  </span>
                ))}
              </div>
              <p style={{ color: '#999', fontSize: '12px', marginTop: '8px' }}>
                Source contents are not returned by this API.
              </p>
            </div>
          )}
        </>
      )}

      <p style={{ marginTop: '24px' }}>
        <a href="/research" style={{ color: '#0070f3' }}>
          Start another research
        </a>
      </p>
    </div>
  );
}
