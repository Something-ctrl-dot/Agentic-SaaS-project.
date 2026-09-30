/**
 * Phase 3.30 — offline regression for SSRF URL validation.
 *
 * Tests the pure SSRF helpers plus only the pre-DNS rejection paths of
 * `validateUrlForFetch`. No DNS, no network, no DB, no Temporal, no
 * Next.js runtime, no LLM provider, no credentials, no filesystem I/O.
 *
 * The valid-public-URL path of `validateUrlForFetch` — which invokes
 * `resolveHostname` → `node:dns.lookup` — is deliberately NOT exercised
 * here, since that path is not offline-safe.
 *
 * Run (from apps/worker):
 *   npx ts-node --transpile-only src/scripts/test-ssrf-validation.ts
 *
 * Exit codes: 0 on all pass, 1 on any failure.
 */

import {
  isLocalhostName,
  isObfuscatedIp,
  isIpBlocked,
  parseAndValidateUrl,
  validateUrlForFetch,
} from '@agentic/ai';

interface Result {
  name: string;
  pass: boolean;
  detail: string;
}

const results: Result[] = [];

function record(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
}

async function main(): Promise<void> {
  console.log('[SSRF] Phase 3.30 SSRF URL validation tests');

  // ---- isLocalhostName — 4 tests -------------------------------------------
  {
    const r = isLocalhostName('localhost');
    record('1. isLocalhostName(localhost) -> true', r === true, 'r=' + r);
  }
  {
    const r = isLocalhostName('LOCALHOST');
    record('2. isLocalhostName(LOCALHOST) -> true (case-insensitive)', r === true, 'r=' + r);
  }
  {
    const r = isLocalhostName('foo.localhost');
    record('3. isLocalhostName(foo.localhost) -> true (suffix)', r === true, 'r=' + r);
  }
  {
    const r = isLocalhostName('example.com');
    record('4. isLocalhostName(example.com) -> false', r === false, 'r=' + r);
  }

  // ---- isObfuscatedIp — 5 tests --------------------------------------------
  {
    const r = isObfuscatedIp('2130706433');
    record('5. isObfuscatedIp(2130706433) -> true (decimal)', r === true, 'r=' + r);
  }
  {
    const r = isObfuscatedIp('0x7f000001');
    record('6. isObfuscatedIp(0x7f000001) -> true (hex)', r === true, 'r=' + r);
  }
  {
    const r = isObfuscatedIp('0177.0.0.1');
    record('7. isObfuscatedIp(0177.0.0.1) -> true (octal-leading)', r === true, 'r=' + r);
  }
  {
    const r = isObfuscatedIp('127.1');
    record('8. isObfuscatedIp(127.1) -> true (fewer than 4 parts)', r === true, 'r=' + r);
  }
  {
    const r = isObfuscatedIp('example.com');
    record('9. isObfuscatedIp(example.com) -> false', r === false, 'r=' + r);
  }

  // ---- isIpBlocked — 8 tests -----------------------------------------------
  {
    const r = isIpBlocked('127.0.0.1');
    record('10. isIpBlocked(127.0.0.1) -> true (loopback)', r === true, 'r=' + r);
  }
  {
    const r = isIpBlocked('10.0.0.1');
    record('11. isIpBlocked(10.0.0.1) -> true (RFC1918)', r === true, 'r=' + r);
  }
  {
    const r = isIpBlocked('192.168.1.1');
    record('12. isIpBlocked(192.168.1.1) -> true (private)', r === true, 'r=' + r);
  }
  {
    const r = isIpBlocked('172.16.0.1');
    record('13. isIpBlocked(172.16.0.1) -> true (private)', r === true, 'r=' + r);
  }
  {
    const r = isIpBlocked('169.254.169.254');
    record('14. isIpBlocked(169.254.169.254) -> true (link-local / metadata)', r === true, 'r=' + r);
  }
  {
    const r = isIpBlocked('8.8.8.8');
    record('15. isIpBlocked(8.8.8.8) -> false (public IPv4)', r === false, 'r=' + r);
  }
  {
    const r = isIpBlocked('::1');
    record('16. isIpBlocked(::1) -> true (IPv6 loopback)', r === true, 'r=' + r);
  }
  {
    const r = isIpBlocked('::ffff:127.0.0.1');
    record('17. isIpBlocked(::ffff:127.0.0.1) -> true (IPv4-mapped)', r === true, 'r=' + r);
  }

  // ---- parseAndValidateUrl — 7 tests ---------------------------------------
  {
    const r = parseAndValidateUrl('');
    const ok = r.url === null && typeof r.reason === 'string' && r.reason.includes('non-empty');
    record('18. parseAndValidateUrl(empty) -> null + non-empty reason', ok, 'url=' + r.url + ' reason="' + r.reason + '"');
  }
  {
    const r = parseAndValidateUrl('not a url');
    const ok = r.url === null && r.reason === 'invalid URL';
    record('19. parseAndValidateUrl(not a url) -> null + "invalid URL"', ok, 'url=' + r.url + ' reason="' + r.reason + '"');
  }
  {
    const r = parseAndValidateUrl('file:///etc/passwd');
    const ok = typeof r.reason === 'string' && r.reason.includes('file:');
    record('20. parseAndValidateUrl(file:///etc/passwd) -> reason mentions file:', ok, 'reason="' + r.reason + '"');
  }
  {
    const r = parseAndValidateUrl('ftp://example.com');
    const ok = typeof r.reason === 'string' && r.reason.includes('ftp:');
    record('21. parseAndValidateUrl(ftp://example.com) -> reason mentions ftp:', ok, 'reason="' + r.reason + '"');
  }
  {
    const r = parseAndValidateUrl('javascript:alert(1)');
    const ok = typeof r.reason === 'string' && r.reason.includes('javascript:');
    record('22. parseAndValidateUrl(javascript:alert(1)) -> reason mentions javascript:', ok, 'reason="' + r.reason + '"');
  }
  {
    const r = parseAndValidateUrl('http://localhost/');
    const ok = typeof r.reason === 'string' && r.reason.includes('localhost');
    record('23. parseAndValidateUrl(http://localhost/) -> reason mentions localhost', ok, 'reason="' + r.reason + '"');
  }
  {
    const r = parseAndValidateUrl('http://127.0.0.1/');
    const ok = typeof r.reason === 'string' && r.reason.includes('blocked');
    record('24. parseAndValidateUrl(http://127.0.0.1/) -> reason mentions blocked', ok, 'reason="' + r.reason + '"');
  }

  // ---- validateUrlForFetch — 6 pre-DNS rejection tests ---------------------
  {
    const r = await validateUrlForFetch('file:///etc/passwd');
    record('25. validateUrlForFetch(file:///etc/passwd) -> allowed=false', r.allowed === false, 'allowed=' + r.allowed + ' reason="' + r.reason + '"');
  }
  {
    const r = await validateUrlForFetch('http://localhost/');
    record('26. validateUrlForFetch(http://localhost/) -> allowed=false', r.allowed === false, 'allowed=' + r.allowed + ' reason="' + r.reason + '"');
  }
  {
    const r = await validateUrlForFetch('http://127.0.0.1/');
    record('27. validateUrlForFetch(http://127.0.0.1/) -> allowed=false', r.allowed === false, 'allowed=' + r.allowed + ' reason="' + r.reason + '"');
  }
  {
    const r = await validateUrlForFetch('http://169.254.169.254/');
    record('28. validateUrlForFetch(http://169.254.169.254/) -> allowed=false', r.allowed === false, 'allowed=' + r.allowed + ' reason="' + r.reason + '"');
  }
  {
    const r = await validateUrlForFetch('http://2130706433/');
    record('29. validateUrlForFetch(http://2130706433/) -> allowed=false', r.allowed === false, 'allowed=' + r.allowed + ' reason="' + r.reason + '"');
  }
  {
    const r = await validateUrlForFetch('');
    record('30. validateUrlForFetch(empty) -> allowed=false', r.allowed === false, 'allowed=' + r.allowed + ' reason="' + r.reason + '"');
  }

  // ---- Report ---------------------------------------------------------------
  console.log('');
  console.log('[SSRF] Results:');
  let all = true;
  let passed = 0;
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log('  [' + mark + '] ' + r.name + ': ' + r.detail);
    if (r.pass) passed++;
    else all = false;
  }
  console.log('');
  console.log('[SSRF] ' + passed + '/' + results.length + ' passed');

  if (results.length !== 30) {
    console.log('[SSRF] EXPECTED 30 TESTS, GOT ' + results.length);
    process.exit(1);
  }
  if (!all) {
    console.log('[SSRF] SOME TESTS FAILED');
    process.exit(1);
  }
  console.log('[SSRF] All tests passed');
}

main().catch((err) => {
  console.error('[SSRF] FATAL', err);
  process.exit(1);
});
