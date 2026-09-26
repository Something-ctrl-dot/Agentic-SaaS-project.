import { randomUUID } from 'node:crypto';

/**
 * Phase 3.18: X-Request-ID resolution.
 *
 * Contract:
 *   - Accept only [A-Za-z0-9_-]{1,128}
 *   - Invalid or oversized client-supplied values are discarded and
 *     replaced with a fresh cryptographically random UUID
 *   - Absent input generates a fresh UUID
 *   - The effective ID is what gets echoed back and logged; never the
 *     raw untrusted string
 *
 * The same effective ID is used throughout a request lifecycle.
 */

const HEADER = 'x-request-id';
const VALID_RE = /^[A-Za-z0-9_-]{1,128}$/;

export const REQUEST_ID_HEADER = HEADER;

export interface ResolvedRequestId {
  id: string;
  fromClient: boolean;
  replacedInvalid: boolean;
}

export function resolveRequestId(rawHeaderValue: string | null | undefined): ResolvedRequestId {
  if (typeof rawHeaderValue === 'string' && rawHeaderValue.length > 0) {
    if (VALID_RE.test(rawHeaderValue)) {
      return { id: rawHeaderValue, fromClient: true, replacedInvalid: false };
    }
    return { id: randomUUID(), fromClient: false, replacedInvalid: true };
  }
  return { id: randomUUID(), fromClient: false, replacedInvalid: false };
}
