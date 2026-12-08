import dns from 'dns';
import net from 'net';
import { TTLCache } from './cache';

export class UnsafeUrlError extends Error {
  public readonly status = 400;

  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'metadata',
  'metadata.google.internal',
  'instance-data'
]);

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

const DEFAULT_DNS_SAFETY_TTL_MS = 5_000;
const TRUSTED_PROVIDER_DNS_TTL_MS = 60_000;
const DNS_LOOKUP_TIMEOUT_MS = 1_500;
const TRUSTED_PROVIDER_SUFFIXES = [
  'wyzie.io',
  'wyzie.ru',
  'strem.io',
  'subdl.com',
  'opensubtitles.com',
  'opensubtitles.org'
];
const RETRYABLE_DNS_CODES = new Set(['EAI_AGAIN', 'ETIMEDOUT', 'ESERVFAIL', 'EREFUSED']);

const dnsSafetyCache = new TTLCache<boolean>(DEFAULT_DNS_SAFETY_TTL_MS, 2000);
const inFlightDns = new Map<string, Promise<dns.LookupAddress[]>>();

function isTrustedProviderHost(host: string): boolean {
  return TRUSTED_PROVIDER_SUFFIXES.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

function isRetryableDnsError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.message === 'DNS lookup timeout') return true;
  const code = (err as NodeJS.ErrnoException).code;
  return typeof code === 'string' && RETRYABLE_DNS_CODES.has(code);
}

