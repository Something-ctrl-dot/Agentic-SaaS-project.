import type { FetchPageOutput } from '../tools/fetch/types';

export interface ExtractClaimsInput {
  sourceId: string;
  source: FetchPageOutput;
}

export interface Claim {
  id: string;
  text: string;
  sourceIds: string[];
}

export interface ExtractClaimsOutput {
  claims: Claim[];
}
