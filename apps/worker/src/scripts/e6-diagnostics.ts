/**
 * V2-G.8 / E6 — Runtime precondition diagnostic: pure logic.
 *
 * No I/O. No network. No process.env reads. No side effects.
 * Consumes pre-classified inputs from a runtime script and produces a
 * deterministic DiagnosticResult classifying the live E4 environment
 * as READY or BLOCKED.
 *
 * Reused by: test-e6-runtime-precondition.ts (runtime I/O layer),
 *            test-e6-diagnostics.ts           (offline pure tests).
 */

export type EnvCategory = 'REQUIRED' | 'CONDITIONAL' | 'OPTIONAL' | 'DEFAULTED';

export type EnvStatus =
  | 'PRESENT'
  | 'MISSING_REQUIRED'
  | 'MISSING_CONDITIONAL'
  | 'MISSING_OPTIONAL'
  | 'DEFAULTED';

export type NetStatus = 'PASS' | 'FAIL' | 'NOT_VERIFIED';

export type Verdict = 'READY' | 'BLOCKED';

export interface EnvCheckInput {
  name: string;
  category: EnvCategory;
  present: boolean;
}

export interface NetCheckInput {
  name: string;
  target: string;
  status: NetStatus;
}

export interface DiagnosticInput {
  env: EnvCheckInput[];
  tcp: NetCheckInput[];
  http: NetCheckInput[];
  provider: NetCheckInput[];
}

export interface EnvCheckResult {
  name: string;
  category: EnvCategory;
  status: EnvStatus;
  blocking: boolean;
}

export interface NetCheckResult {
  name: string;
  target: string;
  status: NetStatus;
  blocking: boolean;
}

export interface DiagnosticResult {
  verdict: Verdict;
  env: EnvCheckResult[];
  tcp: NetCheckResult[];
  http: NetCheckResult[];
  provider: NetCheckResult[];
  blockers: string[];
}

function classifyEnvCheck(input: EnvCheckInput): EnvCheckResult {
  if (input.present) {
    return {
      name: input.name,
      category: input.category,
      status: 'PRESENT',
      blocking: false,
    };
  }
  switch (input.category) {
    case 'REQUIRED':
      return { name: input.name, category: 'REQUIRED', status: 'MISSING_REQUIRED', blocking: true };
    case 'CONDITIONAL':
      return { name: input.name, category: 'CONDITIONAL', status: 'MISSING_CONDITIONAL', blocking: true };
    case 'OPTIONAL':
      return { name: input.name, category: 'OPTIONAL', status: 'MISSING_OPTIONAL', blocking: false };
    case 'DEFAULTED':
      return { name: input.name, category: 'DEFAULTED', status: 'DEFAULTED', blocking: false };
  }
}

function classifyNetCheck(input: NetCheckInput): NetCheckResult {
  return {
    name: input.name,
    target: input.target,
    status: input.status,
    blocking: input.status === 'FAIL',
  };
}

export function classifyDiagnostic(input: DiagnosticInput): DiagnosticResult {
  const env = input.env.map(classifyEnvCheck);
  const tcp = input.tcp.map(classifyNetCheck);
  const http = input.http.map(classifyNetCheck);
  const provider = input.provider.map(classifyNetCheck);

  const blockers: string[] = [];
  for (const e of env) if (e.blocking) blockers.push(`env:${e.name}:${e.status}`);
  for (const t of tcp) if (t.blocking) blockers.push(`tcp:${redactTarget(t.target)}:FAIL`);
  for (const h of http) if (h.blocking) blockers.push(`http:${redactTarget(h.target)}:FAIL`);
  for (const p of provider) if (p.blocking) blockers.push(`provider:${redactTarget(p.target)}:FAIL`);

  const verdict: Verdict = blockers.length === 0 ? 'READY' : 'BLOCKED';
  return { verdict, env, tcp, http, provider, blockers };
}

/**
 * Redact credentials embedded in URLs of the form scheme://user:pass@host.
 * Non-URL targets are returned unchanged.
 */
export function redactTarget(target: string): string {
  return target.replace(/(:\/\/)[^/@\s]+@/, '$1***@');
}

export function formatDiagnosticReport(result: DiagnosticResult): string {
  const lines: string[] = [];
  lines.push('[E6] Runtime precondition diagnostic');

  lines.push('');
  lines.push('Environment checks:');
  for (const e of result.env) {
    lines.push(
      `  [${e.status}] ${e.name} (${e.category})${e.blocking ? ' [BLOCKING]' : ''}`
    );
  }

  lines.push('');
  lines.push('TCP checks:');
  for (const t of result.tcp) {
    lines.push(
      `  [${t.status}] ${t.name} (${redactTarget(t.target)})${t.blocking ? ' [BLOCKING]' : ''}`
    );
  }

  lines.push('');
  lines.push('HTTP checks:');
  for (const h of result.http) {
    lines.push(
      `  [${h.status}] ${h.name} (${redactTarget(h.target)})${h.blocking ? ' [BLOCKING]' : ''}`
    );
  }

  lines.push('');
  lines.push('Provider checks:');
  for (const p of result.provider) {
    lines.push(
      `  [${p.status}] ${p.name} (${redactTarget(p.target)})${p.blocking ? ' [BLOCKING]' : ''}`
    );
  }

  lines.push('');
  if (result.verdict === 'READY') {
    lines.push('[E6] Verdict: READY — all required preconditions satisfied');
  } else {
    lines.push('[E6] Verdict: BLOCKED');
    lines.push('[E6] Blockers:');
    for (const b of result.blockers) {
      lines.push('  - ' + b);
    }
  }
  return lines.join('\n');
}
