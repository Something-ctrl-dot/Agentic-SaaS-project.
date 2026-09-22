import { Browser, BrowserContext, chromium } from 'playwright';
import { EgressProxy } from './egressProxy';

/**
 * Bounded browser pool for FetchPageTool.
 *
 * - Lazy singleton Chromium instance (one process reused)
 * - Per-call isolated BrowserContext (fresh cookies, no cache)
 * - Hard limit on concurrent contexts
 * - Idle auto-shutdown after configurable timeout
 *
 * Phase 3.16: Chromium is always launched behind an in-process EgressProxy
 * (127.0.0.1, ephemeral port) that performs SSRF-aware destination validation
 * and connects only to validated IPs. Failure to start the proxy fails the
 * pool by default. Non-production debugging can set FETCH_ALLOW_DIRECT_EGRESS
 * to run Chromium without the proxy; this is refused in NODE_ENV=production.
 */

const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;

export interface BrowserPoolConfig {
  maxConcurrent?: number;
  idleTimeoutMs?: number;
  /** Force direct egress (no proxy). Overrides env. Refused in production. */
  allowDirectEgress?: boolean;
}

export class BrowserPool {
  private browser: Browser | null = null;
  private browserPromise: Promise<Browser> | null = null;
  private proxy: EgressProxy | null = null;
  private activeContexts = 0;
  private readonly maxConcurrent: number;
  private readonly idleTimeoutMs: number;
  private readonly allowDirectEgressOverride: boolean | undefined;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly waiters: Array<() => void> = [];

  constructor(config: BrowserPoolConfig = {}) {
    this.maxConcurrent = config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    this.idleTimeoutMs = config.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.allowDirectEgressOverride = config.allowDirectEgress;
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

  private shouldAllowDirectEgress(): boolean {
    if (process.env.NODE_ENV === 'production') return false;
    if (this.allowDirectEgressOverride !== undefined) {
      return this.allowDirectEgressOverride;
    }
    return process.env.FETCH_ALLOW_DIRECT_EGRESS === 'true';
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
      let proxyServer: string | undefined;
      let proxyInstance: EgressProxy | null = null;

      if (!this.shouldAllowDirectEgress()) {
        proxyInstance = new EgressProxy();
        const { host, port } = await proxyInstance.start();
        proxyServer = `http://${host}:${port}`;
        this.proxy = proxyInstance;
      } else {
        console.warn(
          '[browserPool] FETCH_ALLOW_DIRECT_EGRESS=true: launching Chromium WITHOUT the egress proxy. ' +
            'This bypasses Phase 3.16 network-level destination validation. ' +
            'Never enable in production.'
        );
      }

      let browser: Browser;
      try {
        browser = await chromium.launch({
          headless: true,
          args: [
            '--disable-dev-shm-usage',
            // Force loopback targets to ALSO go through the proxy (default
            // Chromium behavior bypasses the proxy for loopback, which would
            // let a rebind attack reach 127.0.0.1 without proxy validation).
            '--proxy-bypass-list=<-loopback>',
          ],
          ...(proxyServer ? { proxy: { server: proxyServer } } : {}),
        });
      } catch (err) {
        // Fail closed: if we can't launch Chromium behind the proxy, don't
        // leave the proxy running.
        if (proxyInstance) {
          try { await proxyInstance.stop(); } catch { /* ignore */ }
          this.proxy = null;
        }
        throw err;
      }

      this.browser = browser;
      browser.on('disconnected', () => {
        this.browser = null;
        this.browserPromise = null;
        const p = this.proxy;
        this.proxy = null;
        if (p) {
          void p.stop().catch(() => { /* ignore */ });
        }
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
    const p = this.proxy;
    this.proxy = null;
    if (p) {
      try {
        await p.stop();
      } catch {
        // ignore
      }
    }
  }
}
