/**
 * V2-C: deterministic Sam orchestration workflow.
 *
 * Sam is a deterministic supervisor. No LLM planner. Sam's only structural
 * freedom is the fixed stage list: discovery -> aria -> leo, per company.
 * Kai, Maya, approvals, and dashboards are out of scope for V2-C and are
 * unreachable from this workflow by construction.
 *
 * Aria is invoked via the same research ACTIVITIES the existing
 * researchCompanyWorkflow uses, not the composed workflow, because the
 * composed workflow performs its own markTaskRunning / markTaskCompleted
 * on the task it is given — calling it as a child would corrupt the parent
 * task's state machine.
 *
 * Per-company failure is contained: a failure for one company is recorded
 * as { status: 'failed', failureReason } and does not abort the others.
 * The parent task completes with an aggregate report.
 *
 * Cancellation propagates: best-effort marking of in-flight agent_tasks
 * happens before the cancellation error is re-thrown.
 */
import { proxyActivities, isCancellation } from '@temporalio/workflow';
import { ApplicationFailure } from '@temporalio/common';

import type * as taskActivities from '../activities/taskActivities';
import type * as webSearch from '../activities/webSearchActivity';
import type * as fetchPage from '../activities/fetchPageActivity';
import type * as extractClaims from '../activities/extractClaimsActivity';
import type * as createAccount from '../activities/createAccountActivity';
import type * as createLead from '../activities/createLeadActivity';
import type * as agentTask from '../activities/agentTaskActivities';
import type * as qualifyLead from '../activities/qualifyLeadActivity';
import type * as retrieveChunks from '../activities/retrieveProductChunksActivity';
import type * as assessFit from '../activities/assessProductFitActivity';
import type * as draftOutreach from '../activities/draftOutreachActivity';

import type { Claim, FetchPageOutput } from '@agentic/ai';

import {
  parseAgentPrompt,
  buildDiscoveryQueries,
  candidateFromSearchResult,
  dedupeAndLimitCandidates,
  buildEvidenceFromClaims,
  buildAriaQueriesForCompany,
  buildProductFitQuery,
  extractDomain,
  type AgentIntent,
  type DiscoveredCandidate,
} from './agentOrchestrationHelpers';

import {
  collectUrlsForFetch,
  isUsableFetchedSource,
  extractSourceChunked,
  MAX_RESULTS_PER_QUERY,
} from './researchCompanyHelpers';

// ---------------- activity proxies ----------------

const { markTaskRunning, markTaskCompleted, markTaskFailed } =
  proxyActivities<typeof taskActivities>({
    startToCloseTimeout: '30 seconds',
    retry: {
      maximumAttempts: 3,
      initialInterval: '1 second',
      maximumInterval: '10 seconds',
      backoffCoefficient: 2,
    },
  });

const { webSearchActivity } = proxyActivities<typeof webSearch>({
  startToCloseTimeout: '30 seconds',
  retry: {
    maximumAttempts: 3,
    initialInterval: '1 second',
    maximumInterval: '10 seconds',
    backoffCoefficient: 2,
  },
});

const { fetchPageActivity } = proxyActivities<typeof fetchPage>({
  startToCloseTimeout: '120 seconds',
  retry: {
    maximumAttempts: 2,
    initialInterval: '2 seconds',
    maximumInterval: '10 seconds',
    backoffCoefficient: 2,
  },
});

const { extractClaimsActivity } = proxyActivities<typeof extractClaims>({
  startToCloseTimeout: '90 seconds',
  retry: {
    maximumAttempts: 3,
    initialInterval: '2 seconds',
    maximumInterval: '15 seconds',
    backoffCoefficient: 2,
  },
});

const { createAccountActivity } = proxyActivities<typeof createAccount>({
  startToCloseTimeout: '30 seconds',
  retry: {
    maximumAttempts: 2,
    initialInterval: '1 second',
    maximumInterval: '5 seconds',
    backoffCoefficient: 2,
  },
});

