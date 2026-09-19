import { promises as dns } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { ToolError } from '../types';

/**
 * SSRF protection for FetchPageTool.
 *
 * SECURITY LIMITATION:
 * DNS rebinding is a residual risk — this module resolves DNS once before
 * navigation, but Chromium performs its own DNS lookup. A malicious DNS
 * server returning a public IP on the first lookup and a private IP on the
 * second is not fully defeated here. A dedicated egress enforcement layer
 * is required for full mitigation.
 */

const blocklist = new BlockList();

// IPv4 blocked ranges
blocklist.addSubnet('0.0.0.0', 8, 'ipv4');
blocklist.addSubnet('10.0.0.0', 8, 'ipv4');
blocklist.addSubnet('100.64.0.0', 10, 'ipv4');
blocklist.addSubnet('127.0.0.0', 8, 'ipv4');
blocklist.addSubnet('169.254.0.0', 16, 'ipv4');
blocklist.addSubnet('172.16.0.0', 12, 'ipv4');
blocklist.addSubnet('192.0.0.0', 24, 'ipv4');
blocklist.addSubnet('192.0.2.0', 24, 'ipv4');
blocklist.addSubnet('192.88.99.0', 24, 'ipv4');
blocklist.addSubnet('192.168.0.0', 16, 'ipv4');
blocklist.addSubnet('198.18.0.0', 15, 'ipv4');
blocklist.addSubnet('198.51.100.0', 24, 'ipv4');
blocklist.addSubnet('203.0.113.0', 24, 'ipv4');
blocklist.addSubnet('224.0.0.0', 4, 'ipv4');
blocklist.addSubnet('240.0.0.0', 4, 'ipv4');

// IPv6 blocked ranges (do NOT add ::ffff:0:0/96 — it blocks all IPv4)
blocklist.addAddress('::', 'ipv6');
blocklist.addAddress('::1', 'ipv6');
blocklist.addSubnet('fc00::', 7, 'ipv6');
blocklist.addSubnet('fe80::', 10, 'ipv6');
blocklist.addSubnet('ff00::', 8, 'ipv6');
blocklist.addSubnet('2001:db8::', 32, 'ipv6');

const ALLOWED_SCHEMES = new Set(['http:', 'https:']);
const LOCALHOST_ALIASES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
]);

export interface UrlValidationResult {
  allowed: boolean;
  reason?: string;
  resolvedIps?: string[];
  parsedUrl?: URL;
}

export function isLocalhostName(hostname: string): boolean {
  const h = hostname.toLowerCase();
  if (LOCALHOST_ALIASES.has(h)) return true;
  if (h.endsWith('.localhost')) return true;
  return false;
}

export function isObfuscatedIp(hostname: string): boolean {
  const h = hostname.toLowerCase();
  // Pure decimal (e.g., 2130706433 = 127.0.0.1)
  if (/^[0-9]+$/.test(h)) return true;
  // Hex form (0x7f000001)
  if (/^0x[0-9a-f]+$/.test(h)) return true;
  // Octal-leading part (0177.0.0.1)
  if (/^0[0-9]+\./.test(h)) return true;
  // Fewer than 4 dotted parts (127.1, 10.0)
  if (/^[0-9]+\.[0-9]+(\.[0-9]+)?$/.test(h)) return true;
  return false;
}

function extractMappedIpv4(ip: string): string | null {
  const lower = ip.toLowerCase();
  if (!lower.startsWith('::ffff:')) return null;
  const suffix = lower.slice(7);
  if (isIP(suffix) === 4) return suffix;
  // Handle hex form ::ffff:7f00:1 style (uncommon but possible)
  return null;
}

export function isIpBlocked(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) {
    return blocklist.check(ip, 'ipv4');
  }
  if (family === 6) {
    const mapped = extractMappedIpv4(ip);
    if (mapped) {
      return blocklist.check(mapped, 'ipv4');
    }
    return blocklist.check(ip, 'ipv6');
  }
  return false;
}

export function parseAndValidateUrl(rawUrl: string): { url: URL | null; reason?: string } {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { url: null, reason: 'url must be a non-empty string' };
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { url: null, reason: 'invalid URL' };
  }

  if (!ALLOWED_SCHEMES.has(url.protocol)) {
    return { url, reason: `scheme ${url.protocol} is not allowed` };
  }

  const hostname = url.hostname;
  if (!hostname) {
    return { url, reason: 'missing hostname' };
  }

  // Strip IPv6 brackets for checks
  const stripped = hostname.replace(/^\[|\]$/g, '');

  if (isLocalhostName(stripped)) {
    return { url, reason: 'localhost is not allowed' };
  }

  if (isObfuscatedIp(stripped)) {
    return { url, reason: 'obfuscated IP addresses are not allowed' };
  }

  // If it's a direct IP, check it immediately (no DNS needed)
  const family = isIP(stripped);
  if (family !== 0 && isIpBlocked(stripped)) {
    return { url, reason: `IP ${stripped} is in a blocked range` };
  }

  return { url };
}

export async function resolveHostname(hostname: string): Promise<string[]> {
  const stripped = hostname.replace(/^\[|\]$/g, '');
  if (isIP(stripped)) {
    return [stripped];
  }

  try {
    const results = await dns.lookup(stripped, { all: true });
    return results.map((r) => r.address);
  } catch (err) {
    throw new ToolError('UNAVAILABLE', `DNS resolution failed for ${stripped}`, err);
  }
}

export async function validateUrlForFetch(rawUrl: string): Promise<UrlValidationResult> {
  const { url, reason } = parseAndValidateUrl(rawUrl);
  if (!url || reason) {
    return { allowed: false, reason: reason ?? 'invalid URL' };
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '');

  const resolvedIps = await resolveHostname(hostname);

  if (resolvedIps.length === 0) {
    return { allowed: false, reason: 'no addresses resolved', parsedUrl: url };
  }

  for (const ip of resolvedIps) {
    if (isIpBlocked(ip)) {
      return {
        allowed: false,
        reason: `resolved address ${ip} is in a blocked range`,
        resolvedIps,
        parsedUrl: url,
      };
    }
  }

  return { allowed: true, resolvedIps, parsedUrl: url };
}
