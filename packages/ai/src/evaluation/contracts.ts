/**
 * E1 — Agent Evaluation Foundation: contracts.
 *
 * Pure type definitions. No runtime side effects. No I/O.
 *
 * Hard contracts and informational signals are deliberately separated.
 * The aggregate `overallHardPass` depends ONLY on hard-contract results.
 */

import type { Claim } from '../claims/types';
import type {
  SourceRecord,
  VerifyBriefOutput,
  VerifyBriefConfig,
} from '../verification/types';
import type { SynthesizeBriefOutput } from '../synthesis/types';

export const EVALUATOR_VERSION = '1.0.0';

export type CaseCategory = 'controlled' | 'live';

export type CaseTerminalStatus = 'COMPLETED' | 'FAILED' | 'CANCELLED';

export interface CaseExpectation {
  terminalStatus: CaseTerminalStatus;
}

export interface CaseDefinition {
  caseId: string;
  caseVersion: string;
  category: CaseCategory;
  description: string;
  expected: CaseExpectation;
  fixtureRef?: string;
  input?: unknown;
  evaluatorRefs: string[];
  tags: string[];
}

export interface RunArtifact {
  input: unknown;

  terminalStatus: string;
  taskOutput?: unknown;
  errorClass?: string;

  brief?: SynthesizeBriefOutput;
  claims?: Claim[];
  sources?: SourceRecord[];
  verification?: VerifyBriefOutput;
  verifyConfig?: VerifyBriefConfig;

  provider?: string;
  model?: string;

  requestId?: string;
  taskId?: string;
  workflowRunId?: string;
  organizationId?: string;

  caseId?: string;
  caseVersion?: string;
  evaluatorVersion?: string;
  mode?: 'fixture' | 'live';
  timestamp?: string;
}

export interface HardContractResult {
  name: string;
  pass: boolean;
  detail: string;
}

export interface SignalResult {
  name: string;
  value: number | string | boolean | null;
  unit: string;
}

export interface EvaluationResult {
  caseId: string;
  caseVersion: string;
  evaluatorVersion: string;
  hardContractResults: HardContractResult[];
  signalResults: SignalResult[];
  overallHardPass: boolean;
}