async function lookupWithRetry(
  host: string,
  lookupFn: NonNullable<SafeUrlOptions['lookupFn']>
): Promise<dns.LookupAddress[]> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        lookupFn(host, { all: true, verbatim: true }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('DNS lookup timeout')), DNS_LOOKUP_TIMEOUT_MS);
          timer.unref?.();
        })
      ]);
    } catch (err) {
      if (attempt === 0 && isRetryableDnsError(err)) {
        continue;
      }
      throw new Error(`Failed safe DNS resolution for host: ${host}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  throw new Error(`Failed safe DNS resolution for host: ${host}`);
}

export function clearDnsSafetyCacheForTests(): void {
  dnsSafetyCache.clear();
  inFlightDns.clear();
}

export function isPrivateOrReservedIpv4Octets(
  a: number,
  b: number,
  c: number,
  d: number
): boolean {
  if (
    [a, b, c, d].some((n) => !Number.isInteger(n) || n < 0 || n > 255)
  ) {
    return true;
  }
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale / Fly
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24 & TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved/broadcast
  return false;
}

function expandIpv6Words(ip: string): number[] | null {
  const noZone = ip.split('%')[0].toLowerCase();
  if (!noZone) return null;

  let working = noZone;
  let embeddedWords: number[] = [];

  if (working.includes('.')) {
    const lastColon = working.lastIndexOf(':');
    if (lastColon === -1) return null;
    const v4Part = working.slice(lastColon + 1);
    const octets = v4Part.split('.').map((p) => Number(p));
    if (
      octets.length !== 4 ||
      octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)
    ) {
      return null;
    }
    embeddedWords = [(octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]];
    const prefix = working.slice(0, lastColon);
    working = prefix.endsWith(':') ? `${prefix}:` : prefix;
  }

  const targetWords = 8 - embeddedWords.length;
  const halves = working.split('::');
  if (halves.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const parts = side.split(':');
    const nums: number[] = [];
    for (const part of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
      nums.push(parseInt(part, 16));
    }
    return nums;
  };

  if (halves.length === 1) {
    const words = parseSide(halves[0]);
    if (!words || words.length !== targetWords) return null;
    return [...words, ...embeddedWords];
  }

  const left = parseSide(halves[0]);
  const right = parseSide(halves[1]);
  if (!left || !right) return null;
  const missing = targetWords - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right, ...embeddedWords];
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  const clean = rawIp.trim().replace(/^\[|\]$/g, '').split('%')[0];
  const ver = net.isIP(clean);
  if (ver === 4) {
    const octets = clean.split('.').map((p) => Number(p));
    return (
      octets.length !== 4 ||
      isPrivateOrReservedIpv4Octets(octets[0], octets[1], octets[2], octets[3])
    );
  }
  if (ver === 6) {
    const w = expandIpv6Words(clean);
    if (!w) return true;
    if (w.every((x) => x === 0)) return true; // ::
    if (w.slice(0, 7).every((x) => x === 0) && w[7] === 1) return true; // ::1
    if ((w[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 Unique Local
    if ((w[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 Link-Local
    if ((w[0] & 0xff00) === 0xff00) return true; // ff00::/8 Multicast
    if (w[0] === 0x2001 && w[1] === 0x0db8) return true; // 2001:db8::/32 Documentation

    // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
    if (
      w.slice(0, 5).every((x) => x === 0) &&
      (w[5] === 0xffff || w[5] === 0)
    ) {
      return isPrivateOrReservedIpv4Octets(
        w[6] >> 8,
        w[6] & 0xff,
        w[7] >> 8,
        w[7] & 0xff
      );
    }
    // NAT64 64:ff9b::/96
    if (
      w[0] === 0x0064 &&
      w[1] === 0xff9b &&
      w.slice(2, 6).every((x) => x === 0)
    ) {
      return isPrivateOrReservedIpv4Octets(
        w[6] >> 8,
        w[6] & 0xff,
        w[7] >> 8,
        w[7] & 0xff
      );
    }
    // 6to4 2002::/16
    if (w[0] === 0x2002) {
      return isPrivateOrReservedIpv4Octets(
        w[1] >> 8,
        w[1] & 0xff,
        w[2] >> 8,
        w[2] & 0xff
      );
    }
    return false;
  }
  return true;
}

export interface SafeUrlOptions {
  resolveDns?: boolean;
  lookupFn?: (
    hostname: string,
    options: dns.LookupAllOptions
  ) => Promise<dns.LookupAddress[]>;
}

export async function assertSafeExternalUrl(
  rawUrl: string,
  options?: SafeUrlOptions
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UnsafeUrlError('Invalid upstream URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new UnsafeUrlError(`Unsupported protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new UnsafeUrlError('Embedded URL credentials are not allowed');
  }

  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');

  if (
    !host ||
    BLOCKED_HOSTNAMES.has(host) ||
    BLOCKED_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    throw new UnsafeUrlError(`Blocked private or reserved host: ${host || 'empty'}`);
  }

  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new UnsafeUrlError(`Blocked private or reserved host: ${host}`);
    }
    return parsed;
  }

  const shouldResolve = options?.resolveDns ?? process.env.NODE_ENV !== 'test';
  if (!shouldResolve) {
    return parsed;
  }

  const useCache = !options?.lookupFn;
  if (useCache) {
    const cached = dnsSafetyCache.get(host);
    if (cached === false) {
      throw new UnsafeUrlError(`Blocked host resolving to private or reserved IP: ${host}`);
    }
    if (cached === true) {
      return parsed;
    }
  }

  const lookupFn =
    options?.lookupFn ??
    ((h: string, opts: dns.LookupAllOptions) => dns.promises.lookup(h, opts));

  let records: dns.LookupAddress[];
  if (useCache) {
    let pending = inFlightDns.get(host);
    if (!pending) {
      pending = lookupWithRetry(host, lookupFn);
      inFlightDns.set(host, pending);
      void pending
        .catch(() => {})
        .finally(() => {
          if (inFlightDns.get(host) === pending) {
            inFlightDns.delete(host);
          }
        });
    }
    records = await pending;
  } else {
    records = await lookupWithRetry(host, lookupFn);
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`No DNS records resolved for host: ${host}`);
  }

  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      if (useCache) dnsSafetyCache.set(host, false, DEFAULT_DNS_SAFETY_TTL_MS);
      throw new UnsafeUrlError(`Blocked host resolving to private or reserved IP: ${host}`);
    }
  }

  if (useCache) {
    const ttlMs = isTrustedProviderHost(host)
      ? TRUSTED_PROVIDER_DNS_TTL_MS
      : DEFAULT_DNS_SAFETY_TTL_MS;
    dnsSafetyCache.set(host, true, ttlMs);
  }
  return parsed;
}
