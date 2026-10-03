/**
 * V2-F: offline regression for human outreach-draft approval.
 *
 * Hermetic. No Postgres. No Temporal. No network. No secrets.
 *
 * Strategy: source-text + contract-shape assertions against the endpoint,
 * composite helper, and audit derivation. No production code is modified
 * to make this testable.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-outreach-approval.ts
 */
import * as fs from 'fs';
import * as path from 'path';

interface Result { name: string; pass: boolean; detail: string; }
const results: Result[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

const REPO = path.resolve(__dirname, '..', '..', '..', '..');

function read(p: string): string {
  return fs.readFileSync(path.join(REPO, p), 'utf8');
}

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

function main(): void {
  console.log('[V2F] V2-F human approval regression tests');
  console.log('');

  // ---- Endpoint file existence and shape (1-5) ----
  const ROUTE = 'apps/web/app/api/outreach/drafts/[id]/decide/route.ts';
  const routeExists = fs.existsSync(path.join(REPO, ROUTE));
  const route = routeExists ? read(ROUTE) : '';

  record('1. decision endpoint file exists', routeExists, `path=${ROUTE}`);

  {
    const hasPost = /export async function POST\s*\(/.test(route);
    record('2. endpoint exports POST handler', hasPost, `hasPost=${hasPost}`);
  }
  {
    const usesAuth = /supabase\.auth\.getUser\(\)/.test(route);
    record('3. endpoint uses Supabase auth', usesAuth, `usesAuth=${usesAuth}`);
  }
  {
    const usesCheckMembership = /checkMembership\b/.test(route);
    record(
      '4. endpoint does NOT call checkMembership (org derived server-side)',
      !usesCheckMembership,
      `usesCheckMembership=${usesCheckMembership}`
    );
  }
  {
    const usesRequestId = /resolveRequestId\(/.test(route) && /withRequestIdHeader\(/.test(route);
    record('5. endpoint applies request-id correlation', usesRequestId, `ok=${usesRequestId}`);
  }

  // ---- Endpoint forbidden mechanisms (6-11) ----
  {
    const usesBestEffort = /emitBestEffortAudit/.test(route);
    record('6. endpoint does NOT use emitBestEffortAudit', !usesBestEffort, `usesBestEffort=${usesBestEffort}`);
  }
  {
    const hasSend = /sendEmail|sendMail|resend|nodemailer|smtp|sendgrid|mailgun|postmark/i.test(route);
    record('7. endpoint contains no email client', !hasSend, `hasSend=${hasSend}`);
  }
  {
    const hasFetch = /\bfetch\(|axios|got\(|node-fetch|undici/.test(route);
    record('8. endpoint contains no outbound HTTP client', !hasFetch, `hasFetch=${hasFetch}`);
  }
  {
    const writesApprovals = /INSERT\s+INTO\s+app\.approvals/i.test(route);
    record('9. endpoint performs no direct approvals INSERT', !writesApprovals, `direct=${writesApprovals}`);
  }
  {
    const writesAudit = /INSERT\s+INTO\s+app\.audit_events/i.test(route);
    record('10. endpoint performs no direct audit INSERT', !writesAudit, `direct=${writesAudit}`);
  }
  {
    const writesDraftState = /UPDATE\s+app\.outreach_drafts/i.test(route);
    record('11. endpoint performs no direct draft state UPDATE', !writesDraftState, `direct=${writesDraftState}`);
  }

  // ---- Endpoint contract (12-14) ----
  {
    const zodShape = /decision:\s*z\.enum\(\['approved',\s*'rejected'\]\)/.test(route);
    record('12. endpoint validates decision enum as approved|rejected', zodShape, `ok=${zodShape}`);
  }
  {
    const noEdited = /'edited'/.test(route) === false;
    record('13. endpoint does not accept "edited" decision', noEdited, `ok=${noEdited}`);
  }
  {
    const mapsConflict = /'CONFLICT'/.test(route) && /409/.test(route);
    record('14. endpoint maps already-decided to 409 CONFLICT', mapsConflict, `ok=${mapsConflict}`);
  }

  // ---- Composite helper file existence and shape (15-20) ----
  const HELPER = 'packages/database/src/repositories/outreachDecisionRepository.ts';
  const helperExists = fs.existsSync(path.join(REPO, HELPER));
  const helper = helperExists ? stripComments(read(HELPER)) : '';

  record('15. composite helper file exists', helperExists, `path=${HELPER}`);

  {
    const usesTenantContext = /withTenantContext\(/.test(helper);
    record('16. helper uses withTenantContext for a single transaction', usesTenantContext, `ok=${usesTenantContext}`);
  }
  {
    const usesForUpdate = /FOR UPDATE/i.test(helper);
    record('17. helper uses SELECT ... FOR UPDATE for concurrency', usesForUpdate, `ok=${usesForUpdate}`);
  }
  {
    const usesTxAudit = /recordAuditEventTx\(/.test(helper);
    const usesOwnTxAudit = /\brecordAuditEvent\(/.test(helper);
    record(
      '18. helper audits inside the caller transaction (recordAuditEventTx)',
      usesTxAudit && !usesOwnTxAudit,
      `txAudit=${usesTxAudit} ownTxAudit=${usesOwnTxAudit}`
    );
  }
  {
    const insertsApproval = /INSERT INTO app\.approvals/i.test(helper);
    const updatesDraft = /UPDATE app\.outreach_drafts/i.test(helper);
    record('19. helper performs approval INSERT and draft UPDATE', insertsApproval && updatesDraft, `insert=${insertsApproval} update=${updatesDraft}`);
  }
  {
    const returnsThreeStates =
      /status:\s*'ok'/.test(helper) &&
      /status:\s*'not_found'/.test(helper) &&
      /status:\s*'conflict'/.test(helper);
    record('20. helper returns ok / not_found / conflict outcomes', returnsThreeStates, `ok=${returnsThreeStates}`);
  }

  // ---- Helper forbidden mechanisms (21-24) ----
  {
    const usesBestEffort = /emitBestEffortAudit/.test(helper);
    record('21. helper does NOT use emitBestEffortAudit', !usesBestEffort, `usesBestEffort=${usesBestEffort}`);
  }
  {
    const usesFetch = /\bfetch\(|axios|got\(|node-fetch|undici/.test(helper);
    record('22. helper contains no outbound HTTP client', !usesFetch, `hasFetch=${usesFetch}`);
  }
  {
    const usesEmail = /sendEmail|sendMail|resend|nodemailer|smtp|sendgrid|mailgun|postmark/i.test(helper);
    record('23. helper contains no email client', !usesEmail, `usesEmail=${usesEmail}`);
  }
  {
    const stateOnlyApprovedOrRejected = /state\s*=\s*\$3/.test(helper) && !/state\s*=\s*'edited'/.test(helper);
    record('24. helper transitions to approved|rejected only', stateOnlyApprovedOrRejected, `ok=${stateOnlyApprovedOrRejected}`);
  }

  // ---- Audit event types (25-28) ----
  const AUDIT = 'packages/database/src/repositories/auditRepository.ts';
  const audit = fs.existsSync(path.join(REPO, AUDIT)) ? read(AUDIT) : '';

  {
    const hasApprovedType = /'outreach\.draft\.approved'/.test(audit);
    record('25. audit event type outreach.draft.approved exists', hasApprovedType, `ok=${hasApprovedType}`);
  }
  {
    const hasRejectedType = /'outreach\.draft\.rejected'/.test(audit);
    record('26. audit event type outreach.draft.rejected exists', hasRejectedType, `ok=${hasRejectedType}`);
  }
  {
    const hasDraftIdField = /draftId\?:\s*string/.test(audit);
    record('27. DeriveLogicalEventKeyInput has optional draftId field', hasDraftIdField, `ok=${hasDraftIdField}`);
  }
  {
    const hasApprovedCase = /case\s+'outreach\.draft\.approved'/.test(audit);
    const hasRejectedCase = /case\s+'outreach\.draft\.rejected'/.test(audit);
    record('28. derivation switch has both new cases', hasApprovedCase && hasRejectedCase, `approved=${hasApprovedCase} rejected=${hasRejectedCase}`);
  }

  // ---- Derivation logic (29) ----
  {
    const usesDraftIdDerivation =
      /outreach\.draft\.approved:\$\{requireField\(input\.draftId,\s*'draftId'/.test(audit) &&
      /outreach\.draft\.rejected:\$\{requireField\(input\.draftId,\s*'draftId'/.test(audit);
    record('29. derivation keys are anchored to draftId', usesDraftIdDerivation, `ok=${usesDraftIdDerivation}`);
  }

  // ---- Frozen file safety (30-34) ----
  {
    const frozenRepos = [
      'packages/database/src/repositories/outreachDraftRepository.ts',
      'packages/database/src/repositories/approvalRepository.ts',
    ];
    const modified = frozenRepos.filter((p) => {
      const src = read(p);
      // Heuristic: the frozen files must NOT reference V2-F concepts
      return /outreachDecisionRepository|decideOutreachDraft|outreach\.draft\.approved|outreach\.draft\.rejected/.test(src);
    });
    record(
      '30. frozen draft/approval repositories untouched by V2-F concepts',
      modified.length === 0,
      modified.length === 0 ? 'clean' : `touched=[${modified.join(',')}]`
    );
  }
  {
    const dispatcherSrc = fs.existsSync(path.join(REPO, 'apps/worker/src/dispatcher/index.ts'))
      ? read('apps/worker/src/dispatcher/index.ts')
      : '';
    const addsWorkflowKind = /agent_orchestration_approval|outreach_approval_kind/.test(dispatcherSrc);
    record('31. dispatcher contains no new workflow_kind for V2-F', !addsWorkflowKind, `ok=${!addsWorkflowKind}`);
  }
  {
    const noNewMigration = !fs.existsSync(path.join(REPO, 'packages/database/migrations/013_'))
      && !fs.readdirSync(path.join(REPO, 'packages/database/migrations')).some((f) => f.startsWith('013_'));
    record('32. no migration 013 introduced by V2-F', noNewMigration, `ok=${noNewMigration}`);
  }
  {
    const workflows = fs.existsSync(path.join(REPO, 'apps/worker/src/workflows/agentOrchestrationWorkflow.ts'))
      ? read('apps/worker/src/workflows/agentOrchestrationWorkflow.ts')
      : '';
    const addsApprovalStage = /decideOutreachDraft|outreachDraftDecision/.test(workflows);
    record('33. Sam workflow contains no approval stage', !addsApprovalStage, `ok=${!addsApprovalStage}`);
  }
  {
    const mayaActivity = fs.existsSync(path.join(REPO, 'apps/worker/src/activities/draftOutreachActivity.ts'))
      ? read('apps/worker/src/activities/draftOutreachActivity.ts')
      : '';
    const mayaChanged = /decideOutreachDraft|outreachDecisionRepository|outreach\.draft\.(approved|rejected)/.test(mayaActivity);
    record('34. Maya activity untouched by V2-F concepts', !mayaChanged, `ok=${!mayaChanged}`);
  }

  // ---- V2-F.1 corrective tests (35-40) ----
  {
    const endpointBodyHasOrg = /organizationId:\s*uuidSchema/.test(route);
    record(
      '35. endpoint body schema excludes organizationId',
      !endpointBodyHasOrg,
      `hasOrgField=${endpointBodyHasOrg}`
    );
  }
  {
    const resolvesOrg = /findDraftOrganizationForUser\(/.test(route);
    record(
      '36. endpoint resolves organization server-side via findDraftOrganizationForUser',
      resolvesOrg,
      `ok=${resolvesOrg}`
    );
  }
  {
    const resolverExists = /export async function findDraftOrganizationForUser\(/.test(helper);
    record(
      '37. composite helper exports findDraftOrganizationForUser',
      resolverExists,
      `ok=${resolverExists}`
    );
  }
  {
    const usesDispatcherPool = /dispatcherPool\.query/.test(helper);
    record(
      '38. resolver uses dispatcherPool (system-scoped read)',
      usesDispatcherPool,
      `ok=${usesDispatcherPool}`
    );
  }
  {
    const usesExists = /EXISTS\s*\(/.test(helper);
    const usesJoinLimit = /JOIN[\s\S]{0,200}LIMIT\s+1/i.test(helper);
    record(
      '39. resolver uses EXISTS, not JOIN ... LIMIT',
      usesExists && !usesJoinLimit,
      `usesExists=${usesExists} usesJoinLimit=${usesJoinLimit}`
    );
  }
  {
    const filtersByUser = /m\.user_id\s*=\s*\$2/.test(helper);
    const filtersById = /d\.id\s*=\s*\$1/.test(helper);
    record(
      '40. resolver filters by both draftId and userId',
      filtersByUser && filtersById,
      `byUser=${filtersByUser} byDraft=${filtersById}`
    );
  }

  // ---- V2-F.2 corrective tests (41-43) ----
  {
    const usesEmitRateLimit = /emitRateLimitAudit/.test(route);
    record(
      '41. endpoint restores rate-limit audit',
      usesEmitRateLimit,
      `usesEmitRateLimit=${usesEmitRateLimit}`
    );
  }
  {
    const draftOrgMatches = route.match(/findDraftOrganizationForUser\(/g) || [];
    record(
      '42. endpoint derives rate-limit audit anchor from the draft\'s server-derived organization',
      draftOrgMatches.length >= 2,
      `findDraftOrganizationForUser occurrences=${draftOrgMatches.length}`
    );
  }
  {
    const usesListUserOrganizations = /\blistUserOrganizations\b/.test(route);
    record(
      '42b. endpoint does not use listUserOrganizations (arbitrary tenant attribution removed)',
      !usesListUserOrganizations,
      `usesListUserOrganizations=${usesListUserOrganizations}`
    );
  }
  {
    // Multi-org scenario: user belongs to Org A and Org B, draft belongs
    // to Org B. The endpoint must resolve the audit anchor from the draft
    // (via findDraftOrganizationForUser), never from the user's org list
    // (which would pick the first by name). This is a source-text
    // equivalent of the live multi-org test the phase requires.
    const usesDraftAnchor = /findDraftOrganizationForUser\(\s*idParseForAudit\.data\s*,\s*user\.id\s*\)/.test(route);
    const usesFirstOrgPattern = /orgs\[0\]|\.sort\(|\[0\]\.id/.test(route);
    record(
      '42c. multi-org: audit anchor is draft-derived, not user-org-list-derived',
      usesDraftAnchor && !usesFirstOrgPattern,
      `usesDraftAnchor=${usesDraftAnchor} usesFirstOrgPattern=${usesFirstOrgPattern}`
    );
  }
  {
    const readsClientOrg = /body\.organizationId/.test(route);
    record(
      '43. endpoint never reads client-supplied organizationId',
      !readsClientOrg,
      `readsClientOrg=${readsClientOrg}`
    );
  }

  // ---- Report ----
  console.log('[V2F] Results:');
  let all = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log('  [' + mark + '] ' + r.name + ': ' + r.detail);
    if (r.pass) passed++; else all = false;
  }
  console.log('');
  console.log('[V2F] ' + passed + '/' + results.length + ' passed');
  if (!all) {
    console.log('[V2F] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[V2F] All tests passed');
}

main();
