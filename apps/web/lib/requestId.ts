import { REQUEST_ID_HEADER } from '@agentic/observability';

/**
 * Phase 3.18: attach the effective X-Request-ID to an outgoing response.
 *
 * Response headers are immutable once a Response is constructed, so we
 * clone the body/status/statusText and add the header. This is the only
 * correlation change routes make — all existing response payloads,
 * statuses, and headers are preserved.
 */
export function withRequestIdHeader(res: Response, id: string): Response {
  const headers = new Headers(res.headers);
  headers.set(REQUEST_ID_HEADER, id);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}
