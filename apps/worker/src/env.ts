/**
 * Phase 3.19 + Phase 3.23: worker startup environment validation.
 *
 * Called once at worker boot, before NativeConnection.connect().
 * Fail-fast on missing or invalid configuration. Never prints values.
 *
 * Pure function. No module-load side effects. No imports. No I/O.
 *
 * CORE REQUIRED (Phase 3.19, unchanged):
 *   DATABASE_URL
 *   DATABASE_URL_DISPATCHER
 *
 * ACTIVE PROVIDER VALIDATION (Phase 3.23, additive):
 *   - The effective LLM provider (LLM_PROVIDER, default "ollama") must be
 *     supported, and its required credentials must be present:
 *       ollama -> no required vars
 *       openai -> requires OPENAI_API_KEY
 *   - The effective search provider (SEARCH_PROVIDER, default "searxng")
 *     must be supported, and its required configuration must be present:
 *       searxng -> requires SEARXNG_URL
 *       brave   -> requires BRAVE_SEARCH_API_KEY
 *
 * Inactive provider credentials are NOT required. Provider selection
 * semantics (defaults, case-insensitivity, unsupported-value errors) are
 * mirrored here from apps/worker/src/ai/client.ts (selectLLMProvider) and
 * apps/worker/src/ai/search.ts (selectSearchProvider). The runtime
 * selectors remain authoritative and are not modified by this file.
 *
 * Secret values are never included in any error message. Only variable
 * names and provider names appear in diagnostics.
 */

import { parseRecoveryMode } from './recovery/mode';

const REQUIRED_VARS = [
  'DATABASE_URL',
  'DATABASE_URL_DISPATCHER',
] as const;

const DEFAULT_LLM_PROVIDER = 'ollama';
const DEFAULT_SEARCH_PROVIDER = 'searxng';

const SUPPORTED_LLM_PROVIDERS = ['ollama', 'openai'] as const;
const SUPPORTED_SEARCH_PROVIDERS = ['searxng', 'brave'] as const;

const MAX_PROVIDER_VALUE_DISPLAY = 64;

function isNonEmpty(v: string | undefined): boolean {
  return v !== undefined && v !== null && v.length > 0;
}

function effectiveProviderName(
  raw: string | undefined,
  defaultName: string
): string {
  return (raw === undefined || raw === '' ? defaultName : raw)
    .trim()
    .toLowerCase();
}

export function validateWorkerStartupEnv(
  env: NodeJS.ProcessEnv = process.env
): void {
  const missingCore: string[] = [];
  for (const name of REQUIRED_VARS) {
    if (!isNonEmpty(env[name])) missingCore.push(name);
  }
  if (missingCore.length > 0) {
    throw new Error(
      'Missing required environment variable(s): ' + missingCore.join(', ')
    );
  }

  const providerErrors: string[] = [];

  const llmRaw = env.LLM_PROVIDER;
  const llmName = effectiveProviderName(llmRaw, DEFAULT_LLM_PROVIDER);
  if (llmName === 'ollama') {
    // No required configuration.
  } else if (llmName === 'openai') {
    if (!isNonEmpty(env.OPENAI_API_KEY)) {
      providerErrors.push(
        'OPENAI_API_KEY is required when LLM_PROVIDER=openai'
      );
    }
  } else {
    providerErrors.push(
      'Unsupported LLM_PROVIDER value "' +
        String(llmRaw).slice(0, MAX_PROVIDER_VALUE_DISPLAY) +
        '". Supported: ' +
        SUPPORTED_LLM_PROVIDERS.join(', ') +
        '.'
    );
  }

  const searchRaw = env.SEARCH_PROVIDER;
  const searchName = effectiveProviderName(searchRaw, DEFAULT_SEARCH_PROVIDER);
  if (searchName === 'searxng') {
    if (!isNonEmpty(env.SEARXNG_URL)) {
      providerErrors.push(
        'SEARXNG_URL is required when SEARCH_PROVIDER resolves to "searxng" (the default)'
      );
    }
  } else if (searchName === 'brave') {
    if (!isNonEmpty(env.BRAVE_SEARCH_API_KEY)) {
      providerErrors.push(
        'BRAVE_SEARCH_API_KEY is required when SEARCH_PROVIDER=brave'
      );
    }
  } else {
    providerErrors.push(
      'Unsupported SEARCH_PROVIDER value "' +
        String(searchRaw).slice(0, MAX_PROVIDER_VALUE_DISPLAY) +
        '". Supported: ' +
        SUPPORTED_SEARCH_PROVIDERS.join(', ') +
        '.'
    );
  }

  if (providerErrors.length > 0) {
    throw new Error(
      'Invalid provider configuration:\n  - ' +
        providerErrors.join('\n  - ')
    );
  }

  // V2-H.4.6 - recovery gate validation (throws on invalid value).
  parseRecoveryMode(env.TASK_RECOVERY_MODE);
}
