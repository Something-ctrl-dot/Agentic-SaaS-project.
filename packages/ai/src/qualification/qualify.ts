import { z } from 'zod';
import type { LLMProvider } from '../providers/types';
import { LLMProviderError } from '../providers/types';
import { LEO_SYSTEM_PROMPT, buildQualificationPrompt } from './prompt';
import { routeLead, mergeQualifyConfig } from './router';
import {
  QualifyError,
  type QualifyConfig,
  type QualifyLeadInput,
  type QualifyLeadOutput,
} from './types';

const MAX_RATIONALE_LENGTH = 2000;
const MAX_EVIDENCE_REFS = 50;
const MAX_EVIDENCE_REF_LENGTH = 200;

const llmOutputSchema = z.object({
  score: z.number().int().min(0).max(100),
  rationale: z.string().min(1).max(MAX_RATIONALE_LENGTH),
  evidenceRefs: z
    .array(z.string().min(1).max(MAX_EVIDENCE_REF_LENGTH))
    .max(MAX_EVIDENCE_REFS),
});

export async function qualifyLead(
  input: QualifyLeadInput,
  provider: LLMProvider,
  partialConfig?: Partial<QualifyConfig>
): Promise<QualifyLeadOutput> {
  const config = mergeQualifyConfig(partialConfig);

  if (
    !input ||
    typeof input !== 'object' ||
    !input.account ||
    typeof input.account.name !== 'string' ||
    input.account.name.trim() === ''
  ) {
    throw new QualifyError('INVALID_INPUT', 'account.name is required');
  }
  if (!Array.isArray(input.evidence) || input.evidence.length === 0) {
    throw new QualifyError('INVALID_INPUT', 'evidence must be a non-empty array');
  }

  const knownEvidenceIds = new Set<string>();
  for (const e of input.evidence) {
    if (typeof e.id !== 'string' || e.id === '' || typeof e.text !== 'string') {
      throw new QualifyError(
        'INVALID_INPUT',
        'each evidence item requires non-empty id and text'
      );
    }
    knownEvidenceIds.add(e.id);
  }

  const prompt = buildQualificationPrompt(input);

  let llmResponse;
  try {
    llmResponse = await provider.generate({
      systemPrompt: LEO_SYSTEM_PROMPT,
      prompt,
      schema: llmOutputSchema,
      maxTokens: 1500,
      temperature: 0.1,
    });
  } catch (err) {
    if (err instanceof LLMProviderError) {
      const code = err.code === 'TIMEOUT' ? 'TIMEOUT' : 'LLM_UNAVAILABLE';
      throw new QualifyError(code, err.message, err);
    }
    throw new QualifyError('QUALIFICATION_FAILED', 'Provider call failed', err);
  }

  if (llmResponse.parsed === undefined || llmResponse.parsed === null) {
    throw new QualifyError(
      'INVALID_OUTPUT',
      'Provider returned no parsed structure'
    );
  }

  const parsed = llmOutputSchema.safeParse(llmResponse.parsed);
  if (!parsed.success) {
    throw new QualifyError(
      'INVALID_OUTPUT',
      'Malformed qualification payload: ' + parsed.error.message
    );
  }

  for (const ref of parsed.data.evidenceRefs) {
    if (!knownEvidenceIds.has(ref)) {
      throw new QualifyError(
        'INVALID_EVIDENCE_REF',
        'Proposal references unknown evidence ID: ' + ref
      );
    }
  }

  const score = parsed.data.score;
  const rationale = parsed.data.rationale.trim();
  const evidenceRefs = parsed.data.evidenceRefs.slice();
  const status = routeLead(score, config);

  return { status, score, rationale, evidenceRefs };
}
