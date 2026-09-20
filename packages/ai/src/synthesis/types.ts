import type { Claim } from '../claims/types';

export interface ClaimBundle {
  sourceId: string;
  claims: Claim[];
}

export interface SynthesizeBriefInput {
  bundles: ClaimBundle[];
}

export interface BriefSection {
  title: string;
  claimIds: string[];
}

export interface SynthesizeBriefOutput {
  summary: string;
  sections: BriefSection[];
}
