/**
 * Phase 3.14: provider-neutral cost model.
 *
 * Pricing is read from environment configuration. No prices are hardcoded.
 *
 * Environment key normalization:
 *   Given (provider, model), build the key:
 *     LLM_PRICE_<NORMALIZED>_INPUT_PER_M
 *     LLM_PRICE_<NORMALIZED>_OUTPUT_PER_M
 *   where <NORMALIZED> = UPPERCASE(PROVIDER) + '_' + UPPERCASE(MODEL)
 *   with every character that is not A-Z, 0-9 replaced by '_'.
 *
 *   Example: provider='openai', model='openai/gpt-oss-20b'
 *     normalized  = 'OPENAI_OPENAI_GPT_OSS_20B'
 *     env keys    = LLM_PRICE_OPENAI_OPENAI_GPT_OSS_20B_INPUT_PER_M
 *                   LLM_PRICE_OPENAI_OPENAI_GPT_OSS_20B_OUTPUT_PER_M
 *
 * Unknown pricing:
 *   estimated_cost = 0, one warning per (provider, model) per process.
 *
 * Local Ollama:
 *   always 0 unless LLM_PRICE_OLLAMA_... env vars are explicitly set.
 */

export interface ModelPrice {
  inputPerMillion: number;
  outputPerMillion: number;
}

const warned = new Set<string>();

function normalizeSegment(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

export function pricingKey(provider: string, model: string): string {
  return `${normalizeSegment(provider)}_${normalizeSegment(model)}`;
}

export function getModelPrice(provider: string, model: string): ModelPrice | null {
  const key = pricingKey(provider, model);
  const inRaw = process.env[`LLM_PRICE_${key}_INPUT_PER_M`];
  const outRaw = process.env[`LLM_PRICE_${key}_OUTPUT_PER_M`];
  const isLocal = provider.toLowerCase() === 'ollama';

  if (inRaw === undefined && outRaw === undefined) {
    if (isLocal) return { inputPerMillion: 0, outputPerMillion: 0 };
    if (!warned.has(key)) {
      warned.add(key);
      console.warn(
        `[costModel] No pricing configured for ${provider}/${model} ` +
        `(expected env LLM_PRICE_${key}_INPUT_PER_M and _OUTPUT_PER_M); ` +
        `estimated_cost will be 0.`
      );
    }
    return null;
  }

  const inputPerMillion = inRaw !== undefined ? Number(inRaw) : 0;
  const outputPerMillion = outRaw !== undefined ? Number(outRaw) : 0;
  if (!Number.isFinite(inputPerMillion) || !Number.isFinite(outputPerMillion)) {
    if (!warned.has(key)) {
      warned.add(key);
      console.warn(`[costModel] Invalid pricing for ${provider}/${model}; estimated_cost will be 0.`);
    }
    return null;
  }
  return { inputPerMillion, outputPerMillion };
}

/**
 * Estimated monetary cost. Returns null if no pricing is configured
 * (caller decides how to store null).
 */
export function estimateCost(
  provider: string,
  model: string,
  promptTokens: number | null | undefined,
  completionTokens: number | null | undefined
): number | null {
  const price = getModelPrice(provider, model);
  if (!price) return null;
  const inTok = promptTokens ?? 0;
  const outTok = completionTokens ?? 0;
  return (
    (inTok / 1_000_000) * price.inputPerMillion +
    (outTok / 1_000_000) * price.outputPerMillion
  );
}
