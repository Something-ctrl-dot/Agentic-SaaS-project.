/**
 * V2-H.4.6 — recovery mode parsing and predicate.
 *
 * Pure. No I/O. No module-load side effects.
 *
 * The recovery gate must live OUTSIDE the database that a restore can
 * rewind. The environment variable is that gate.
 */

import type { RecoveryMode } from './types';

export const DEFAULT_RECOVERY_MODE: RecoveryMode = 'normal';
export const SUPPORTED_RECOVERY_MODES: readonly RecoveryMode[] = ['normal', 'paused'];

const MAX_VALUE_DISPLAY = 64;

export function parseRecoveryMode(raw: string | undefined): RecoveryMode {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_RECOVERY_MODE;
  const v = String(raw).trim().toLowerCase();
  if (v === 'normal' || v === 'paused') return v;
  throw new Error(
    'TASK_RECOVERY_MODE must be one of: ' +
      SUPPORTED_RECOVERY_MODES.join(', ') +
      ' (got "' +
      String(raw).slice(0, MAX_VALUE_DISPLAY) +
      '")'
  );
}

export function isRecoveryPaused(env: NodeJS.ProcessEnv = process.env): boolean {
  return parseRecoveryMode(env.TASK_RECOVERY_MODE) === 'paused';
}
