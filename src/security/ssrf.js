'use strict';

/**
 * SSRF protection.
 *
 * Strategy (defence in depth):
 *  1. Validate the URL scheme / port / hostname shape before doing anything.
 *  2. Resolve the hostname with DNS and reject if ANY resolved address is not a
 *     public unicast address (blocks localhost, RFC1918, link-local, CGNAT,
 *     ULA, multicast, documentation ranges, cloud metadata IPs, ...).
 *  3. Hand a validating `lookup` function to the HTTP client's socket factory,
 *     so the address actually connected to is re-validated at connect time.
 *     This closes the DNS-rebinding gap between check and connect.
 *  4. Re-run the whole validation for every redirect hop.
 */

const dns = require('node:dns');
const net = require('node:net');

class SsrfError extends Error {
  constructor(message, code = 'BLOCKED_DESTINATION') {
    super(message);
    this.name = 'SsrfError';
    this.statusCode = 403;
    this.code = code;
  }
}

const BLOCKED_IPV4 = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC1918
  ['100.64.0.0', 10], // CGNAT (also Alibaba metadata 100.100.100.200)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local + AWS/GCP/Azure metadata 169.254.169.254
  ['172.16.0.0', 12], // RFC1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // RFC1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved
  ['255.255.255.255', 32], // broadcast
];

/** Ports that are never legitimate web destinations and are common SSRF pivots. */
const BLOCKED_PORTS = new Set([
  22, 23, 25, 110, 111, 135, 137, 138, 139, 143, 161, 389, 445, 465, 512, 513,
  514, 587, 636, 873, 990, 993, 995, 1080, 1433, 1521, 2049, 2375, 2376, 3306,
  3389, 4369, 5000, 5432, 5672, 5900, 5984, 6379, 7001, 8020, 9000, 9042, 9092,
  9200, 9300, 11211, 27017, 50070,
]);

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
]);

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value * 256) + octet;
  }
  return value >>> 0;
}

function isBlockedIpv4(ip) {
  const value = ipv4ToInt(ip);
  if (value === null) return true;
  for (const [base, bits] of BLOCKED_IPV4) {
    const baseValue = ipv4ToInt(base);
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if ((value & mask) === (baseValue & mask)) return true;
  }
  return false;
}

/** Expand an IPv6 address into its 16 bytes, or return null if unparsable. */
function ipv6ToBytes(ip) {
  let address = ip;
  const zoneIndex = address.indexOf('%');
  if (zoneIndex !== -1) address = address.slice(0, zoneIndex);

  let v4Tail = null;
  const lastColon = address.lastIndexOf(':');
  const tail = address.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = ipv4ToInt(tail);
    if (v4 === null) return null;
    v4Tail = [(v4 >>> 24) & 0xff, (v4 >>> 16) & 0xff, (v4 >>> 8) & 0xff, v4 & 0xff];
    address = `${address.slice(0, lastColon + 1)}v4`;
  }

  const halves = address.split('::');
  if (halves.length > 2) return null;

  const parseGroups = (str) => (str ? str.split(':').filter((s) => s !== '') : []);
  const stripV4 = (arr) => (arr.length && arr[arr.length - 1] === 'v4' ? arr.slice(0, -1) : arr);

  const head = stripV4(parseGroups(halves[0]));
  const tailGroups = halves.length === 2 ? stripV4(parseGroups(halves[1])) : [];

  const missing = 8 - head.length - tailGroups.length - (v4Tail ? 2 : 0);
  if (missing < 0) return null;
  if (halves.length === 1 && missing !== 0) return null;

  const groups = [...head, ...new Array(missing).fill('0'), ...tailGroups];
  const bytes = [];
  for (const group of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    const value = Number.parseInt(group, 16);
    bytes.push((value >>> 8) & 0xff, value & 0xff);
  }
  if (v4Tail) bytes.push(...v4Tail);
  return bytes.length === 16 ? bytes : null;
}

function isBlockedIpv6(ip) {
  const bytes = ipv6ToBytes(ip);
  if (!bytes) return true;

  const allZero = bytes.every((b) => b === 0);
  if (allZero) return true; // ::

  // ::1 loopback
  if (bytes.slice(0, 15).every((b) => b === 0) && bytes[15] === 1) return true;

  // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d
  const first10Zero = bytes.slice(0, 10).every((b) => b === 0);
  if (first10Zero && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isBlockedIpv4(`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`);
  }
  if (first10Zero && bytes[10] === 0 && bytes[11] === 0) {
    return isBlockedIpv4(`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`);
  }

  // NAT64 64:ff9b::/96 — validate the embedded IPv4 address
  if (bytes[0] === 0x00 && bytes[1] === 0x64 && bytes[2] === 0xff && bytes[3] === 0x9b) {
    return isBlockedIpv4(`${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`);
  }

  // 100::/64 discard prefix
  if (bytes[0] === 0x01 && bytes[1] === 0x00 && bytes.slice(2, 8).every((b) => b === 0)) {
    return true;
  }

  // 2001:db8::/32 documentation
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) {
    return true;
  }

  // fc00::/7 unique local
  if ((bytes[0] & 0xfe) === 0xfc) return true;
  // fe80::/10 link local
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true;
  // ff00::/8 multicast
  if (bytes[0] === 0xff) return true;

  return false;
}

