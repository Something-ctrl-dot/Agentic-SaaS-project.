import { createServer as createHttpServer, IncomingMessage, ServerResponse, request as httpRequest } from 'node:http';
import * as net from 'node:net';
import type { Duplex } from 'node:stream';
import { validateUrlForFetch, isIpBlocked } from './ssrf';

/**
 * Phase 3.16 — controlled egress proxy.
 *
 * Runs in-process, bound ONLY to 127.0.0.1 on an ephemeral port. Chromium is
 * configured (via BrowserPool) to route all HTTP/HTTPS traffic through this
 * proxy. The proxy:
 *
 *   - validates the destination using the existing SSRF primitives
 *   - resolves and validates EVERY returned IP
 *   - connects the outbound socket to the VALIDATED IP, never to the hostname
 *   - preserves the original hostname for Host header / SNI / TLS verification
 *
 * For HTTPS (CONNECT), the proxy does NOT terminate TLS — it just pipes bytes
 * between the browser and the validated destination IP.
 *
 * The critical property this enforces: a later DNS response cannot redirect
 * the outbound socket, because the socket targets an IP that was already
 * validated. This is the residual DNS-rebinding gap documented in ssrf.ts.
 *
 * Not an open proxy: CONNECT is restricted to ports 80/443, HTTP requests
 * must be absolute-form http(s) URLs, and all destinations must pass the
 * SSRF blocklist.
 */

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const ALLOWED_CONNECT_PORTS = new Set([80, 443]);
const MAX_INCOMING_CONNECTIONS = 200;

interface EgressProxyOptions {
  connectTimeoutMs?: number;
}

function log(level: 'info' | 'warn', msg: string, meta: Record<string, unknown>): void {
  const entry = { ts: new Date().toISOString(), level, component: 'egressProxy', msg, ...meta };
  const line = JSON.stringify(entry);
  if (level === 'warn') console.warn(line);
  else console.log(line);
}

export class EgressProxy {
  private server: ReturnType<typeof createHttpServer> | null = null;
  private readonly connectTimeoutMs: number;
  private boundHost = '127.0.0.1';
  private boundPort = 0;

