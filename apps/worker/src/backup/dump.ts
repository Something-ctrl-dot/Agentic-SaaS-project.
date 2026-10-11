/**
 * V2-H.4.3 — run pg_dump in either native mode or container-exec mode.
 * V2-H.4.7B.0 — add a bounded soft/hard timeout around the pg_dump
 *               subprocess so a hang cannot block the backup pipeline.
 *
 * Streams stdout to the output file; captures a bounded stderr tail on
 * failure. On timeout: SIGTERM → SIGKILL → hard-stop. Never reports
 * success when the attempt was timed out.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { log } from './log';
import { spawnWithTimeout } from './spawn-with-timeout';

export interface DumpOptions {
  mode: 'native' | 'container';
  pgDumpPath: string;
  pgDumpContainer: string | null;
  pgDumpContainerConn: string | null;
  dbConnection: string;
  schemas: string[];
  outFile: string;
  /** Soft timeout for the pg_dump subprocess. SIGTERM is sent at this point. */
  timeoutMs: number;
}

const STDERR_TAIL_BYTES = 4096;
/** Grace period after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 5000;
/** Additional wait after SIGKILL before declaring termination unconfirmed. */
const KILL_CONFIRM_MS = 2000;

export async function runPgDump(opts: DumpOptions): Promise<void> {
  const args: string[] = [
    '--format=custom',
    '--no-owner',
    '--no-comments',
  ];
  for (const s of opts.schemas) {
    args.push('--schema=' + s);
  }

  const mode = opts.mode;
  const pgDumpPath = opts.pgDumpPath;
  const container = opts.pgDumpContainer;
  const containerConn = opts.pgDumpContainerConn;
  const dbConn = opts.dbConnection;
  const outFile = opts.outFile;

  let cmd: string;
  let cmdArgs: string[];

  if (mode === 'native') {
    cmd = pgDumpPath;
    cmdArgs = [...args, '--dbname=' + dbConn];
  } else {
    if (!container || !containerConn) {
      throw new Error(
        'container mode requires PG_DUMP_CONTAINER and PG_DUMP_CONTAINER_CONN'
      );
    }
    cmd = 'docker';
    cmdArgs = [
      'exec',
      container,
      pgDumpPath,
      ...args,
      '--dbname=' + containerConn,
    ];
  }

  // Never log cmdArgs: they contain the connection string.
  log('info', 'pg_dump.start', {
    mode,
    schemas: opts.schemas,
    outFile: path.basename(outFile),
    timeoutMs: opts.timeoutMs,
  });

  const out = fs.createWriteStream(outFile, { flags: 'wx' });
  let stderrTail = '';

  let result;
  try {
    result = await spawnWithTimeout({
      cmd,
      args: cmdArgs,
      timeoutMs: opts.timeoutMs,
      graceMs: KILL_GRACE_MS,
      killConfirmMs: KILL_CONFIRM_MS,
      stdoutTo: out,
      onStderr: (chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES);
      },
      onTimeout: (kind) => {
        log('warn', 'pg_dump.timeout.' + kind, {
          timeoutMs: opts.timeoutMs,
          graceMs: kind === 'soft' ? KILL_GRACE_MS : undefined,
        });
      },
    });
  } catch (err) {
    // Ensure the output stream is closed so the caller's finally block
    // can unlink the temp file.
    if (!out.writableEnded) {
      await new Promise<void>((resolve) => out.end(() => resolve()));
    }
    throw err;
  }

  // Flush the output stream before we inspect the file.
  // pipe() auto-ends the destination when the source ends, so out may
  // already be ended — guard against ERR_STREAM_ALREADY_FINISHED.
  if (!out.writableEnded) {
    await new Promise<void>((resolve, reject) => {
      out.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  }

  if (result.terminationUnconfirmed) {
    throw new Error(
      'pg_dump termination could not be confirmed after timeout (killConfirmMs exceeded)'
    );
  }

  if (result.timedOut) {
    throw new Error(
      'pg_dump timed out after ' +
        opts.timeoutMs +
        'ms' +
        (result.signal ? ' (signal=' + result.signal + ')' : '')
    );
  }

  if (result.code === 0) {
    const st = fs.statSync(outFile);
    if (st.size === 0) {
      throw new Error('pg_dump produced an empty file');
    }
    log('info', 'pg_dump.done', { bytes: st.size });
    return;
  }

  throw new Error(
    'pg_dump exited ' +
      (result.signal ? 'signal=' + result.signal : 'code=' + result.code) +
      (stderrTail ? ' :: ' + stderrTail : '')
  );
}

export interface RolesDumpOptions {
  mode: 'native' | 'container';
  pgDumpPath: string;
  pgDumpContainer: string | null;
  pgDumpContainerConn: string | null;
  dbConnection: string;
  outFile: string;
  /** V2-H.4.7B.2 — soft timeout for the pg_dumpall subprocess. */
  timeoutMs: number;
}

export async function runRolesDump(opts: RolesDumpOptions): Promise<void> {
  const mode = opts.mode;
  const container = opts.pgDumpContainer;
  const outFile = opts.outFile;
  const timeoutMs = opts.timeoutMs;

  if (mode !== 'container') {
    throw new Error(
      'BACKUP_INCLUDE_ROLES=1 in native mode requires libpq env; ' +
        'set PG_DUMP_CONTAINER for role capture in this phase'
    );
  }
  if (!container) {
    throw new Error('container mode requires PG_DUMP_CONTAINER');
  }

  const out = fs.createWriteStream(outFile, { flags: 'wx' });
  let stderrTail = '';

  let result;
  try {
    result = await spawnWithTimeout({
      cmd: 'docker',
      args: ['exec', container, 'pg_dumpall', '--roles-only'],
      timeoutMs,
      graceMs: KILL_GRACE_MS,
      killConfirmMs: KILL_CONFIRM_MS,
      stdoutTo: out,
      onStderr: (chunk) => {
        stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES);
      },
      onTimeout: (kind) => {
        log('warn', 'pg_dumpall.timeout.' + kind, { timeoutMs });
      },
    });
  } catch (err) {
    if (!out.writableEnded) {
      await new Promise<void>((resolve) => out.end(() => resolve()));
    }
    throw err;
  }

  if (!out.writableEnded) {
    await new Promise<void>((resolve, reject) => {
      out.end((err?: Error | null) => (err ? reject(err) : resolve()));
    });
  }

  if (result.terminationUnconfirmed) {
    throw new Error(
      'pg_dumpall termination could not be confirmed after timeout (killConfirmMs exceeded)'
    );
  }

  if (result.timedOut) {
    throw new Error(
      'pg_dumpall timed out after ' +
        timeoutMs +
        'ms' +
        (result.signal ? ' (signal=' + result.signal + ')' : '')
    );
  }

  if (result.code === 0) {
    return;
  }

  throw new Error(
    'pg_dumpall exited ' +
      (result.signal ? 'signal=' + result.signal : 'code=' + result.code) +
      (stderrTail ? ' :: ' + stderrTail : '')
  );
}
