/**
 * V2-H.4.4 — restore foundation types.
 * No implementation logic in this file; types only.
 */

export type RestoreStatus = 'ok' | 'failed';

export interface RestoreConfig {
  targetEnv: 'disposable';
  targetUrl: string;
  artifactDir: string;
  artifactId: string | null;
  encryptionKey: Buffer;
  pgRestoreMode: 'native' | 'container';
  pgRestorePath: string;
  pgRestoreContainer: string | null;
  pgRestoreContainerConn: string | null;
  /** V2-H.4.4.1 — soft timeout for the pg_restore subprocess. */
  pgRestoreTimeoutMs: number;
  allowNonempty: boolean;
  /** Extra protected host substrings loaded from env. */
  extraProtectedHosts: string[];
  /** Repo root, used only to refuse destinations inside the repo. */
  repoRoot: string;
}

export interface RestorePreflightResult {
  ok: boolean;
  reason: string | null;
  manifestPath: string | null;
  encryptedPath: string | null;
  manifest: import('./types').BackupManifest | null;
}

export interface StepResult {
  name: string;
  ok: boolean;
  detail: string;
  duration_ms: number;
}

export interface RestoreReport {
  restore_status: RestoreStatus;
  backup_id: string | null;
  target_env: 'disposable';
  target_host: string;
  target_db: string;
  started_at: string;
  finished_at: string;
  steps: StepResult[];
  reason: string | null;
}

export interface TargetProbe {
  /** true if target already contains any of the application tables. */
  nonempty: boolean;
  reason: string;
}
