import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/**
 * SSRF protection for every request Shapio sends to an address an admin typed in (webhooks, deploy hooks,
 * provider APIs). The host is resolved once, every resolved address is checked, and the connection is then
 * pinned to the checked address (outbound/request.ts), so a DNS answer that changes between the check and
 * the connect (DNS rebinding) cannot redirect the request. Redirects are never followed.
 *
 * Private, loopback, link-local, carrier-grade NAT, multicast and reserved ranges are refused unless the
 * target opted in (`allowPrivateNetwork`) AND the address is in the operator's allowlist
 * (OUTBOUND_PRIVATE_NETWORK_ALLOWLIST). Both are needed: an admin account alone cannot reach the internal
 * network, and the operator's list alone does not open every webhook to it.
 */

export type ResolvedAddress = { address: string; family: 4 | 6 };

/** DNS resolution, injectable so tests can make a public-looking name resolve to a private address. */
export type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export const systemResolver: HostResolver = async (hostname) =>
  (await lookup(hostname, { all: true, verbatim: true })).map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4,
  }));

export type OutboundPolicy = {
  /** The webhook or connection opted in to private destinations. */
  allowPrivateNetwork: boolean;
  /** Operator-controlled ranges private destinations must also be in. */
  allowlist: BlockList;
  resolve: HostResolver;
};

export class OutboundBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutboundBlockedError';
  }
}

const RESTRICTED_V4: ReadonlyArray<[string, number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (cloud metadata endpoints live here)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, including broadcast
];

const RESTRICTED_V6: ReadonlyArray<[string, number]> = [
  ['::', 96], // unspecified, loopback and the deprecated IPv4-compatible form (::a.b.c.d)
  ['::ffff:0:0:0', 96], // IPv4-translated (SIIT): any IPv4 address, private ones included
  ['100::', 64], // discard
  // Transition forms that can tunnel to any IPv4 address, private ones included. Refused outright: a real
  // webhook or deploy endpoint does not live there, and decoding each form is error-prone.
  ['2002::', 16], // 6to4
  ['2001::', 32], // Teredo
  ['64:ff9b:1::', 48], // NAT64 local-use
  ['2001:db8::', 32], // documentation
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
];

const RESTRICTED = (() => {
  const list = new BlockList();
  RESTRICTED_V4.forEach(([address, prefix]) => list.addSubnet(address, prefix, 'ipv4'));
  RESTRICTED_V6.forEach(([address, prefix]) => list.addSubnet(address, prefix, 'ipv6'));
  return list;
})();

/** The 8 groups of an IPv6 address, whatever its spelling (compressed, zone, dotted tail); undefined: not one. */
const ipv6Groups = (address: string): number[] | undefined => {
  const plain = address.toLowerCase().split('%')[0] ?? '';
  if (isIP(plain) !== 6) {
    return undefined;
  }
  // A dotted IPv4 tail is the last two groups.
  const hex = plain.replace(
    /(\d+)\.(\d+)\.(\d+)\.(\d+)$/,
    (_all, a: string, b: string, c: string, d: string) =>
      [(Number(a) << 8) | Number(b), (Number(c) << 8) | Number(d)]
        .map((group) => group.toString(16))
        .join(':'),
  );
  const parse = (part: string) => (part === '' ? [] : part.split(':').map((group) => parseInt(group, 16)));
  const [head = '', rest] = hex.split('::');
  if (rest === undefined) {
    const groups = parse(head);
    return groups.length === 8 ? groups : undefined;
  }
  const left = parse(head);
  const right = parse(rest);
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
};

/**
 * The IPv4 address an IPv6 address carries in its last 32 bits when it is IPv4-mapped (::ffff:0:0/96) or in
 * the well-known NAT64 prefix (64:ff9b::/96), in any spelling; those reach the IPv4 address itself.
 */
const embeddedIpv4 = (address: string): string | undefined => {
  const groups = ipv6Groups(address);
  if (!groups) {
    return undefined;
  }
  const zeros = (from: number, to: number) => groups.slice(from, to).every((group) => group === 0);
  const mapped = zeros(0, 5) && groups[5] === 0xffff;
  const nat64 = groups[0] === 0x64 && groups[1] === 0xff9b && zeros(2, 6);
  if (!mapped && !nat64) {
    return undefined;
  }
  const high = groups[6] ?? 0;
  const low = groups[7] ?? 0;
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
};

const typeOf = (address: string) => (isIP(address) === 6 ? 'ipv6' : 'ipv4');

/** Whether an address is private, loopback, link-local or otherwise not a public internet address. */
export const isRestrictedAddress = (address: string): boolean => {
  const mapped = embeddedIpv4(address);
  if (mapped) {
    return RESTRICTED.check(mapped, 'ipv4');
  }
  return RESTRICTED.check(address, typeOf(address));
};

const EVERY_ADDRESS = (() => {
  const list = new BlockList();
  list.addSubnet('0.0.0.0', 0, 'ipv4');
  list.addSubnet('::', 0, 'ipv6');
  return list;
})();

/**
 * The policy for destinations the operator configured in the environment, never an admin (provider APIs
 * such as CLOUDFLARE_API_URL, the model provider's AI_BASE_URL): every address is allowed, loopback and
 * private ones included (a local Ollama, a fake in tests). Requests still go through `sendOutbound`
 * (pinned address, no redirects, bounded time and size).
 */
export const trustedOutboundPolicy = (resolve: HostResolver): OutboundPolicy => ({
  allowPrivateNetwork: true,
  allowlist: EVERY_ADDRESS,
  resolve,
});

const isAllowedPrivate = (address: string, policy: OutboundPolicy) => {
  if (!policy.allowPrivateNetwork) {
    return false;
  }
  const mapped = embeddedIpv4(address);
  return mapped ? policy.allowlist.check(mapped, 'ipv4') : policy.allowlist.check(address, typeOf(address));
};

/** Parses a destination URL: http(s) only, no credentials in the URL. */
export const parseDestination = (value: string): URL => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OutboundBlockedError('The URL is not valid');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new OutboundBlockedError('Only http and https URLs are allowed');
  }
  if (url.username !== '' || url.password !== '') {
    throw new OutboundBlockedError('URLs must not contain credentials; use the secret fields instead');
  }
  return url;
};

const bareHost = (url: URL) => url.hostname.replace(/^\[|\]$/g, '');

/**
 * Resolves a destination and returns the one address to connect to. Every resolved address must pass:
 * a name that resolves to a mix of public and private addresses is refused outright.
 */
export const resolveDestination = async (url: URL, policy: OutboundPolicy): Promise<ResolvedAddress> => {
  const host = bareHost(url);
  const literal = isIP(host);
  let addresses: ResolvedAddress[];
  if (literal !== 0) {
    addresses = [{ address: host, family: literal === 6 ? 6 : 4 }];
  } else {
    try {
      addresses = await policy.resolve(host);
    } catch (error) {
      throw new OutboundBlockedError(
        `Could not resolve ${host}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (addresses.length === 0) {
    throw new OutboundBlockedError(`${host} did not resolve to any address`);
  }
  const blocked = addresses.find(
    (candidate) => isRestrictedAddress(candidate.address) && !isAllowedPrivate(candidate.address, policy),
  );
  if (blocked) {
    throw new OutboundBlockedError(
      `${host} resolves to ${blocked.address}, a private or reserved address. Private destinations need ` +
        'the server allowlist (OUTBOUND_PRIVATE_NETWORK_ALLOWLIST) and "allow private network" on this target.',
    );
  }
  return addresses[0] as ResolvedAddress;
};
