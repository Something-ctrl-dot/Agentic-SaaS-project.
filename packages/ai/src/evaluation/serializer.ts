/**
 * E1 — Deterministic artifact serializer.
 *
 * Pure function. No I/O, no clock, no randomness, no providers, no LLM.
 *
 * Canonical JSON output rules:
 *   - Object keys emitted in lexicographic order.
 *   - Arrays preserve original order.
 *   - null preserved; undefined object properties omitted.
 *   - Strings preserved verbatim (no truncation).
 *   - Non-finite numbers serialize as null (JSON semantics).
 *   - Sensitive key names are recursively replaced with "[REDACTED]".
 *     Denylist matches packages/observability/src/logger.ts exactly.
 *   - Input artifact is NOT mutated.
 *
 * The contract types in ./contracts.ts are FROZEN. This module does not
 * alter, extend, or replace them. It serializes the existing RunArtifact.
 */

import type { RunArtifact } from './contracts';

const SENSITIVE_KEY_NAMES: ReadonlySet<string> = new Set<string>([
  'password',
  'token',
  'api_key',
  'apikey',
  'authorization',
  'cookie',
  'secret',
  'prompt',
  'pageText',
  'page_content',
  'response',
  'body',
]);

const REDACTED = '[REDACTED]';

function sanitize(value: unknown): unknown {
  if (value === null) return null;
  if (value === undefined) return undefined;

  if (Array.isArray(value)) {
    return value.map((item) => {
      const s = sanitize(item);
      return s === undefined ? null : s;
    });
  }

  if (typeof value === 'object') {
    const src = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src)) {
      if (SENSITIVE_KEY_NAMES.has(key)) {
        out[key] = REDACTED;
        continue;
      }
      const s = sanitize(src[key]);
      if (s === undefined) continue;
      out[key] = s;
    }
    return out;
  }

  return value;
}

function canonicalStringify(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : 'null';
  }

  if (Array.isArray(value)) {
    const parts = value.map((v) =>
      v === undefined ? 'null' : canonicalStringify(v)
    );
    return '[' + parts.join(',') + ']';
  }

  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const v = obj[key];
      if (v === undefined) continue;
      parts.push(JSON.stringify(key) + ':' + canonicalStringify(v));
    }
    return '{' + parts.join(',') + '}';
  }

  return 'null';
}

export function serializeRunArtifact(artifact: RunArtifact): string {
  const sanitized = sanitize(artifact);
  return canonicalStringify(sanitized);
}