/** True when the literal IP address is public and safe to connect to. */
function isPublicIp(ip) {
  const version = net.isIP(ip);
  if (version === 4) return !isBlockedIpv4(ip);
  if (version === 6) return !isBlockedIpv6(ip);
  return false;
}

function hostnameLooksBlocked(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (BLOCKED_HOSTNAMES.has(host)) return true;
  if (host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (host.endsWith('.home.arpa')) return true;
  return false;
}

/**
 * Validate a URL string for proxying: scheme, port, hostname shape and DNS.
 * Throws SsrfError when the destination must not be contacted.
 */
async function assertSafeUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new SsrfError('Invalid destination URL.', 'INVALID_URL');
  }

  if (!/^https?:$/.test(url.protocol)) {
    throw new SsrfError('Only http and https destinations are supported.', 'UNSUPPORTED_PROTOCOL');
  }

  if (url.username || url.password) {
    throw new SsrfError('URLs containing credentials are not supported.', 'CREDENTIALS_NOT_ALLOWED');
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '');

  if (!hostname) {
    throw new SsrfError('Destination URL has no hostname.', 'INVALID_URL');
  }

  if (url.port) {
    const port = Number(url.port);
    if (BLOCKED_PORTS.has(port)) {
      throw new SsrfError('Destination port is not allowed.', 'BLOCKED_PORT');
    }
  }

  if (hostnameLooksBlocked(hostname)) {
    throw new SsrfError('Destination host is not allowed.', 'BLOCKED_HOST');
  }

  // Literal IP address: validate directly, no DNS needed.
  if (net.isIP(hostname)) {
    if (!isPublicIp(hostname)) {
      throw new SsrfError('Destination resolves to a private or reserved address.', 'PRIVATE_ADDRESS');
    }
    return url;
  }

  // Hostname: resolve and require every answer to be public. Rejecting mixed
  // answers prevents a hostname from sneaking a private address through.
  let addresses;
  try {
    addresses = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw Object.assign(new Error('Could not resolve destination host.'), {
      statusCode: 502,
      code: 'DNS_FAILURE',
      expose: true,
    });
  }

  if (!addresses || addresses.length === 0) {
    throw Object.assign(new Error('Could not resolve destination host.'), {
      statusCode: 502,
      code: 'DNS_FAILURE',
      expose: true,
    });
  }

  for (const entry of addresses) {
    if (!isPublicIp(entry.address)) {
      throw new SsrfError('Destination resolves to a private or reserved address.', 'PRIVATE_ADDRESS');
    }
  }

  return url;
}

/**
 * Custom DNS lookup used by the HTTP client socket factory. It re-validates the
 * addresses at connect time, which defeats DNS rebinding (a hostname that
 * resolves to a public IP during validation and a private IP a moment later).
 */
function safeLookup(hostname, options, callback) {
  let opts = options;
  let cb = callback;
  if (typeof opts === 'function') {
    cb = opts;
    opts = {};
  }

  const normalizedHost = String(hostname).replace(/^\[|\]$/g, '');

  if (net.isIP(normalizedHost)) {
    if (!isPublicIp(normalizedHost)) {
      const err = new Error('Blocked destination address.');
      err.code = 'ERR_SSRF_BLOCKED';
      return process.nextTick(() => cb(err));
    }
    return process.nextTick(() => cb(null, normalizedHost, net.isIP(normalizedHost)));
  }

  dns.lookup(normalizedHost, { ...opts, all: true, verbatim: true }, (err, addresses) => {
    if (err) return cb(err);
    const list = Array.isArray(addresses) ? addresses : [addresses];
    const safe = list.filter((entry) => entry && isPublicIp(entry.address));
    if (safe.length === 0) {
      const blocked = new Error('Blocked destination address.');
      blocked.code = 'ERR_SSRF_BLOCKED';
      return cb(blocked);
    }
    if (opts && opts.all) return cb(null, safe);
    return cb(null, safe[0].address, safe[0].family);
  });
}

module.exports = {
  SsrfError,
  assertSafeUrl,
  isPublicIp,
  safeLookup,
  BLOCKED_PORTS,
};
