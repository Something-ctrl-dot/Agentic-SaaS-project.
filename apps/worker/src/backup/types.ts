/**
 * V2-H.4.3 — Backup foundation types.
 * No implementation logic in this file; types only.
 */

export type RetentionClass = 'daily' | 'weekly';

export interface BackupManifest {
  manifest_version: 1;
  backup_id: string;
  created_at: string;
  git_commit: string;
  migration_range: { from: string; to: string } | null;
  db_engine: 'postgresql';
  db_version: string | null;
  pgvector_required: boolean;
  backup_format: 'pg_dump-custom';
  scope: {
    schemas: string[];
    include_roles: boolean;
    include_auth: boolean;
  };
  retention_class: RetentionClass;
  artifacts: {
    dump_plain: { sha256: string; bytes: number };
    dump_encrypted: {
      filename: string;
      sha256: string;
      bytes: number;
      algorithm: 'aes-256-gcm';
      iv_base64: string;
      tag_base64: string;
    };
    roles_sql:
      | { filename: string; sha256: string; bytes: number }
      | null;
  };
}

export interface BackupConfig {
  primaryDir: string;
  secondaryDir: string | null;
  encryptionKey: Buffer;
  schemas: string[];
  includeRoles: boolean;
  retentionClass: RetentionClass;
  migrationsDir: string;
  dbConnection: string;
  pgDumpMode: 'native' | 'container';
  pgDumpContainer: string | null;
  pgDumpContainerConn: string | null;
  /** V2-H.4.7B.0 — soft timeout for the pg_dump subprocess. */
  pgDumpTimeoutMs: number;
  /** V2-H.4.7B.2 — soft timeout for the pg_dumpall roles subprocess. */
  pgDumpallTimeoutMs: number;
  /** V2-H.4.7B.3 — overall end-to-end backup attempt deadline (monotonic). */
  attemptTimeoutMs: number;
}

export interface BackupResult {
  backupId: string;
  manifestPath: string;
  manifest: BackupManifest;
}

export interface VerifyResult {
  ok: boolean;
  reason: string | null;
  manifest: BackupManifest | null;
}

export interface RetentionPlan {
  keep: string[];
  delete: string[];
  skipped_malformed: string[];
}

export interface HealthLastBackup {
  backup_id: string;
  created_at: string;
  retention_class: RetentionClass;
  bytes_encrypted: number;
  sha256_encrypted: string;
  primary_present: boolean;
  secondary_present: boolean;
  secondary_matches: boolean;
  checksum_valid: boolean;
  age_seconds: number;
}

export interface HealthReport {
  status: 'healthy' | 'degraded' | 'unhealthy' | 'no-backups';
  last_backup: HealthLastBackup | null;
  issues: string[];
}
