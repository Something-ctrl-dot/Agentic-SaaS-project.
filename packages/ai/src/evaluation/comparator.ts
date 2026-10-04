/**
 * V2-G.5 — Deterministic evaluation comparator.
 *
 * Pure function. No I/O, no clock, no randomness, no providers, no LLM.
 *
 * Given a historical EvaluationResult ("baseline") and a current one,
 * classify the differences into:
 *   - hardFailures     — a contract that passed in baseline but fails now
 *   - softRegressions  — a numeric signal that regressed beyond tolerance
 *   - improvements     — a contract or signal that improved beyond tolerance
 *   - informational    — everything else (structural changes, neutral drift,
 *                        version mismatches)
 *
 * Same baseline + same current + same config → same ComparisonResult.
 * Inputs are never mutated.
 *
 * The contract types in ./contracts.ts are FROZEN. This module does not
 * alter, extend, or replace them.
 */

import type {
  EvaluationResult,
  HardContractResult,
  SignalResult,
} from './contracts';

export type SignalDirection = 'higher-is-better' | 'lower-is-better' | 'neutral';

export interface ComparisonDifference {
  name: string;
  baselineValue: unknown;
  currentValue: unknown;
  detail: string;
}

export interface ComparisonResult {
  caseId: string;
  hardFailures: ComparisonDifference[];
  softRegressions: ComparisonDifference[];
  improvements: ComparisonDifference[];
  informational: ComparisonDifference[];
}

export interface CaseToleranceConfig {
  signalTolerance?: number;
  signalDirection?: SignalDirection;
}

export interface ComparatorConfig {
  signalTolerance?: number;
  signalDirection?: SignalDirection;
  perCase?: Record<string, CaseToleranceConfig>;
}

const DEFAULT_TOLERANCE = 0.1;
const DEFAULT_DIRECTION: SignalDirection = 'neutral';

function resolveConfig(
  caseId: string,
  config?: ComparatorConfig
): { tolerance: number; direction: SignalDirection } {
  const perCase = config?.perCase?.[caseId] ?? {};
  return {
    tolerance:
      typeof perCase.signalTolerance === 'number'
        ? perCase.signalTolerance
        : typeof config?.signalTolerance === 'number'
          ? config.signalTolerance
          : DEFAULT_TOLERANCE,
    direction:
      perCase.signalDirection ?? config?.signalDirection ?? DEFAULT_DIRECTION,
  };
}

function diffContracts(
  baseline: HardContractResult[],
  current: HardContractResult[]
): {
  hardFailures: ComparisonDifference[];
  improvements: ComparisonDifference[];
  informational: ComparisonDifference[];
} {
  const hardFailures: ComparisonDifference[] = [];
  const improvements: ComparisonDifference[] = [];
  const informational: ComparisonDifference[] = [];

  const bMap = new Map(baseline.map((c) => [c.name, c]));
  const cMap = new Map(current.map((c) => [c.name, c]));
  const names = new Set<string>([...bMap.keys(), ...cMap.keys()]);

  for (const name of [...names].sort()) {
    const b = bMap.get(name);
    const c = cMap.get(name);

    if (!b) {
      informational.push({
        name,
        baselineValue: '(missing)',
        currentValue: c!.pass,
        detail: `contract '${name}' added in current`,
      });
      continue;
    }
    if (!c) {
      hardFailures.push({
        name,
        baselineValue: b.pass,
        currentValue: '(missing)',
        detail: `contract '${name}' present in baseline but missing from current`,
      });
      continue;
    }

    if (b.pass === c.pass) continue;

    const diff: ComparisonDifference = {
      name,
      baselineValue: b.pass,
      currentValue: c.pass,
      detail: `contract '${name}': ${b.pass ? 'PASS' : 'FAIL'} → ${c.pass ? 'PASS' : 'FAIL'}`,
    };

    if (b.pass && !c.pass) hardFailures.push(diff);
    else improvements.push(diff);
  }

  return { hardFailures, improvements, informational };
}

