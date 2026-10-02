import type { LeadRouteStatus, QualifyConfig } from './types';
import { QualifyError } from './types';

/**
 * Approved PROTOTYPE defaults for V2-B. These are configuration values
 * chosen for the prototype, not business truth discovered from the repo.
 * Endpoints are configurable per call.
 */
export const DEFAULT_QUALIFY_CONFIG: QualifyConfig = {
  lowerBound: 40,
  upperBound: 75,
};

export function mergeQualifyConfig(partial?: Partial<QualifyConfig>): QualifyConfig {
  const merged: QualifyConfig = {
    lowerBound: partial?.lowerBound ?? DEFAULT_QUALIFY_CONFIG.lowerBound,
    upperBound: partial?.upperBound ?? DEFAULT_QUALIFY_CONFIG.upperBound,
  };
  if (!Number.isInteger(merged.lowerBound) || !Number.isInteger(merged.upperBound)) {
    throw new QualifyError('INVALID_INPUT', 'QualifyConfig bounds must be integers');
  }
  if (merged.lowerBound < 0 || merged.upperBound > 100) {
    throw new QualifyError('INVALID_INPUT', 'QualifyConfig bounds must be within 0..100');
  }
  if (merged.lowerBound >= merged.upperBound) {
    throw new QualifyError(
      'INVALID_INPUT',
      'QualifyConfig lowerBound must be strictly less than upperBound'
    );
  }
  return merged;
}

/**
 * Pure deterministic router.
 * Exact ties at EITHER bound resolve to 'review' (safer human-review path).
 * The LLM's rationale text has no influence here.
 */
export function routeLead(
  score: number,
  config: QualifyConfig = DEFAULT_QUALIFY_CONFIG
): LeadRouteStatus {
  if (score < config.lowerBound) return 'rejected';
  if (score > config.upperBound) return 'qualified';
  return 'review';
}