const { createLeadActivity } = proxyActivities<typeof createLead>({
  startToCloseTimeout: '30 seconds',
  retry: {
    maximumAttempts: 2,
    initialInterval: '1 second',
    maximumInterval: '5 seconds',
    backoffCoefficient: 2,
  },
});

const { createAgentTaskActivity, updateAgentTaskStateActivity } =
  proxyActivities<typeof agentTask>({
    startToCloseTimeout: '30 seconds',
    retry: {
      maximumAttempts: 2,
      initialInterval: '1 second',
      maximumInterval: '5 seconds',
      backoffCoefficient: 2,
    },
  });

const { qualifyLeadActivity } = proxyActivities<typeof qualifyLead>({
  startToCloseTimeout: '90 seconds',
  retry: {
    maximumAttempts: 3,
    initialInterval: '2 seconds',
    maximumInterval: '15 seconds',
    backoffCoefficient: 2,
  },
});

const { retrieveProductChunksActivity } =
  proxyActivities<typeof retrieveChunks>({
    startToCloseTimeout: '60 seconds',
    retry: {
      maximumAttempts: 2,
      initialInterval: '2 seconds',
      maximumInterval: '15 seconds',
      backoffCoefficient: 2,
    },
  });

const { assessProductFitActivity } =
  proxyActivities<typeof assessFit>({
    startToCloseTimeout: '120 seconds',
    retry: {
      maximumAttempts: 2,
      initialInterval: '2 seconds',
      maximumInterval: '15 seconds',
      backoffCoefficient: 2,
    },
  });

const { draftOutreachActivity } =
  proxyActivities<typeof draftOutreach>({
    startToCloseTimeout: '120 seconds',
    retry: {
      maximumAttempts: 2,
      initialInterval: '2 seconds',
      maximumInterval: '15 seconds',
      backoffCoefficient: 2,
    },
  });

// ---------------- contract ----------------

export interface AgentOrchestrationWorkflowInput {
  taskId: string;
  organizationId: string;
  projectId?: string;
  userId: string;
  requestId?: string;
  prompt: string;
}

export interface CompanyOutcome {
  companyName: string;
  status: 'completed' | 'failed';
  accountId: string | null;
  leadId: string | null;
  qualification: {
    status: 'rejected' | 'review' | 'qualified';
    score: number;
    rationale: string;
  } | null;
  productFit: {
    status: 'completed' | 'refused' | 'failed' | 'skipped';
    productFitId: string | null;
    citationCount: number;
    failureReason: string | null;
  } | null;
  failureReason: string | null;
}

export interface AgentOrchestrationWorkflowOutput {
  prompt: string;
  companies: CompanyOutcome[];
  totalCompanies: number;
  completedCompanies: number;
  failedCompanies: number;
}

// ---------------- helpers ----------------

async function runAriaForCompany(args: {
  organizationId: string;
  taskId: string;
  companyName: string;
}): Promise<Claim[]> {
  const queries = buildAriaQueriesForCompany(args.companyName);

  const selectedUrls = await collectUrlsForFetch(queries, async (q, max) => {
    const res = await webSearchActivity({
      query: q,
      maxResults: max,
      organizationId: args.organizationId,
      taskId: args.taskId,
    });
    return res.results.map((r) => r.url);
  });

  const fetched: Array<{ sourceId: string; source: FetchPageOutput }> = [];
  for (const url of selectedUrls) {
    try {
      const f = await fetchPageActivity({
        url,
        organizationId: args.organizationId,
        taskId: args.taskId,
      });
      if (isUsableFetchedSource(f.source)) {
        fetched.push({ sourceId: f.sourceId, source: f.source });
      }
    } catch (err) {
      if (isCancellation(err)) throw err;
      // skip unusable source; continue
    }
  }

  const claims: Claim[] = [];
  for (const f of fetched) {
    const result = await extractSourceChunked(
      f.source,
      f.sourceId,
      async (chunkInput) => extractClaimsActivity(chunkInput),
      isCancellation
    );
    for (const c of result.claims) claims.push(c);
  }

  return claims;
}

