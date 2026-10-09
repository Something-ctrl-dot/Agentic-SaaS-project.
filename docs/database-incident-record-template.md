# Database incident record template (V2-H.4.5)

Fill this template during any incident requiring rollback, restore, or
recovery. It is a documentation aid only; it does not define a database
schema or logging code.

**Do not include: passwords, connection strings, JWTs, API keys,
encryption keys, or unnecessary customer PII.**

---

- **Incident ID:** `<yyyymmdd-slug>`
- **Start time (UTC):** `YYYY-MM-DDThh:mm:ssZ`
- **Detected by:** `<role or on-call identifier>`
- **Severity:** `S1 | S2 | S3 | S4` (see rollback runbook §2)

## Detected symptoms

- `<one-line symptom>`
- `<affected endpoint or surface>`
- `<user-visible impact>`

## Affected service / environment

- Web / worker / dispatcher / database / auth / other: `<which>`
- Environment: `dev | staging | production` (circle one)
- Known application commit / release: `<sha or tag>`
- Target database identifier (redacted): `<host:port/db, credentials omitted>`

## Chosen backup

- Backup ID: `bkp-...`
- Manifest digest (first 16 hex of manifest sha256): `<...>`
- Backup timestamp (UTC): `...`
- Verification command run: `npm run backup:verify -- --id <id> --deep`
- Verification result: `ok | fail`

## Last known-good point (if known)

- Timestamp: `...`
- Source of truth for this fact: `<how determined>`

## Containment actions

| Time (UTC) | Action | By | Result |
|-----------|--------|----|--------|
| ... | stopped web traffic | ... | ... |
| ... | stopped dispatcher | ... | ... |

## Approved recovery decisions

| Time (UTC) | Decision | Approved by | Rationale |
|-----------|----------|-------------|-----------|
| ... | restore from backup X | Incident Lead | ... |

## Validation results

- Migration dry-run (`npm run migrate -- --dry-run`): `drift=[] pending=[]`
- Schema check: `<ok|fail — detail>`
- RLS check: `<ok|fail>`
- FK integrity (`fk.enforced`): `<fks=N invalid=0>`
- Fixture / smoke test: `<ok|fail>`
- Restore JSON report overall: `<status>`

## Estimated data-loss window

- From: `...`
- To: `...`
- Estimated affected operations: `<...>`
- RPO target asserted by this incident: `<explicit or "not asserted">`

## Unresolved risks

- `<risk 1>`
- `<risk 2>`

## Recovery owner

- `<role or identifier>`

## Approval records

- `<approver>` at `<time>` approved `<action>`

## Closure decision

- Closed by: `<role>` at `<time>`
- Notes: `<...>`