  constructor(opts: EgressProxyOptions = {}) {
    this.connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  async start(): Promise<{ host: string; port: number }> {
    if (this.server) return { host: this.boundHost, port: this.boundPort };

    const server = createHttpServer();
    server.maxConnections = MAX_INCOMING_CONNECTIONS;

    server.on('request', (req, res) => {
      void this.handleHttp(req, res);
    });
    server.on('connect', (req, clientSocket, head) => {
      void this.handleConnect(req, clientSocket, head);
    });
    server.on('clientError', (_err, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => reject(err);
      server.once('error', onErr);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', onErr);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new Error('EgressProxy: failed to acquire ephemeral address');
    }
    this.server = server;
    this.boundHost = addr.address;
    this.boundPort = addr.port;
    log('info', 'egress proxy started', { host: addr.address, port: addr.port });
    return { host: addr.address, port: addr.port };
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (!s) return;
    await new Promise<void>((resolve) => {
      s.close(() => resolve());
      const anyS = s as unknown as { closeAllConnections?: () => void };
      if (typeof anyS.closeAllConnections === 'function') {
        anyS.closeAllConnections();
      }
    });
    log('info', 'egress proxy stopped', { host: this.boundHost, port: this.boundPort });
  }

  // ---------- HTTP ----------

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const target = req.url || '';
    if (!/^https?:\/\//i.test(target)) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Proxy requires absolute-form http(s) URL');
      return;
    }

    let validation: Awaited<ReturnType<typeof validateUrlForFetch>>;
    try {
      validation = await validateUrlForFetch(target);
    } catch (err) {
      log('warn', 'proxy deny', { reason: 'dns_error', target: redact(target) });
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden: destination could not be resolved');
      return;
    }

    if (!validation.allowed || !validation.parsedUrl) {
      log('warn', 'proxy deny', { reason: validation.reason ?? 'blocked', target: redact(target) });
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden: ' + (validation.reason ?? 'blocked'));
      return;
    }

    const url = validation.parsedUrl;
    if (url.protocol !== 'http:') {
      log('warn', 'proxy deny', { reason: 'non-http on plain request', host: url.hostname });
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden: use CONNECT for https');
      return;
    }

    const ips = validation.resolvedIps ?? [];
    const targetIp = ips.find((ip) => !isIpBlocked(ip));
    if (!targetIp) {
      log('warn', 'proxy deny', { reason: 'no allowed ip', host: url.hostname });
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    const port = url.port ? Number(url.port) : 80;
    const headers = { ...req.headers };
    headers.host = url.host;

    const proxyReq = httpRequest(
      {
        host: targetIp,          // connect to the validated IP
        port,
        method: req.method,
        path: url.pathname + url.search,
        headers,
        timeout: this.connectTimeoutMs,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );

    proxyReq.on('timeout', () => proxyReq.destroy(new Error('destination timeout')));
    proxyReq.on('error', (err) => {
      log('warn', 'proxy upstream error', { host: url.hostname, ip: targetIp, error: err.message });
      if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' });
      res.end('Bad Gateway');
    });

    log('info', 'proxy allow', { host: url.hostname, port, ip: targetIp, method: req.method });
    req.pipe(proxyReq);
  }

  // ---------- CONNECT (HTTPS) ----------

  private async handleConnect(
    req: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer
  ): Promise<void> {
    const authority = req.url || '';

    let hostname: string;
    let port: number;
    const v6 = /^\[([^\]]+)\]:(\d+)$/.exec(authority);
    if (v6) {
      hostname = v6[1];
      port = Number(v6[2]);
    } else {
      const v4 = /^([^\s:]+):(\d+)$/.exec(authority);
      if (!v4) {
        log('warn', 'proxy deny', { reason: 'malformed CONNECT authority' });
        clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
        return;
      }
      hostname = v4[1];
      port = Number(v4[2]);
    }

    if (!ALLOWED_CONNECT_PORTS.has(port)) {
      log('warn', 'proxy deny', { reason: 'disallowed CONNECT port', host: hostname, port });
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }

    // Validate via the same SSRF primitive. Bracketed IPv6 for URL parsing.
    const probeHost = hostname.includes(':') ? `[${hostname}]` : hostname;
    const probeUrl = `https://${probeHost}:${port}/`;

    let validation: Awaited<ReturnType<typeof validateUrlForFetch>>;
    try {
      validation = await validateUrlForFetch(probeUrl);
    } catch {
      log('warn', 'proxy deny', { reason: 'dns_error', host: hostname, port });
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }

    if (!validation.allowed) {
      log('warn', 'proxy deny', { reason: validation.reason ?? 'blocked', host: hostname, port });
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }

    const ips = validation.resolvedIps ?? [];
    const targetIp = ips.find((ip) => !isIpBlocked(ip));
    if (!targetIp) {
      log('warn', 'proxy deny', { reason: 'no allowed ip', host: hostname, port });
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }

    // Connect to the VALIDATED IP — never to the hostname.
    const upstream = net.connect({ host: targetIp, port, timeout: this.connectTimeoutMs });

    upstream.once('connect', () => {
      log('info', 'proxy allow', { host: hostname, port, ip: targetIp, method: 'CONNECT' });
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head && head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });

    upstream.once('timeout', () => {
      log('warn', 'proxy upstream timeout', { host: hostname, ip: targetIp, port });
      upstream.destroy();
      if (!clientSocket.destroyed) clientSocket.end('HTTP/1.1 504 Gateway Timeout\r\n\r\n');
    });

    upstream.once('error', (err) => {
      log('warn', 'proxy upstream error', { host: hostname, ip: targetIp, port, error: err.message });
      if (!clientSocket.destroyed) clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });

    clientSocket.once('error', () => upstream.destroy());
    clientSocket.once('close', () => upstream.destroy());
  }
}

// Truncate a target URL to just scheme + host for safe logging.
function redact(target: string): string {
  try {
    const u = new URL(target);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '<unparseable>';
  }
}
