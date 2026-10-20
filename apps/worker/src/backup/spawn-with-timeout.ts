/**
 * V2-H.4.7B.0 — bounded subprocess helper.
 *
 * Spawns a subprocess and enforces three deadlines:
 *   - soft  : at `timeoutMs`, send SIGTERM
 *   - kill  : at `timeoutMs + graceMs`, send SIGKILL
 *   - hard  : at `timeoutMs + graceMs + killConfirmMs`, give up
 *
 * The helper always resolves with a structured result. It never rejects
 * on timeout — the caller decides what to do with `timedOut` /
 * `terminationUnconfirmed`. It rejects only on immediate spawn failure.
 *
 * Never resolves with `code === 0` when `timedOut === true`, even if the
 * child happened to exit 0 while SIGTERM was in flight.
 *
 * Backpressure: if `stdoutTo` is provided, the child's stdout is piped to
 * that stream (preserves existing behavior). If not, stdout is discarded.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import type { Writable } from 'node:stream';

export interface SpawnWithTimeoutOptions {
  cmd: string;
  args: readonly string[];
  /** Soft timeout in milliseconds (must be a positive integer). */
  timeoutMs: number;
  /** Grace period after SIGTERM before SIGKILL. */
  graceMs: number;
  /** Additional wait after SIGKILL before declaring termination unconfirmed. */
  killConfirmMs: number;
  /** If provided, child.stdout is piped here. */
  stdoutTo?: Writable;
  /** Called for each stderr chunk. */
  onStderr?: (chunk: Buffer) => void;
  /** Called when the soft or hard deadline fires. */
  onTimeout?: (kind: 'soft' | 'hard') => void;
  /** If provided, the file at this path is streamed into the child's stdin. */
  stdinFromFile?: string;
  /**
   * V2-H.4.7B.0.2 — test-only: replace the default `spawn`. Never set
   * in production; leaving it undefined preserves the original behavior
   * exactly.
   */
  testOnlySpawnOverride?: (
    cmd: string,
    args: readonly string[],
    options: unknown
  ) => unknown;
}

export interface SpawnWithTimeoutResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  terminationUnconfirmed: boolean;
}

export function spawnWithTimeout(
  opts: SpawnWithTimeoutOptions
): Promise<SpawnWithTimeoutResult> {
  if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs <= 0) {
    return Promise.reject(
      new Error('spawnWithTimeout: timeoutMs must be a positive integer')
    );
  }
  if (!Number.isInteger(opts.graceMs) || opts.graceMs < 0) {
    return Promise.reject(
      new Error('spawnWithTimeout: graceMs must be a non-negative integer')
    );
  }
  if (!Number.isInteger(opts.killConfirmMs) || opts.killConfirmMs < 0) {
    return Promise.reject(
      new Error('spawnWithTimeout: killConfirmMs must be a non-negative integer')
    );
  }

  return new Promise<SpawnWithTimeoutResult>((resolve, reject) => {
    let child;
    try {
      const spawnFn = (opts.testOnlySpawnOverride ?? spawn) as unknown as typeof spawn;
      const stdioMode: Array<'ignore' | 'pipe'> = [
        opts.stdinFromFile ? 'pipe' : 'ignore',
        'pipe',
        'pipe',
      ];
      child = spawnFn(opts.cmd, opts.args as string[], {
        stdio: stdioMode,
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    let settled = false;
    let timedOut = false;
    let terminationUnconfirmed = false;
    let softTimer: NodeJS.Timeout | null = null;
    let killTimer: NodeJS.Timeout | null = null;
    let hardTimer: NodeJS.Timeout | null = null;

    const clearTimers = (): void => {
      if (softTimer !== null) { clearTimeout(softTimer); softTimer = null; }
      if (killTimer !== null) { clearTimeout(killTimer); killTimer = null; }
      if (hardTimer !== null) { clearTimeout(hardTimer); hardTimer = null; }
    };

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (stdinStream) {
        try { stdinStream.destroy(); } catch { /* best-effort */ }
      }
      fn();
    };

    let stdinStream: fs.ReadStream | null = null;
    if (opts.stdinFromFile && child.stdin) {
      stdinStream = fs.createReadStream(opts.stdinFromFile);
      stdinStream.on('error', (err: Error) => settle(() => reject(err)));
      stdinStream.pipe(child.stdin);
    }
    if (opts.stdoutTo && child.stdout) {
      child.stdout.pipe(opts.stdoutTo);
    }
    if (opts.onStderr && child.stderr) {
      child.stderr.on('data', (chunk: Buffer) => opts.onStderr!(chunk));
    }

    softTimer = setTimeout(() => {
      timedOut = true;
      opts.onTimeout?.('soft');
      try { child.kill('SIGTERM'); } catch { /* already exited */ }

      killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }

        hardTimer = setTimeout(() => {
          terminationUnconfirmed = true;
          opts.onTimeout?.('hard');
          settle(() => {
            resolve({
              code: null,
              signal: null,
              timedOut: true,
              terminationUnconfirmed: true,
            });
          });
        }, opts.killConfirmMs);
      }, opts.graceMs);
    }, opts.timeoutMs);

    child.on('error', (err: Error) => {
      settle(() => reject(err));
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      settle(() => {
        resolve({
          code,
          signal,
          timedOut,
          terminationUnconfirmed,
        });
      });
    });
  });
}
