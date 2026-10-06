import { proxyActivities, isCancellation } from '@temporalio/workflow';
import { ApplicationFailure } from '@temporalio/common';
import type * as taskActivities from '../activities/taskActivities';
import type * as webSearch from '../activities/webSearchActivity';
import type * as fetchPage from '../activities/fetchPageActivity';
import type * as extractClaims from '../activities/extractClaimsActivity';
import type * as synthesizeBrief from '../activities/synthesizeBriefActivity';
import type * as verifyBrief from '../activities/verifyBriefActivity';
import type {
  ClaimBundle,
  Claim,
  SourceRecord,
  FetchPageOutput,
  SynthesizeBriefOutput,
  VerifyBriefOutput,
} from '@agentic/ai';
import {
  buildSearchQueries,
  collectUrlsForFetch,
  extractSourceChunked,
  isUsableFetchedSource,
  selectSynthesisBundles,
  validateAndNormalizeCompanyName,
  MAX_RESULTS_PER_QUERY,
} from './researchCompanyHelpers';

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

const { synthesizeBriefActivity } = proxyActivities<typeof synthesizeBrief>({
  startToCloseTimeout: '90 seconds',
  retry: {
    maximumAttempts: 3,
    initialInterval: '2 seconds',
    maximumInterval: '15 seconds',
    backoffCoefficient: 2,
  },
});

const { verifyBriefActivity } = proxyActivities<typeof verifyBrief>({
  startToCloseTimeout: '90 seconds',
  retry: {
    maximumAttempts: 3,
    initialInterval: '2 seconds',
    maximumInterval: '15 seconds',
    backoffCoefficient: 2,
  },
});

export interface ResearchCompanyWorkflowInput {
  taskId: string;
  organizationId: string;
  projectId?: string;
  userId: string;
  companyName: string;
  /**
   * Phase 3.18: correlation ID propagated from HTTP boundary through
   * task input. Passed through to terminal activity calls so future
   * audit emission can attach it. Never read from env, never generated
   * inside the workflow.
   */
  requestId?: string;
}

export interface ResearchCompanyWorkflowOutput {
  companyName: string;
  brief: SynthesizeBriefOutput;
  verification: VerifyBriefOutput;
  sourceIds: string[];
  /**
   * V2-G.17: extracted claims preserved from the workflow for evaluation.
   * Full claim text is retained; claim identity is required for
   * claimReferenceIntegrity and verificationClaimIntegrity.
   */
  claims: Claim[];
  /**
   * V2-G.17: source provenance records. Only sourceId and identity metadata
   * are persisted. `text` is trimmed to '' to keep `app.tasks.output`
   * bounded; the evaluator reads only sourceId.
   */
  sources: SourceRecord[];
}

interface FetchedSource {
  sourceId: string;
  source: FetchPageOutput;
}

function extractErrorMessage(err: unknown): string {
  if (!err || typeof err !== 'object') return 'Unknown error';
  const e = err as { message?: string; cause?: unknown };
  if (e.cause) {
    const nested = extractErrorMessage(e.cause);
    if (nested && nested !== 'Unknown error') return nested;
  }
  return e.message || 'Unknown error';
}

