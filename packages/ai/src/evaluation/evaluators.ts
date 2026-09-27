/**
 * E1 — Pure deterministic evaluators.
 *
 * Contract: same CaseDefinition + same RunArtifact -> same EvaluationResult.
 * No clock, no RNG, no I/O, no network, no database, no Temporal, no LLM.
 */

import type {
  CaseDefinition,
  RunArtifact,
  EvaluationResult,
  HardContractResult,
  SignalResult,
} from './contracts';
import { EVALUATOR_VERSION } from './contracts';
import { computePassed, DEFAULT_VERIFY_CONFIG } from '../verification/verify';

function checkSchemaShapeValid(artifact: RunArtifact): HardContractResult {
  const errors: string[] = [];
  if (artifact.claims !== undefined && !Array.isArray(artifact.claims)) {
    errors.push('claims is not an array');
  }
  if (artifact.sources !== undefined && !Array.isArray(artifact.sources)) {
    errors.push('sources is not an array');
  }
  if (Array.isArray(artifact.claims)) {
    for (const c of artifact.claims) {
      if (typeof c.id !== 'string' || c.id.length === 0) errors.push('claim.id empty');
      if (typeof c.text !== 'string' || c.text.length === 0) errors.push('claim.text empty');
      if (!Array.isArray(c.sourceIds)) errors.push('claim.sourceIds not an array');
    }
  }
  if (errors.length > 0) {
    return {
      name: 'schemaShapeValid',
      pass: false,
      detail: errors.slice(0, 5).join('; '),
    };
  }
  return { name: 'schemaShapeValid', pass: true, detail: 'structural shape ok' };
}

function checkTerminalState(
  caseDef: CaseDefinition,
  artifact: RunArtifact
): HardContractResult {
  const actual = artifact.terminalStatus;
  const expected = caseDef.expected.terminalStatus;

  if (actual !== expected) {
    return {
      name: 'terminalStateContract',
      pass: false,
      detail: `terminal status '${actual}' does not match expected '${expected}'`,
    };
  }

  if (actual === 'COMPLETED') {
    if (!artifact.brief) {
      return {
        name: 'terminalStateContract',
        pass: false,
        detail: 'COMPLETED requires a brief artifact',
      };
    }
    if (!artifact.verification) {
      return {
        name: 'terminalStateContract',
        pass: false,
        detail: 'COMPLETED requires a verification artifact',
      };
    }
  }

  if (actual === 'FAILED' && !artifact.errorClass) {
    return {
      name: 'terminalStateContract',
      pass: false,
      detail: 'FAILED requires an errorClass',
    };
  }

  return {
    name: 'terminalStateContract',
    pass: true,
    detail: `terminal status '${actual}' satisfies contract`,
  };
}

function checkVerificationConsistency(artifact: RunArtifact): HardContractResult {
  if (!artifact.verification) {
    return {
      name: 'verificationConsistency',
      pass: true,
      detail: 'no verification present; check skipped',
    };
  }
  const config = artifact.verifyConfig ?? DEFAULT_VERIFY_CONFIG;
  const recomputed = computePassed(artifact.verification.claimVerifications, config);
  if (recomputed !== artifact.verification.passed) {
    return {
      name: 'verificationConsistency',
      pass: false,
      detail: `stored passed=${artifact.verification.passed} but recomputed=${recomputed}`,
    };
  }
  return {
    name: 'verificationConsistency',
    pass: true,
    detail: `passed=${recomputed} matches recomputation`,
  };
}

function checkClaimReferenceIntegrity(artifact: RunArtifact): HardContractResult {
  if (!artifact.brief || !artifact.claims) {
    return {
      name: 'claimReferenceIntegrity',
      pass: true,
      detail: 'no brief/claims present; check skipped',
    };
  }
  const claimIds = new Set(artifact.claims.map((c) => c.id));
  const unknown = new Set<string>();
  for (const section of artifact.brief.sections) {
    for (const cid of section.claimIds) {
      if (!claimIds.has(cid)) unknown.add(cid);
    }
  }
  if (unknown.size > 0) {
    return {
      name: 'claimReferenceIntegrity',
      pass: false,
      detail: `unknown claim references: ${[...unknown].join(',')}`,
    };
  }
  return {
    name: 'claimReferenceIntegrity',
    pass: true,
    detail: 'all section claim references resolve',
  };
}

function checkClaimSourceIntegrity(artifact: RunArtifact): HardContractResult {
  if (!artifact.claims || !artifact.sources) {
    return {
      name: 'claimSourceIntegrity',
      pass: true,
      detail: 'no claims/sources present; check skipped',
    };
  }
  const sourceIds = new Set(artifact.sources.map((s) => s.sourceId));
  const unknown = new Set<string>();
  for (const claim of artifact.claims) {
    for (const sid of claim.sourceIds) {
      if (!sourceIds.has(sid)) unknown.add(sid);
    }
  }
  if (unknown.size > 0) {
    return {
      name: 'claimSourceIntegrity',
      pass: false,
      detail: `unknown source references: ${[...unknown].join(',')}`,
    };
  }
  return {
    name: 'claimSourceIntegrity',
    pass: true,
    detail: 'all claim source references resolve',
  };
}

function checkVerificationClaimIntegrity(artifact: RunArtifact): HardContractResult {
  if (!artifact.verification || !artifact.claims) {
    return {
      name: 'verificationClaimIntegrity',
      pass: true,
      detail: 'no verification/claims present; check skipped',
    };
  }
  const claimIds = new Set(artifact.claims.map((c) => c.id));
  const seen = new Set<string>();
  for (const v of artifact.verification.claimVerifications) {
    if (!claimIds.has(v.claimId)) {
      return {
        name: 'verificationClaimIntegrity',
        pass: false,
        detail: `verification references unknown claim: ${v.claimId}`,
      };
    }
    if (seen.has(v.claimId)) {
      return {
        name: 'verificationClaimIntegrity',
        pass: false,
        detail: `duplicate verification claim: ${v.claimId}`,
      };
    }
    seen.add(v.claimId);
  }
  return {
    name: 'verificationClaimIntegrity',
    pass: true,
    detail: 'all verification claim references resolve, no duplicates',
  };
}

function collectSignals(artifact: RunArtifact): SignalResult[] {
  const signals: SignalResult[] = [];
  if (Array.isArray(artifact.claims)) {
    signals.push({ name: 'claimCount', value: artifact.claims.length, unit: 'count' });
  }
  if (Array.isArray(artifact.sources)) {
    signals.push({ name: 'sourceCount', value: artifact.sources.length, unit: 'count' });
  }
  if (artifact.verification) {
    signals.push({
      name: 'verificationCount',
      value: artifact.verification.claimVerifications.length,
      unit: 'count',
    });
  }
  return signals;
}

export function evaluate(
  caseDef: CaseDefinition,
  artifact: RunArtifact
): EvaluationResult {
  const hardContractResults: HardContractResult[] = [
    checkSchemaShapeValid(artifact),
    checkTerminalState(caseDef, artifact),
    checkVerificationConsistency(artifact),
    checkClaimReferenceIntegrity(artifact),
    checkClaimSourceIntegrity(artifact),
    checkVerificationClaimIntegrity(artifact),
  ];

  const signalResults = collectSignals(artifact);
  const overallHardPass = hardContractResults.every((r) => r.pass);

  return {
    caseId: caseDef.caseId,
    caseVersion: caseDef.caseVersion,
    evaluatorVersion: EVALUATOR_VERSION,
    hardContractResults,
    signalResults,
    overallHardPass,
  };
}
