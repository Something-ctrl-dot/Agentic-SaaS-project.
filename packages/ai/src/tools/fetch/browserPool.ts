import { Browser, BrowserContext, chromium } from 'playwright';

/**
 * Bounded browser pool for FetchPageTool.
 *
 * - Lazy singleton Chromium instance (one process reused)
 * - Per-call isolated BrowserContext (fresh cookies, no cache)
 * - Hard limit on concurrent contexts
 * - Idle auto-shutdown after configurable timeout
 */

const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

export interface BrowserPoolConfig {
  maxConcurrent?: number;
  idleTimeoutMs?: number;
}

export class BrowserPool {
  private browser: Browser | null = null;
  private browserPromise: Promise<Browser> | null = null;
  private activeContexts = 0;
  private readonly maxConcurrent: number;
  private readonly idleTimeoutMs: number;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly waiters: Array<() => void> = [];

  constructor(config: BrowserPoolConfig = {}) {
    this.maxConcurrent = config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    this.idleTimeoutMs = config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  }

  private async acquireSlot(): Promise<void> {
    if (this.activeContexts < this.maxConcurrent) {
      this.activeContexts += 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.activeContexts += 1;
  }

  private releaseSlot(): void {
    this.activeContexts -= 1;
    const next = this.waiters.shift();
    if (next) next();
  }

  private async ensureBrowser(): Promise<Browser> {
    if (this.browser) {
      this.cancelIdleTimer();
      return this.browser;
    }
    if (this.browserPromise) {
      return this.browserPromise;
    }

    this.browserPromise = (async () => {
      const browser = await chromium.launch({
        headless: true,
        args: ['--disable-dev-shm-usage'],
      });
      this.browser = browser;
      browser.on('disconnected', () => {
        this.browser = null;
        this.browserPromise = null;
      });
      return browser;
    })();

    return this.browserPromise;
  }

  private scheduleIdleShutdown(): void {
    this.cancelIdleTimer();
    if (this.activeContexts > 0) return;
    if (!this.browser) return;
    this.idleTimer = setTimeout(() => {
      void this.shutdown();
    }, this.idleTimeoutMs);
    if (typeof this.idleTimer.unref === 'function') {
      this.idleTimer.unref();
    }
  }

  private cancelIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  async withContext<T>(fn: (context: BrowserContext) => Promise<T>): Promise<T> {
    await this.acquireSlot();
    let context: BrowserContext | null = null;
    try {
      const browser = await this.ensureBrowser();
      context = await browser.newContext({
        acceptDownloads: false,
        javaScriptEnabled: true,
        ignoreHTTPSErrors: false,
      });
      return await fn(context);
    } finally {
      if (context) {
        try {
          await context.close();
        } catch {
          // ignore cleanup errors
        }
      }
      this.releaseSlot();
      this.scheduleIdleShutdown();
    }
  }

  async shutdown(): Promise<void> {
    this.cancelIdleTimer();
    const b = this.browser;
    this.browser = null;
    this.browserPromise = null;
    if (b) {
      try {
        await b.close();
      } catch {
        // ignore
      }
    }
  }
}
