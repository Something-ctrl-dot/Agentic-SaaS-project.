import { z } from 'zod';
import type { LLMProvider } from '../providers/types';
import { LLMProviderError } from '../providers/types';
import { MAYA_SYSTEM_PROMPT, buildMayaPrompt } from './prompt';
import {
  MayaError,
  type GenerateOutreachInput,
  type MayaCitation,
  type OutreachDraftPayload,
} from './types';

export const REQUIRED_DRAFT_COUNT = 3;
export const MAX_SUBJECT_LENGTH = 120;
export const MAX_BODY_LENGTH = 2000;

const llmOutputSchema = z.object({
  drafts: z.array(
    z.object({
      subject: z.string().min(1).max(MAX_SUBJECT_LENGTH),
      body: z.string().min(1).max(MAX_BODY_LENGTH),
    })
  ),
});

const URL_PATTERN = /https?:\/\/[^\s<>")]+/gi;
const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const HEADER_LINE_PATTERN = /(?:^|[\r\n])\s*(?:To|Cc|Bcc|From|Reply-To|Subject)\s*:/i;

// Detects specific, verifiable numeric / cert claims that must be grounded.
const SPECIFIC_CLAIM_PATTERN = new RegExp(
  [
    '\\d+(?:\\.\\d+)?\\s*(?:%|percent|mm|cm|micron|um|nm|kg|g|ms|min|minute|hour|day|week|month|year|fps|MP|GB|TB|kW|W|V|A|mA|Hz|kHz|MHz|GHz)',
    '(?:\\$|₹|USD|EUR|INR|Rs\\.?)\\s*\\d+(?:[.,]\\d+)?',
    'ISO\\s*\\d+',
    'IEC\\s*\\d+',
    '\\bRoHS\\b',
    '\\bCE\\b',
    '\\bUL\\b',
    '\\bFCC\\b',
    '\\bREACH\\b',
  ].join('|'),
  'gi'
);

function citationSourceUrl(c: MayaCitation): string | null {
  const u = (c as { sourceUrl?: unknown }).sourceUrl;
  return typeof u === 'string' && u.length > 0 ? u : null;
}

export function buildAllowedSourceUrls(citations: MayaCitation[]): string[] {
  const urls: string[] = [];
  for (const c of citations) {
    const u = citationSourceUrl(c);
    if (u) urls.push(u);
  }
  return urls;
}

export function buildGroundingCorpus(
  accountName: string,
  citations: MayaCitation[]
): string {
  const parts: string[] = [accountName];
  for (const c of citations) parts.push(c.quotedSpan);
  return parts.join('\n').toLowerCase();
}

function assertUrlSafety(body: string, allowedUrls: string[]): void {
  const matches = body.match(URL_PATTERN) || [];
  for (const m of matches) {
    if (!allowedUrls.includes(m)) {
      throw new MayaError(
        'UNSUPPORTED_CLAIM',
        'draft body contains URL not present in product-fit evidence: ' + m
      );
    }
  }
}

function assertEmailSafety(text: string, field: string): void {
  const matches = text.match(EMAIL_PATTERN) || [];
  if (matches.length > 0) {
    throw new MayaError(
      'UNSUPPORTED_CLAIM',
      field + ' contains an email-shaped string: ' + matches[0]
    );
  }
}

function assertHeaderSafety(subject: string, body: string): void {
  if (subject.includes('\n') || subject.includes('\r')) {
    throw new MayaError('UNSUPPORTED_CLAIM', 'subject contains a newline');
  }
  if (HEADER_LINE_PATTERN.test(subject)) {
    throw new MayaError('UNSUPPORTED_CLAIM', 'subject contains an email header line');
  }
  if (HEADER_LINE_PATTERN.test(body)) {
    throw new MayaError('UNSUPPORTED_CLAIM', 'body contains an email header line');
  }
}

function assertSpecificClaimsGrounded(body: string, corpus: string): void {
  const matches = body.match(SPECIFIC_CLAIM_PATTERN) || [];
  for (const m of matches) {
    if (!corpus.includes(m.toLowerCase())) {
      throw new MayaError(
        'UNSUPPORTED_CLAIM',
        'draft body contains unsupported specific claim: ' + m
      );
    }
  }
}

export async function generateOutreach(
  input: GenerateOutreachInput,
  provider: LLMProvider
): Promise<OutreachDraftPayload[]> {
  if (!input || typeof input !== 'object') {
    throw new MayaError('INVALID_INPUT', 'input required');
  }
  if (
    !input.account ||
    typeof input.account.name !== 'string' ||
    input.account.name.trim() === ''
  ) {
    throw new MayaError('INVALID_INPUT', 'account.name is required');
  }
  if (input.language !== 'en' && input.language !== 'hi-en') {
    throw new MayaError('INVALID_INPUT', 'language must be "en" or "hi-en"');
  }
  if (!input.productFit || !Array.isArray(input.productFit.citations)) {
    throw new MayaError('INVALID_INPUT', 'productFit.citations must be an array');
  }

  const allowedSourceUrls = buildAllowedSourceUrls(input.productFit.citations);
  const groundingCorpus = buildGroundingCorpus(
    input.account.name,
    input.productFit.citations
  );

  const prompt = buildMayaPrompt(input);

  let llmResponse;
  try {
    llmResponse = await provider.generate({
      systemPrompt: MAYA_SYSTEM_PROMPT,
      prompt,
      schema: llmOutputSchema,
      maxTokens: 3000,
      temperature: 0.3,
    });
  } catch (err) {
    if (err instanceof LLMProviderError) {
      const code = err.code === 'TIMEOUT' ? 'TIMEOUT' : 'LLM_UNAVAILABLE';
      throw new MayaError(code, err.message, err);
    }
    throw new MayaError('MAYA_FAILED', 'provider call failed', err);
  }

  if (llmResponse.parsed === undefined || llmResponse.parsed === null) {
    throw new MayaError('INVALID_OUTPUT', 'provider returned no parsed structure');
  }

  const parsed = llmOutputSchema.safeParse(llmResponse.parsed);
  if (!parsed.success) {
    throw new MayaError(
      'INVALID_OUTPUT',
      'malformed maya payload: ' + parsed.error.message
    );
  }

  if (parsed.data.drafts.length !== REQUIRED_DRAFT_COUNT) {
    throw new MayaError(
      'INVALID_OUTPUT',
      'expected exactly ' + REQUIRED_DRAFT_COUNT + ' drafts, got ' + parsed.data.drafts.length
    );
  }

  const seenPairs = new Set<string>();
  const result: OutreachDraftPayload[] = [];

  for (const d of parsed.data.drafts) {
    const subject = d.subject.trim();
    const body = d.body.trim();

    if (subject.length === 0 || subject.length > MAX_SUBJECT_LENGTH) {
      throw new MayaError('INVALID_OUTPUT', 'subject length out of range');
    }
    if (body.length === 0 || body.length > MAX_BODY_LENGTH) {
      throw new MayaError('INVALID_OUTPUT', 'body length out of range');
    }

    assertHeaderSafety(subject, body);
    assertUrlSafety(body, allowedSourceUrls);
    assertEmailSafety(subject, 'subject');
    assertEmailSafety(body, 'body');
    assertSpecificClaimsGrounded(body, groundingCorpus);

    const pairKey = subject + '\u0000' + body;
    if (seenPairs.has(pairKey)) {
      throw new MayaError('INVALID_OUTPUT', 'duplicate draft content across touches');
    }
    seenPairs.add(pairKey);

    result.push({ subject, body });
  }

  return result;
}
