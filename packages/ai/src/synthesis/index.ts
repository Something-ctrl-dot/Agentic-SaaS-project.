export type {
  ClaimBundle,
  SynthesizeBriefInput,
  SynthesizeBriefOutput,
  BriefSection,
} from './types';
export {
  synthesizeBrief,
  SynthesisError,
} from './synthesize';
export type { SynthesisErrorCode } from './synthesize';
export {
  SYNTHESIS_SYSTEM_PROMPT,
  buildSynthesisPrompt,
} from './prompt';