export async function researchCompanyWorkflow(
  input: ResearchCompanyWorkflowInput
): Promise<ResearchCompanyWorkflowOutput> {
  const companyName = validateAndNormalizeCompanyName(input.companyName);

  await markTaskRunning({
    taskId: input.taskId,
    organizationId: input.organizationId,
    expectedStatus: 'QUEUED',
  });

  try {
    const queries = buildSearchQueries(companyName);

    const selectedUrls = await collectUrlsForFetch(queries, async (q, max) => {
      const res = await webSearchActivity({
        query: q,
        maxResults: max,
        organizationId: input.organizationId,
        taskId: input.taskId,
      });
      return res.results.map((r) => r.url);
    });

    if (selectedUrls.length === 0) {
      throw ApplicationFailure.nonRetryable(
        'Web search returned no usable results',
        'NO_SOURCES'
      );
    }

    const fetched: FetchedSource[] = [];
    for (const url of selectedUrls) {
      try {
        const f = await fetchPageActivity({
          url,
          organizationId: input.organizationId,
          taskId: input.taskId,
        });
        if (isUsableFetchedSource(f.source)) {
          fetched.push({ sourceId: f.sourceId, source: f.source });
        }
      } catch (err) {
        if (isCancellation(err)) throw err;
        // Skip this source; continue with the remaining selected URLs.
      }
    }

    if (fetched.length === 0) {
      throw ApplicationFailure.nonRetryable(
        'All selected page fetches failed',
        'NO_SOURCES'
      );
    }

    const bundles: ClaimBundle[] = [];
    for (const f of fetched) {
      const result = await extractSourceChunked(
        f.source,
        f.sourceId,
        async (chunkInput) => extractClaimsActivity(chunkInput),
        isCancellation
      );
      if (result.chunksFailed > 0) {
        // Chunk-level failure: skip the failed chunk's claims but keep the
        // source's successful chunks. Never fabricate. Never silently mark
        // the whole source as extracted when a chunk permanently failed.
        console.log(
          '[P382] source ' + f.sourceId + ' extracted ' + result.claims.length +
          ' claims; ' + result.chunksFailed + '/' + result.chunksAttempted +
          ' chunks failed'
        );
      }
      if (result.claims.length > 0) {
        bundles.push({ sourceId: f.sourceId, claims: result.claims });
      }
    }

    if (bundles.length === 0) {
      throw ApplicationFailure.nonRetryable(
        'No claims extracted from any source',
        'NO_CLAIMS'
      );
    }

    // Phase 3.12.2: bound synthesis LLM input while keeping the full
    // extracted claim set available to verification. Selection is
    // deterministic (even-spaced per source). No claim text is altered;
    // every retained claim keeps its original id/text/sourceIds.
    const synthesisBundles = selectSynthesisBundles(bundles);
    let totalCount = 0;
    for (const b of bundles) totalCount += b.claims.length;
    let selectedCount = 0;
    for (const b of synthesisBundles) selectedCount += b.claims.length;
    if (selectedCount < totalCount) {
      console.log(
        '[P3122] synthesis bounded: ' + selectedCount + '/' + totalCount +
        ' claims across ' + synthesisBundles.length + ' bundles; ' +
        'full claim set retained for verification'
      );
    }

    const brief = await synthesizeBriefActivity({ bundles: synthesisBundles });

    const allClaims = bundles.flatMap((b) => b.claims);
    const allSources = fetched.map((f) => ({
      sourceId: f.sourceId,
      source: f.source,
    }));
    const verification = await verifyBriefActivity({
      brief,
      claims: allClaims,
      sources: allSources,
    });

    const sourceIds = fetched.map((f) => f.sourceId).sort();

    // V2-G.17: trim source bodies from the persisted output. Full text was
    // required for verifyBriefActivity above but is not required for
    // evaluation — the evaluator reads only `sourceId`. This bounds
    // `app.tasks.output` growth while preserving source identity and
    // provenance metadata.
    const trimmedSources: SourceRecord[] = allSources.map((s) => ({
      sourceId: s.sourceId,
      source: { ...s.source, text: '' },
    }));

    const output: ResearchCompanyWorkflowOutput = {
      companyName,
      brief,
      verification,
      sourceIds,
      claims: allClaims,
      sources: trimmedSources,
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

    const errorMessage = extractErrorMessage(err);
    try {
      await markTaskFailed({
        taskId: input.taskId,
        organizationId: input.organizationId,
        expectedStatus: 'RUNNING',
        errorMessage,
        requestId: input.requestId,
      });
    } catch {
      // Preserve the original workflow failure.
    }
    throw err;
  }
}
