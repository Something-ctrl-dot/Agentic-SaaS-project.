import { ApplicationFailure } from '@temporalio/common';

export const MAX_FETCHED_PAGES = 5;
export const MAX_RESULTS_PER_QUERY = 5;
export const MAX_COMPANY_NAME_LENGTH = 200;

export function buildSearchQueries(companyName: string): string[] {
  return [
    companyName + ' official site',
    companyName + ' products OR services',
    companyName + ' news',
  ];
}

export function canonicalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/+$/, '');
    return u.protocol + '//' + u.host.toLowerCase() + path + u.search;
  } catch {
    return url;
  }
}

export function validateAndNormalizeCompanyName(raw: string): string {
  const companyName = (raw || '').trim();
  if (!companyName) {
    throw ApplicationFailure.nonRetryable(
      'companyName must not be empty',
      'INVALID_INPUT'
    );
  }
  if (companyName.length > MAX_COMPANY_NAME_LENGTH) {
    throw ApplicationFailure.nonRetryable(
      'companyName exceeds maximum length',
      'INVALID_INPUT'
    );
  }
  return companyName;
}

export async function collectUrlsForFetch(
  queries: string[],
  searchFn: (query: string, max: number) => Promise<string[]>,
  max: number = MAX_FETCHED_PAGES
): Promise<string[]> {
  const seen = new Set<string>();
  const selected: string[] = [];
  for (const q of queries) {
    const urls = await searchFn(q, MAX_RESULTS_PER_QUERY);
    for (const url of urls) {
      const key = canonicalizeUrl(url);
      if (seen.has(key)) continue;
      seen.add(key);
      selected.push(url);
      if (selected.length >= max) return selected;
    }
    if (selected.length >= max) return selected;
  }
  return selected;
}

export function isUsableFetchedSource(source: { text: string }): boolean {
  return source.text.trim().length > 0;
}
