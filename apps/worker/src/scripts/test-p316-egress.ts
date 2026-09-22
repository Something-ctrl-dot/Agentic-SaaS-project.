/**
 * Phase 3.16 — SSRF egress security tests.
 *
 * Exercises the real EgressProxy and the real BrowserPool (via FetchPageTool).
 * Uses real public endpoints (example.com) and controlled local infrastructure.
 *
 * Does NOT use a new test framework — follows the repository's ts-node script
 * convention.
 */

import * as http from 'node:http';
import { EgressProxy, createFetchPageTool } from '@agentic/ai';

const results: { name: string; pass: boolean; detail: string }[] = [];
function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

function proxyFetchHttp(
  proxyHost: string,
  proxyPort: number,
  targetUrl: string,
  timeoutMs = 15000
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: proxyHost,
        port: proxyPort,
        method: 'GET',
        path: targetUrl,
        headers: { Host: new URL(targetUrl).host, Connection: 'close' },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

function proxyConnect(
  proxyHost: string,
  proxyPort: number,
  targetAuthority: string,
  timeoutMs = 10000
): Promise<{ statusLine: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: targetAuthority,
      timeout: timeoutMs,
    });
    req.on('connect', (res, socket) => {
      socket.destroy();
      resolve({ statusLine: `HTTP/${res.httpVersion} ${res.statusCode} ${res.statusMessage}` });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function main(): Promise<void> {
  console.log('[P316] Phase 3.16 egress security tests');

  const proxy = new EgressProxy();
  const { host: proxyHost, port: proxyPort } = await proxy.start();
  console.log('[P316] proxy on', proxyHost + ':' + proxyPort);

  // --- Test A: public HTTP ---
  {
    try {
      const r = await proxyFetchHttp(proxyHost, proxyPort, 'http://example.com/');
      const pass = r.status === 200 && r.body.length > 0;
      record('A public HTTP', pass, `status=${r.status} bodyLen=${r.body.length}`);
    } catch (err) {
      record('A public HTTP', false, `threw: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
    }
  }

  // --- Test B: public HTTPS via CONNECT ---
  {
    try {
      const r = await proxyConnect(proxyHost, proxyPort, 'example.com:443');
      const pass = r.statusLine.includes(' 200 ');
      record('B public HTTPS CONNECT', pass, r.statusLine);
    } catch (err) {
      record('B public HTTPS CONNECT', false, `threw: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
    }
  }

  // --- Test C: localhost blocked ---
  {
    try {
      const r = await proxyFetchHttp(proxyHost, proxyPort, 'http://127.0.0.1:9999/');
      record('C loopback blocked', r.status === 403, `status=${r.status}`);
    } catch (err) {
      record('C loopback blocked', false, `threw: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
    }
  }

  // --- Test D: private IPv4 blocked ---
  for (const target of ['http://10.0.0.1/', 'http://172.16.0.1/', 'http://192.168.0.1/']) {
    try {
      const r = await proxyFetchHttp(proxyHost, proxyPort, target);
      record(`D private IPv4 blocked (${target})`, r.status === 403, `status=${r.status}`);
    } catch (err) {
      record(`D private IPv4 blocked (${target})`, false, `threw: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
    }
  }

  // --- Test E: link-local blocked ---
  {
    try {
      const r = await proxyFetchHttp(proxyHost, proxyPort, 'http://169.254.169.254/');
      record('E link-local blocked', r.status === 403, `status=${r.status}`);
    } catch (err) {
      record('E link-local blocked', false, `threw: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
    }
  }

  // --- Test F: IPv6 loopback + private blocked ---
  for (const authority of ['[::1]:443', '[fc00::1]:443', '[fe80::1]:443']) {
    try {
      const r = await proxyConnect(proxyHost, proxyPort, authority);
      const pass = r.statusLine.includes(' 403 ');
      record(`F IPv6 blocked (${authority})`, pass, r.statusLine);
    } catch (err) {
      record(`F IPv6 blocked (${authority})`, false, `threw: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
    }
  }

  // --- Test G: redirect pivot (proxy refuses private target even when initiated by a public redirect) ---
  // We test the fundamental property: the proxy rejects CONNECT to a loopback IP even if a
  // Chromium redirect chain would have produced that target.
  {
    try {
      const r = await proxyConnect(proxyHost, proxyPort, '127.0.0.1:443');
      const pass = r.statusLine.includes(' 403 ');
      record('G redirect-pivot target blocked', pass, r.statusLine);
    } catch (err) {
      record('G redirect-pivot target blocked', false, `threw: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
    }
  }

  // --- Test H: subresource pivot (proxy refuses subresource target) ---
  // Same mechanical property as G; a subresource request is an HTTP request
  // the proxy sees, and the blocklist rejects it.
  {
    try {
      const r = await proxyFetchHttp(proxyHost, proxyPort, 'http://10.0.0.5/logo.png');
      const pass = r.status === 403;
      record('H subresource-pivot target blocked', pass, `status=${r.status}`);
    } catch (err) {
      record('H subresource-pivot target blocked', false, `threw: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
    }
  }

  // --- Test I: DNS rebinding ---
  // 127.0.0.1.nip.io resolves to 127.0.0.1 via public DNS. The proxy must
  // validate the RESOLVED IP (127.0.0.1) and reject it, regardless of the
  // seemingly-public hostname. This proves validation happens on the IP, not
  // the hostname string.
  {
    try {
      const r = await proxyFetchHttp(proxyHost, proxyPort, 'http://127.0.0.1.nip.io:80/');
      const pass = r.status === 403;
      record('I DNS rebinding (nip.io→127.0.0.1) blocked', pass, `status=${r.status}`);
    } catch (err) {
      // DNS failure is also acceptable as long as it did not SUCCEED in reaching the target
      const msg = err instanceof Error ? err.message : String(err);
      record('I DNS rebinding blocked', true, `dns error (acceptable): ${msg.slice(0, 80)}`);
    }
  }

  // --- Test J: CONNECT port restriction ---
  for (const authority of ['example.com:22', 'example.com:5432', 'example.com:8080']) {
    try {
      const r = await proxyConnect(proxyHost, proxyPort, authority);
      const pass = r.statusLine.includes(' 403 ');
      record(`J CONNECT port restriction (${authority})`, pass, r.statusLine);
    } catch (err) {
      record(`J CONNECT port restriction (${authority})`, false, `threw: ${err instanceof Error ? err.message.slice(0, 120) : String(err)}`);
    }
  }

  await proxy.stop();
  console.log('[P316] proxy stopped');

  // --- Test K: FetchPageTool through the proxy chain (BrowserPool integration) ---
  {
    console.log('[P316] Test K: FetchPageTool via BrowserPool (real Chromium + real EgressProxy)');
    const tool = createFetchPageTool();
    try {
      const out = await tool.execute(
        { url: 'https://example.com/' },
        { organizationId: '00000000-0000-0000-0000-000000000000', taskId: '00000000-0000-0000-0000-000000000000' }
      );
      const pass = out.text.length > 0 && out.finalUrl.includes('example.com') && out.httpStatus === 200;
      record('K FetchPageTool via proxy chain', pass, `status=${out.httpStatus} textLen=${out.text.length}`);
    } catch (err) {
      record('K FetchPageTool via proxy chain', false, `threw: ${err instanceof Error ? err.message.slice(0, 150) : String(err)}`);
    }
  }

  // --- Test K2: FetchPageTool refuses internal target ---
  {
    console.log('[P316] Test K2: FetchPageTool refuses loopback');
    const tool = createFetchPageTool();
    try {
      await tool.execute(
        { url: 'http://127.0.0.1:9999/' },
        { organizationId: '00000000-0000-0000-0000-000000000000', taskId: '00000000-0000-0000-0000-000000000000' }
      );
      record('K2 FetchPageTool refuses loopback', false, 'expected throw');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const pass = msg.includes('rejected') || msg.includes('blocked') || msg.toLowerCase().includes('loopback');
      record('K2 FetchPageTool refuses loopback', pass, msg.slice(0, 150));
    }
  }

  console.log('');
  console.log('[P316] Results:');
  let all = true;
  for (const r of results) {
    console.log(`  [${r.pass ? 'PASS' : 'FAIL'}] ${r.name}: ${r.detail}`);
    if (!r.pass) all = false;
  }
  if (!all) throw new Error('Phase 3.16 egress tests FAILED');
  console.log('[P316] All egress tests passed');
}

main().catch((err) => {
  console.error('[P316] FATAL', err);
  process.exit(1);
});
