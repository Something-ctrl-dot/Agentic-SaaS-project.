/**
 * Phase 3.18: minimal structured JSON logger.
 *
 * No external logging dependency. Emits one JSON object per line.
 *
 * Redaction: a fixed denylist of sensitive keys is removed before
 * serialization. Only top-level keys are redacted; we do not recursively
 * walk arbitrary objects. Callers are expected to keep metadata flat
 * and bounded.
 */

export type LogLevel = 'info' | 'warn' | 'error';
export type ServiceName = 'web' | 'worker';

export interface LogContext {
  service: ServiceName;
  component: string;
  request_id?: string;
  organization_id?: string;
  user_id?: string;
  task_id?: string;
  workflow_id?: string;
  activity_id?: string;
  provider?: string;
  operation?: string;
  status?: string;
  duration_ms?: number;
  [key: string]: unknown;
}

export interface LogEvent {
  event: string;
  [key: string]: unknown;
}

const REDACTED_KEYS = new Set<string>([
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

const MAX_STRING_VALUE_LEN = 512;

function redact(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(input)) {
    if (REDACTED_KEYS.has(key)) continue;
    const v = input[key];
    if (typeof v === 'string') {
      out[key] = v.length > MAX_STRING_VALUE_LEN ? v.slice(0, MAX_STRING_VALUE_LEN) + '…' : v;
    } else if (v === undefined || v === null) {
      // keep nulls out; undefined keys are dropped anyway
      if (v === null) out[key] = null;
    } else if (typeof v === 'number' || typeof v === 'boolean') {
      out[key] = v;
    } else if (Array.isArray(v)) {
      // do not deep-copy arbitrary arrays
      out[key] = '[array]';
    } else if (typeof v === 'object') {
      out[key] = '[object]';
    } else {
      out[key] = String(v);
    }
  }
  return out;
}

export interface Logger {
  info(event: string, meta?: Record<string, unknown>): void;
  warn(event: string, meta?: Record<string, unknown>): void;
  error(event: string, meta?: Record<string, unknown>): void;
}

export function createLogger(context: LogContext): Logger {
  function emit(level: LogLevel, event: string, meta?: Record<string, unknown>): void {
    // Order matters: context first, then explicit trusted fields override,
    // then caller-supplied meta. redact() strips sensitive keys and any
    // non-primitive values.
    const merged: Record<string, unknown> = {
      ...context,
      ts: new Date().toISOString(),
      level,
      service: context.service,
      component: context.component,
      event,
      ...(meta ? meta : {}),
    };
    // context may have had undefined values; strip them before stringify
    for (const k of Object.keys(merged)) {
      if (merged[k] === undefined) delete merged[k];
    }
    // Re-redact the whole thing because context fields came from the caller too
    const safe = redact(merged);
    safe.ts = merged.ts;
    safe.level = level;
    safe.service = context.service;
    if (meta?.component === undefined) safe.component = context.component;
    safe.event = event;
    const line = JSON.stringify(safe);
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  }
  return {
    info: (event, meta) => emit('info', event, meta),
    warn: (event, meta) => emit('warn', event, meta),
    error: (event, meta) => emit('error', event, meta),
  };
}