function diffSignals(
  baseline: SignalResult[],
  current: SignalResult[],
  tolerance: number,
  direction: SignalDirection
): {
  softRegressions: ComparisonDifference[];
  improvements: ComparisonDifference[];
  informational: ComparisonDifference[];
} {
  const softRegressions: ComparisonDifference[] = [];
  const improvements: ComparisonDifference[] = [];
  const informational: ComparisonDifference[] = [];

  const bMap = new Map(baseline.map((s) => [s.name, s]));
  const cMap = new Map(current.map((s) => [s.name, s]));
  const names = new Set<string>([...bMap.keys(), ...cMap.keys()]);

  for (const name of [...names].sort()) {
    const b = bMap.get(name);
    const c = cMap.get(name);

    if (!b || !c) {
      informational.push({
        name,
        baselineValue: b ? b.value : '(missing)',
        currentValue: c ? c.value : '(missing)',
        detail: b ? 'signal removed in current' : 'signal added in current',
      });
      continue;
    }

    if (typeof b.value !== 'number' || typeof c.value !== 'number') {
      if (b.value === c.value) continue;
      informational.push({
        name,
        baselineValue: b.value,
        currentValue: c.value,
        detail: 'non-numeric signal changed',
      });
      continue;
    }

    const delta = c.value - b.value;
    if (delta === 0) continue;

    const denom = Math.max(Math.abs(b.value), 1);
    const relative = Math.abs(delta) / denom;

    if (relative <= tolerance) continue;

    const diff: ComparisonDifference = {
      name,
      baselineValue: b.value,
      currentValue: c.value,
      detail: `signal '${name}': ${b.value} → ${c.value} (${delta > 0 ? '+' : ''}${delta}, ${(relative * 100).toFixed(1)}%)`,
    };

    if (direction === 'neutral') informational.push(diff);
    else if (direction === 'higher-is-better') {
      if (delta > 0) improvements.push(diff);
      else softRegressions.push(diff);
    } else {
      if (delta > 0) softRegressions.push(diff);
      else improvements.push(diff);
    }
  }

  return { softRegressions, improvements, informational };
}

export function compareEvaluations(
  baseline: EvaluationResult,
  current: EvaluationResult,
  config?: ComparatorConfig
): ComparisonResult {
  const { tolerance, direction } = resolveConfig(current.caseId, config);

  const metaInformational: ComparisonDifference[] = [];

  if (baseline.caseId !== current.caseId) {
    metaInformational.push({
      name: 'contextMismatch:caseId',
      baselineValue: baseline.caseId,
      currentValue: current.caseId,
      detail: `caseId mismatch (${baseline.caseId} vs ${current.caseId}): results are not directly comparable`,
    });
  }

  if (baseline.caseVersion !== current.caseVersion) {
    metaInformational.push({
      name: 'caseVersion',
      baselineValue: baseline.caseVersion,
      currentValue: current.caseVersion,
      detail: 'caseVersion mismatch between baseline and current',
    });
  }

  if (baseline.evaluatorVersion !== current.evaluatorVersion) {
    metaInformational.push({
      name: 'evaluatorVersion',
      baselineValue: baseline.evaluatorVersion,
      currentValue: current.evaluatorVersion,
      detail: 'evaluatorVersion mismatch between baseline and current',
    });
  }

  const contractDiff = diffContracts(
    baseline.hardContractResults,
    current.hardContractResults
  );
  const signalDiff = diffSignals(
    baseline.signalResults,
    current.signalResults,
    tolerance,
    direction
  );

  return {
    caseId: current.caseId,
    hardFailures: contractDiff.hardFailures,
    softRegressions: signalDiff.softRegressions,
    improvements: [...contractDiff.improvements, ...signalDiff.improvements],
    informational: [
      ...metaInformational,
      ...contractDiff.informational,
      ...signalDiff.informational,
    ],
  };
}
