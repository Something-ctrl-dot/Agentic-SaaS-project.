import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { ToolDefinition, ToolExecutionContext } from '../types';
import { ToolError } from '../types';
import { validateUrlForFetch } from './ssrf';
import { BrowserPool } from './browserPool';
import type { FetchPageInput, FetchPageOutput } from './types';

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_NAV_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 2_000_000;
const DEFAULT_MAX_TEXT_CHARS = 100_000;
const DEFAULT_MAX_REDIRECTS = 5;

export const fetchPageInputSchema = z.object({
  url: z.string().min(1, 'url is required').max(2000, 'url too long'),
});

export interface FetchPageToolConfig {
  browserPool?: BrowserPool;
  timeoutMs?: number;
  navTimeoutMs?: number;
  maxBytes?: number;
  maxTextChars?: number;
  maxRedirects?: number;
}

function normalizeText(input: string): string {
  return input
    .replace(/[ \t]+/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function createFetchPageTool(
  config: FetchPageToolConfig = {}
): ToolDefinition<FetchPageInput, FetchPageOutput> {
  const pool = config.browserPool ?? new BrowserPool();
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const navTimeoutMs = config.navTimeoutMs ?? DEFAULT_NAV_TIMEOUT_MS;
  const maxBytes = config.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxTextChars = config.maxTextChars ?? DEFAULT_MAX_TEXT_CHARS;
  const maxRedirects = config.maxRedirects ?? DEFAULT_MAX_REDIRECTS;

  return {
    name: 'fetchPage',
    description:
      'Fetch a web page URL and return normalized text, title, HTTP status, and content hash. Rejects non-http(s) schemes and private/reserved IPs.',
    inputSchema: fetchPageInputSchema,

    async execute(
      input: FetchPageInput,
      _context: ToolExecutionContext
    ): Promise<FetchPageOutput> {
      const pre = await validateUrlForFetch(input.url);
      if (!pre.allowed) {
        throw new ToolError(
          'INVALID_INPUT',
          `URL rejected: ${pre.reason ?? 'unknown reason'}`
        );
      }

      const deadline = Date.now() + timeoutMs;

      return pool.withContext(async (browserContext) => {
        let navigationCount = 0;
        let blockReject: ((err: Error) => void) | null = null;

        // Promise that rejects the moment we detect a blocked navigation,
        // so page.goto() can be raced against it and fail fast (instead of
        // hanging until nav timeout when a redirect target is aborted).
        const blockPromise = new Promise<never>((_, reject) => {
          blockReject = reject;
        });

        const triggerBlock = (reason: string): void => {
          if (blockReject) {
            const reject = blockReject;
            blockReject = null; // prevent double-reject
            reject(
              new ToolError('INVALID_INPUT', `Navigation blocked: ${reason}`)
            );
          }
        };

        await browserContext.route('**/*', async (route) => {
          const requestUrl = route.request().url();
          const resourceType = route.request().resourceType();
          const isDocument = resourceType === 'document';
          try {
            const check = await validateUrlForFetch(requestUrl);
            if (!check.allowed) {
              const reason = check.reason ?? 'URL blocked by SSRF policy';
              if (isDocument) {
                triggerBlock(reason);
              }
              // Fulfill with a synthetic 403 so Chromium never attempts the
              // network request. abort() alone can leave the navigation in a
              // pending state that hangs until the nav timeout.
              try {
                await route.fulfill({
                  status: 403,
                  contentType: 'text/plain',
                  body: `Blocked by SSRF policy: ${reason}`,
                });
              } catch {
                /* ignore */
              }
              return;
            }
            if (isDocument) {
              navigationCount += 1;
              if (navigationCount > maxRedirects + 1) {
                const reason = `exceeded max redirects (${maxRedirects})`;
                triggerBlock(reason);
                try {
                  await route.fulfill({
                    status: 403,
                    contentType: 'text/plain',
                    body: reason,
                  });
                } catch {
                  /* ignore */
                }
                return;
              }
            }
            await route.continue();
          } catch {
            try {
              await route.fulfill({ status: 500, body: 'route error' });
            } catch {
              /* ignore */
            }
          }
        });

        const page = await browserContext.newPage();
        page.setDefaultNavigationTimeout(navTimeoutMs);
        page.setDefaultTimeout(navTimeoutMs);

        let response;
        try {
          response = await Promise.race([
            page.goto(input.url, {
              waitUntil: 'domcontentloaded',
              timeout: navTimeoutMs,
            }),
            blockPromise,
          ]);
        } catch (err) {
          if (err instanceof ToolError) {
            throw err;
          }
          const msg = err instanceof Error ? err.message : String(err);
          if (/timeout/i.test(msg)) {
            throw new ToolError(
              'TIMEOUT',
              `Navigation timed out after ${navTimeoutMs}ms`,
              err
            );
          }
          throw new ToolError('EXECUTION_FAILED', `Navigation failed: ${msg}`, err);
        }

        if (Date.now() > deadline) {
          throw new ToolError('TIMEOUT', 'Overall fetch timeout exceeded');
        }

        const httpStatus = response ? response.status() : 0;

        if (response) {
          const headers = response.headers();
          const contentLengthHeader = headers['content-length'];
          if (contentLengthHeader) {
            const bytes = Number.parseInt(contentLengthHeader, 10);
            if (Number.isFinite(bytes) && bytes > maxBytes) {
              throw new ToolError(
                'EXECUTION_FAILED',
                `Response content-length ${bytes} exceeds limit ${maxBytes}`
              );
            }
          }
        }

        const finalUrl = page.url();

        const post = await validateUrlForFetch(finalUrl);
        if (!post.allowed) {
          throw new ToolError(
            'INVALID_INPUT',
            `Final URL rejected after redirect: ${post.reason ?? 'unknown reason'}`
          );
        }

        // Browser-side script. Runs inside Chromium, so `document` etc. are valid
        // at runtime. We pass it as a string to avoid pulling DOM lib types into
        // the worker's TypeScript compilation.
        const extractScript = `(() => {
          const title = (globalThis.document && globalThis.document.title) || '';
          const body = globalThis.document ? globalThis.document.body : null;
          const text = body && typeof body.innerText === 'string' ? body.innerText : '';
          return { title: String(title), text: String(text) };
        })()`;

        const extracted = (await page.evaluate(extractScript)) as {
          title: string;
          text: string;
        };

        const normalized = normalizeText(extracted.text);
        const truncated = normalized.slice(0, maxTextChars);
        const contentHash = createHash('sha256').update(truncated).digest('hex');

        return {
          url: input.url,
          finalUrl,
          title: extracted.title,
          text: truncated,
          httpStatus,
          contentHash,
          retrievedAt: new Date().toISOString(),
        };
      });
    },
  };
}
