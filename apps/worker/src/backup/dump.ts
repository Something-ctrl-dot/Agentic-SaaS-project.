/**
 * V2-H.4.3 — run pg_dump in either native mode or container-exec mode.
 * Streams stdout to a temp file; returns exit code and stderr tail on failure.
 *
 * Note: TypeScript does not narrow property accesses (opts.x) across
 * nested closures, so we capture needed fields into local consts first.
 */

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { log } from './log';

export interface DumpOptions {
  mode: 'native' | 'container';
  pgDumpPath: string;
  pgDumpContainer: string | null;
  pgDumpContainerConn: string | null;
  dbConnection: string;
  schemas: string[];
  outFile: string;
}

const STDERR_TAIL_BYTES = 4096;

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
  });

  await new Promise<void>((resolve, reject) => {
    const out = fs.createWriteStream(outFile, { flags: 'wx' });
    let stderrTail = '';
    const child = spawn(cmd, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'] });

    child.stdout.pipe(out);

    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-STDERR_TAIL_BYTES);
    });

    child.on('error', (err: Error) => {
      out.end();
      reject(new Error('pg_dump spawn failed: ' + err.message));
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      out.end(() => {
        if (code === 0) {
          resolve();
          return;
        }
        reject(
          new Error(
            'pg_dump exited ' +
              (signal ? 'signal=' + signal : 'code=' + code) +
              (stderrTail ? ' :: ' + stderrTail : '')
          )
        );
      });
    });
  });

  const st = fs.statSync(outFile);
  if (st.size === 0) {
    throw new Error('pg_dump produced an empty file');
  }
  log('info', 'pg_dump.done', { bytes: st.size });
}

export interface RolesDumpOptions {
  mode: 'native' | 'container';
  pgDumpPath: string;
  pgDumpContainer: string | null;
  pgDumpContainerConn: string | null;
  dbConnection: string;
  outFile: string;
}

export async function runRolesDump(opts: RolesDumpOptions): Promise<void> {
  const mode = opts.mode;
  const container = opts.pgDumpContainer;
  const outFile = opts.outFile;

  if (mode === 'container') {
    if (!container) {
      throw new Error('container mode requires PG_DUMP_CONTAINER');
    }
    await new Promise<void>((resolve, reject) => {
      const out = fs.createWriteStream(outFile, { flags: 'wx' });
      const child = spawn(
        'docker',
        ['exec', container, 'pg_dumpall', '--roles-only'],
        { stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let err = '';
      child.stdout.pipe(out);
      child.stderr.on('data', (c: Buffer) => {
        err += c.toString('utf8');
      });
      child.on('error', (e: Error) => {
        out.end();
        reject(e);
      });
      child.on('close', (code: number | null) => {
        out.end(() => {
          if (code === 0) resolve();
          else reject(new Error('pg_dumpall failed: ' + err));
        });
      });
    });
    return;
  }
  throw new Error(
    'BACKUP_INCLUDE_ROLES=1 in native mode requires libpq env; ' +
      'set PG_DUMP_CONTAINER for role capture in this phase'
  );
}
