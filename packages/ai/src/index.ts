export type {
  LLMProvider,
  LLMRequest,
  LLMResponse,
  LLMErrorCode,
} from './providers/types';
export { LLMProviderError } from './providers/types';
export { OllamaProvider } from './providers/ollama';
export type { OllamaProviderConfig } from './providers/ollama';
export { OpenAIProvider } from './providers/openai';
export type { OpenAIProviderConfig } from './providers/openai';

export type {
  ToolDefinition,
  ToolExecutionContext,
  ToolErrorCode,
  ToolRegistryErrorCode,
} from './tools/types';
export { ToolError, ToolRegistryError } from './tools/types';
export { ToolRegistry } from './tools/registry';

export type { WebSearchInput, WebSearchOutput, SearchResult } from './tools/search';
export { SearXNGClient, createWebSearchTool, webSearchInputSchema } from './tools/search';
export type { SearXNGClientConfig, SearXNGRawResult, WebSearchToolConfig } from './tools/search';

export type { FetchPageInput, FetchPageOutput } from './tools/fetch';
export { createFetchPageTool, fetchPageInputSchema, BrowserPool, EgressProxy } from './tools/fetch';
export type { FetchPageToolConfig, BrowserPoolConfig, UrlValidationResult } from './tools/fetch';
export {
  validateUrlForFetch,
  parseAndValidateUrl,
  isIpBlocked,
  isLocalhostName,
  isObfuscatedIp,
} from './tools/fetch';

export type {
  ExtractClaimsInput,
  ExtractClaimsOutput,
  Claim,
  ExtractionErrorCode,
} from './claims';
export {
  extractClaims,
  deriveClaimId,
  ExtractionError,
  SYSTEM_PROMPT,
  buildExtractionPrompt,
} from './claims';

export type {
  ClaimBundle,
  SynthesizeBriefInput,
  SynthesizeBriefOutput,
  BriefSection,
  SynthesisErrorCode,
} from './synthesis';
export {
  synthesizeBrief,
  SynthesisError,
  SYNTHESIS_SYSTEM_PROMPT,
  buildSynthesisPrompt,
} from './synthesis';

export type {
  ClaimVerificationStatus,
  ClaimVerification,
  SourceRecord,
  VerifyBriefInput,
  VerifyBriefOutput,
  VerifyBriefConfig,
  VerificationErrorCode,
} from './verification';
export {
  verifyBrief,
  computePassed,
  VerificationError,
  DEFAULT_VERIFY_CONFIG,
  VERIFICATION_SYSTEM_PROMPT,
  buildVerificationPrompt,
} from './verification';

export * from './evaluation';

export type { SearchProvider, SearchProviderName } from './tools/search';
export { SearxngSearchProvider } from './tools/search';
export { BraveSearchProvider } from './tools/search';
export type { BraveSearchProviderConfig } from './tools/search';

export * from './qualification';

export * from './embeddings';
export * from './product_fit';

export * from './outreach';
export { serializeRunArtifact } from './evaluation/serializer';

export { compareEvaluations } from './evaluation/comparator';
export type {
  SignalDirection,
  ComparisonDifference,
  ComparisonResult,
  CaseToleranceConfig,
  ComparatorConfig,
} from './evaluation/comparator';