async function runCompanyStage(args: {
  candidate: DiscoveredCandidate;
  input: AgentOrchestrationWorkflowInput;
}): Promise<CompanyOutcome> {
  const { candidate, input } = args;

  let accountId: string | null = null;
  let leadId: string | null = null;
  let ariaAgentTaskId: string | null = null;
  let leoAgentTaskId: string | null = null;

  try {
    const account = await createAccountActivity({
      organizationId: input.organizationId,
      name: candidate.companyName,
      domain: extractDomain(candidate.sourceUrl),
      location: null,
      industry: null,
      evidence: {
        sourceUrl: candidate.sourceUrl,
        sourceTitle: candidate.sourceTitle,
      },
    });
    accountId = account.id;

    const lead = await createLeadActivity({
      organizationId: input.organizationId,
      accountId: account.id,
      taskId: input.taskId,
    });
    leadId = lead.id;

    const ariaTask = await createAgentTaskActivity({
      organizationId: input.organizationId,
      taskId: input.taskId,
      agent: 'aria',
      state: 'running',
      payload: { company: candidate.companyName, sourceUrl: candidate.sourceUrl },
    });
    ariaAgentTaskId = ariaTask.id;

    const claims = await runAriaForCompany({
      organizationId: input.organizationId,
      taskId: input.taskId,
      companyName: candidate.companyName,
    });

    await updateAgentTaskStateActivity({
      id: ariaAgentTaskId,
      organizationId: input.organizationId,
      state: 'completed',
      payload: { claimCount: claims.length },
    });

    if (claims.length === 0) {
      return {
        companyName: candidate.companyName,
        status: 'failed',
        accountId,
        leadId,
        qualification: null,
        productFit: null,
        failureReason: 'no claims extracted',
      };
    }

    const leoTask = await createAgentTaskActivity({
      organizationId: input.organizationId,
      taskId: input.taskId,
      agent: 'leo',
      state: 'running',
      payload: { company: candidate.companyName, evidenceCount: claims.length },
    });
    leoAgentTaskId = leoTask.id;

    const evidence = buildEvidenceFromClaims(claims);
    const qual = await qualifyLeadActivity({
      organizationId: input.organizationId,
      leadId: lead.id,
      account: {
        name: candidate.companyName,
        domain: extractDomain(candidate.sourceUrl),
        location: null,
        industry: null,
      },
      evidence,
    });

    await updateAgentTaskStateActivity({
      id: leoAgentTaskId,
      organizationId: input.organizationId,
      state: 'completed',
      payload: { status: qual.status, score: qual.score },
    });

    // V2-D: Kai runs ONLY when Leo routed the lead to 'qualified'.
    let productFitOutcome: CompanyOutcome['productFit'] = null;
    if (qual.status === 'qualified') {
      let kaiTaskId: string | null = null;
      try {
        const kaiTask = await createAgentTaskActivity({
          organizationId: input.organizationId,
          taskId: input.taskId,
          agent: 'kai',
          state: 'running',
          payload: { company: candidate.companyName, leadId: lead.id },
        });
        kaiTaskId = kaiTask.id;

        const query = buildProductFitQuery(candidate.companyName, qual.rationale);
        const chunks = await retrieveProductChunksActivity({
          organizationId: input.organizationId,
          taskId: input.taskId,
          query,
        });

        const productFit = await assessProductFitActivity({
          organizationId: input.organizationId,
          leadId: lead.id,
          account: {
            name: candidate.companyName,
            domain: extractDomain(candidate.sourceUrl),
            location: null,
            industry: null,
          },
          leadRationale: qual.rationale,
          query,
          retrievedChunks: chunks,
        });

        await updateAgentTaskStateActivity({
          id: kaiTaskId,
          organizationId: input.organizationId,
          state: 'completed',
          payload: {
            refused: productFit.refused,
            citationCount: productFit.citations.length,
          },
        });

        productFitOutcome = {
          status: productFit.refused ? 'refused' : 'completed',
          productFitId: productFit.productFitId,
          citationCount: productFit.citations.length,
          failureReason: null,
        };

        // V2-E: Maya drafts outreach only when all four deterministic gate
        // conditions hold. Refusal at the activity is a second-layer defense.
        if (
          productFit.refused === false &&
          productFit.recommendation !== null &&
          productFit.citations.length > 0
        ) {
          let mayaTaskId: string | null = null;
          try {
            const mayaTask = await createAgentTaskActivity({
              organizationId: input.organizationId,
              taskId: input.taskId,
              agent: 'maya',
              state: 'running',
              payload: { company: candidate.companyName, leadId: lead.id },
            });
            mayaTaskId = mayaTask.id;

            const draftResult = await draftOutreachActivity({
              organizationId: input.organizationId,
              taskId: input.taskId,
              leadId: lead.id,
              account: {
                name: candidate.companyName,
                domain: extractDomain(candidate.sourceUrl),
                location: null,
                industry: null,
              },
              leadRationale: qual.rationale,
              productFit: {
                recommendation: productFit.recommendation,
                citations: productFit.citations,
                refused: productFit.refused,
                refusalReason: productFit.refusalReason,
              },
              language: 'en',
            });

            await updateAgentTaskStateActivity({
              id: mayaTaskId,
              organizationId: input.organizationId,
              state: 'completed',
              payload: {
                status: draftResult.status,
                draftCount: draftResult.drafts.length,
              },
            });
          } catch (mayaErr) {
            if (isCancellation(mayaErr)) {
              if (mayaTaskId) {
                try {
                  await updateAgentTaskStateActivity({
                    id: mayaTaskId,
                    organizationId: input.organizationId,
                    state: 'failed',
                    payload: { reason: 'cancelled' },
                  });
                } catch { /* best-effort */ }
              }
              throw mayaErr;
            }
            const mayaMsg = mayaErr instanceof Error ? mayaErr.message : String(mayaErr);
            if (mayaTaskId) {
              try {
                await updateAgentTaskStateActivity({
                  id: mayaTaskId,
                  organizationId: input.organizationId,
                  state: 'failed',
                  payload: { reason: mayaMsg.slice(0, 500) },
                });
              } catch { /* best-effort */ }
            }
          }
        }
      } catch (kaiErr) {
        if (isCancellation(kaiErr)) {
          if (kaiTaskId) {
            try {
              await updateAgentTaskStateActivity({
                id: kaiTaskId,
                organizationId: input.organizationId,
                state: 'failed',
                payload: { reason: 'cancelled' },
              });
            } catch { /* best-effort */ }
          }
          throw kaiErr;
        }
        const kaiMsg = kaiErr instanceof Error ? kaiErr.message : String(kaiErr);
        if (kaiTaskId) {
          try {
            await updateAgentTaskStateActivity({
              id: kaiTaskId,
              organizationId: input.organizationId,
              state: 'failed',
              payload: { reason: kaiMsg.slice(0, 500) },
            });
          } catch { /* best-effort */ }
        }
        productFitOutcome = {
          status: 'failed',
          productFitId: null,
          citationCount: 0,
          failureReason: kaiMsg.slice(0, 500),
        };
      }
    }

    return {
      companyName: candidate.companyName,
      status: 'completed',
      accountId,
      leadId,
      qualification: {
        status: qual.status,
        score: qual.score,
        rationale: qual.rationale,
      },
      productFit: productFitOutcome,
      failureReason: null,
    };
  } catch (err) {
    if (isCancellation(err)) {
      if (ariaAgentTaskId) {
        try {
          await updateAgentTaskStateActivity({
            id: ariaAgentTaskId,
            organizationId: input.organizationId,
            state: 'failed',
            payload: { reason: 'cancelled' },
          });
        } catch { /* best-effort */ }
      }
      if (leoAgentTaskId) {
        try {
          await updateAgentTaskStateActivity({
            id: leoAgentTaskId,
            organizationId: input.organizationId,
            state: 'failed',
            payload: { reason: 'cancelled' },
          });
        } catch { /* best-effort */ }
      }
      throw err;
    }

    const msg = err instanceof Error ? err.message : String(err);

    if (ariaAgentTaskId) {
      try {
        await updateAgentTaskStateActivity({
          id: ariaAgentTaskId,
          organizationId: input.organizationId,
          state: 'failed',
          payload: { reason: msg.slice(0, 500) },
        });
      } catch { /* best-effort */ }
    }
    if (leoAgentTaskId) {
      try {
        await updateAgentTaskStateActivity({
          id: leoAgentTaskId,
          organizationId: input.organizationId,
          state: 'failed',
          payload: { reason: msg.slice(0, 500) },
        });
      } catch { /* best-effort */ }
    }

    return {
      companyName: candidate.companyName,
      status: 'failed',
      accountId,
      leadId,
      qualification: null,
      productFit: null,
      failureReason: msg.slice(0, 500),
    };
  }
}

