'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';

interface Organization {
  id: string;
  name: string;
  role: string;
}

interface ApiError {
  error?: { code: string; message: string };
}

const styles = {
  page: {
    maxWidth: '560px',
    margin: '50px auto',
    padding: '20px',
    fontFamily: 'sans-serif',
  } as const,
  h1: { marginBottom: '8px' } as const,
  subtitle: { color: '#666', marginBottom: '24px' } as const,
  label: {
    display: 'block',
    marginBottom: '6px',
    fontWeight: 600,
    fontSize: '14px',
  } as const,
  input: {
    width: '100%',
    padding: '10px',
    fontSize: '16px',
    boxSizing: 'border-box' as const,
    border: '1px solid #ccc',
    borderRadius: '5px',
  } as const,
  select: {
    width: '100%',
    padding: '10px',
    fontSize: '16px',
    boxSizing: 'border-box' as const,
    border: '1px solid #ccc',
    borderRadius: '5px',
    backgroundColor: 'white',
  } as const,
  button: {
    padding: '12px',
    fontSize: '16px',
    backgroundColor: '#0070f3',
    color: 'white',
    border: 'none',
    borderRadius: '5px',
    cursor: 'pointer',
    marginTop: '8px',
  } as const,
  buttonDisabled: {
    padding: '12px',
    fontSize: '16px',
    backgroundColor: '#9ac6f5',
    color: 'white',
    border: 'none',
    borderRadius: '5px',
    cursor: 'not-allowed',
    marginTop: '8px',
  } as const,
  field: { marginBottom: '20px' } as const,
  error: {
    marginTop: '16px',
    padding: '10px',
    backgroundColor: '#fee',
    border: '1px solid #fcc',
    borderRadius: '5px',
    color: '#900',
  } as const,
  empty: {
    padding: '20px',
    backgroundColor: '#f5f5f5',
    borderRadius: '5px',
    color: '#666',
  } as const,
};

function mapApiError(code: string | undefined, fallback: string): string {
  switch (code) {
    case 'UNAUTHORIZED':
      return 'Please sign in to continue.';
    case 'FORBIDDEN':
      return "You don't have access to this organization.";
    case 'VALIDATION_ERROR':
      return fallback || 'Please check your input.';
    case 'INTERNAL_ERROR':
      return 'Something went wrong. Please try again.';
    default:
      return fallback || 'Something went wrong. Please try again.';
  }
}

export default function ResearchPage() {
  const router = useRouter();
  const [loading, setLoading] = useState(true);
  const [authenticated, setAuthenticated] = useState(false);
  const [orgs, setOrgs] = useState<Organization[]>([]);
  const [selectedOrgId, setSelectedOrgId] = useState<string>('');
  const [companyName, setCompanyName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const meRes = await fetch('/api/auth/me');
        if (!meRes.ok) {
          if (!cancelled) {
            setAuthenticated(false);
            setLoading(false);
          }
          return;
        }
        if (cancelled) return;
        setAuthenticated(true);

        const orgsRes = await fetch('/api/me/organizations');
        if (cancelled) return;
        if (orgsRes.ok) {
          const data = (await orgsRes.json()) as { organizations: Organization[] };
          setOrgs(data.organizations);
          if (data.organizations.length === 1) {
            setSelectedOrgId(data.organizations[0].id);
          }
        }
      } catch {
        if (!cancelled) setError('Network error. Please try again.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submitting) return;

    const trimmed = companyName.trim();
    if (!trimmed) {
      setError('Please enter a company name.');
      return;
    }
    if (trimmed.length > 200) {
      setError('Company name must be at most 200 characters.');
      return;
    }
    if (!selectedOrgId) {
      setError('Please select an organization.');
      return;
    }

    setSubmitting(true);
    setError(null);

    try {
      const res = await fetch('/api/research/company', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          organizationId: selectedOrgId,
          projectId: null,
          idempotencyKey:
            typeof crypto !== 'undefined' && 'randomUUID' in crypto
              ? crypto.randomUUID()
              : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          companyName: trimmed,
        }),
      });

      const body = (await res.json().catch(() => ({}))) as
        | { task?: { id: string }; error?: { code: string; message: string } }
        | ApiError;

      if (res.status === 401) {
        setError('Please sign in to continue.');
        setSubmitting(false);
        return;
      }

      if (!res.ok || !('task' in body) || !body.task?.id) {
        const code = 'error' in body ? body.error?.code : undefined;
        const msg = 'error' in body ? body.error?.message : undefined;
        setError(mapApiError(code, msg || 'Could not submit research request.'));
        setSubmitting(false);
        return;
      }

      const taskId = body.task.id;
      router.push(`/research/${encodeURIComponent(taskId)}`);
      // Do NOT clear submitting — the navigation will unmount this view.
    } catch {
      setError('Network error. Please try again.');
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <div style={styles.page}>
        <p>Loading…</p>
      </div>
    );
  }

  if (!authenticated) {
    return (
      <div style={styles.page}>
        <h1 style={styles.h1}>Research Company</h1>
        <p style={styles.subtitle}>Please sign in to continue.</p>
        <a href="/" style={{ color: '#0070f3' }}>
          Go to sign in
        </a>
      </div>
    );
  }

  if (orgs.length === 0) {
    return (
      <div style={styles.page}>
        <h1 style={styles.h1}>Research Company</h1>
        <div style={styles.empty}>
          No organization is available for your account yet.
        </div>
        <p style={{ marginTop: '16px' }}>
          <a href="/" style={{ color: '#0070f3' }}>
            Back to home
          </a>
        </p>
      </div>
    );
  }

  return (
    <div style={styles.page}>
      <h1 style={styles.h1}>Research Company</h1>
      <p style={styles.subtitle}>
        Enter a company name to start a durable research task.
      </p>

      <form onSubmit={handleSubmit} noValidate>
        {orgs.length > 1 && (
          <div style={styles.field}>
            <label htmlFor="organization" style={styles.label}>
              Organization
            </label>
            <select
              id="organization"
              value={selectedOrgId}
              onChange={(e) => setSelectedOrgId(e.target.value)}
              style={styles.select}
              disabled={submitting}
              required
            >
              <option value="">Select organization…</option>
              {orgs.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          </div>
        )}

        <div style={styles.field}>
          <label htmlFor="companyName" style={styles.label}>
            Company name
          </label>
          <input
            id="companyName"
            type="text"
            value={companyName}
            onChange={(e) => setCompanyName(e.target.value)}
            maxLength={200}
            placeholder="e.g. Anthropic"
            style={styles.input}
            disabled={submitting}
            required
            autoComplete="off"
          />
        </div>

        <button
          type="submit"
          style={submitting ? styles.buttonDisabled : styles.button}
          disabled={submitting}
        >
          {submitting ? 'Starting research…' : 'Start research'}
        </button>
      </form>

      {error && (
        <div style={styles.error} role="alert">
          {error}
        </div>
      )}

      <p style={{ marginTop: '24px' }}>
        <a href="/" style={{ color: '#0070f3' }}>
          Back to home
        </a>
      </p>
    </div>
  );
}