// ---------------- workflow entrypoint ----------------

export async function agentOrchestrationWorkflow(
  input: AgentOrchestrationWorkflowInput
): Promise<AgentOrchestrationWorkflowOutput> {
  await markTaskRunning({
    taskId: input.taskId,
    organizationId: input.organizationId,
    expectedStatus: 'QUEUED',
  });

  try {
    let intent: AgentIntent;
    try {
      intent = parseAgentPrompt(input.prompt);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw ApplicationFailure.nonRetryable(
        'Invalid prompt: ' + reason,
        'INVALID_INPUT'
      );
    }

    const discoveryQueries = buildDiscoveryQueries(intent);
    const rawCandidates: DiscoveredCandidate[] = [];
    for (const q of discoveryQueries) {
      const res = await webSearchActivity({
        query: q,
        maxResults: MAX_RESULTS_PER_QUERY,
        organizationId: input.organizationId,
        taskId: input.taskId,
      });
      for (const r of res.results) {
        const c = candidateFromSearchResult({ url: r.url, title: r.title });
        if (c) rawCandidates.push(c);
      }
    }

    const candidates = dedupeAndLimitCandidates(rawCandidates, intent.count);

    if (candidates.length === 0) {
      throw ApplicationFailure.nonRetryable(
        'No candidate companies discovered for prompt',
        'NO_CANDIDATES'
      );
    }

    const companies: CompanyOutcome[] = [];
    for (const candidate of candidates) {
      const outcome = await runCompanyStage({ candidate, input });
      companies.push(outcome);
    }

    const completedCompanies = companies.filter((c) => c.status === 'completed').length;
    const failedCompanies = companies.filter((c) => c.status === 'failed').length;

    const output: AgentOrchestrationWorkflowOutput = {
      prompt: intent.rawPrompt,
      companies,
      totalCompanies: companies.length,
      completedCompanies,
      failedCompanies,
    };

    await markTaskCompleted({
      taskId: input.taskId,
      organizationId: input.organizationId,
      expectedStatus: 'RUNNING',
      output: output as unknown as Record<string, unknown>,
      requestId: input.requestId,
    });

    return output;
  } catch (err) {
    if (isCancellation(err)) throw err;

    const msg = err instanceof Error ? err.message : String(err);
    await markTaskFailed({
      taskId: input.taskId,
      organizationId: input.organizationId,
      expectedStatus: 'RUNNING',
      errorMessage: msg,
      requestId: input.requestId,
    });
    throw err;
  }
}
