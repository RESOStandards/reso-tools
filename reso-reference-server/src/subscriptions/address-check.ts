/**
 * The callback address rules of RCP-49, Section 2.11: `https` only, and never an address that is not globally
 * reachable. The blocks below are the entries of the IANA IPv4 and IPv6 Special-Purpose Address Registries whose
 * Globally Reachable value is not true, plus multicast and the reserved space, which are never a webhook endpoint.
 *
 * The check runs when a subscription is created or changed and again on the address actually connected to at every
 * delivery, because the address a name resolves to can change.
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** Resolves a host name to its addresses. Injected so tests never touch DNS. */
export type Resolver = (hostname: string) => Promise<ReadonlyArray<string>>;

/** The system resolver: every address the name has. */
export const systemResolver: Resolver = async hostname => (await dnsLookup(hostname, { all: true })).map(entry => entry.address);

/** IPv4 blocks that are not globally reachable, as [network, prefix length]. */
const IPV4_NOT_GLOBAL: ReadonlyArray<readonly [string, number]> = [
  ['0.0.0.0', 8], // "This network"
  ['10.0.0.0', 8], // Private-Use
  ['100.64.0.0', 10], // Shared Address Space
  ['127.0.0.0', 8], // Loopback
  ['169.254.0.0', 16], // Link Local (includes the cloud metadata address)
  ['172.16.0.0', 12], // Private-Use
  ['192.0.0.0', 24], // IETF Protocol Assignments
  ['192.0.2.0', 24], // Documentation (TEST-NET-1)
  ['192.88.99.0', 24], // Deprecated 6to4 Relay Anycast
  ['192.168.0.0', 16], // Private-Use
  ['198.18.0.0', 15], // Benchmarking
  ['198.51.100.0', 24], // Documentation (TEST-NET-2)
  ['203.0.113.0', 24], // Documentation (TEST-NET-3)
  ['224.0.0.0', 4], // Multicast
  ['240.0.0.0', 4] // Reserved, and the limited broadcast address
];

/** IPv6 blocks that are not globally reachable, as [network, prefix length]. */
const IPV6_NOT_GLOBAL: ReadonlyArray<readonly [string, number]> = [
  ['::', 128], // Unspecified Address
  ['::1', 128], // Loopback Address
  ['64:ff9b::', 96], // IPv4-IPv6 Translation: globally reachable, but it carries an IPv4 address this check cannot see
  ['64:ff9b:1::', 48], // IPv4-IPv6 Translation, local use
  ['100::', 64], // Discard-Only Address Block
  ['100:0:0:1::', 64], // Dummy IPv6 Prefix
  ['2001::', 23], // IETF Protocol Assignments (the whole block, stricter than its few global entries)
  ['2001:db8::', 32], // Documentation
  ['2002::', 16], // 6to4
  ['3fff::', 20], // Documentation
  ['5f00::', 16], // Segment Routing (SRv6) SIDs
  ['fc00::', 7], // Unique-Local
  ['fe80::', 10], // Link-Local Unicast
  ['ff00::', 8] // Multicast
];

const ipv4ToBigInt = (address: string): bigint => address.split('.').reduce((value, octet) => (value << 8n) | BigInt(Number(octet)), 0n);

/** Expands an IPv6 address, with `::` and an embedded IPv4 tail, to a 128-bit integer. */
const ipv6ToBigInt = (address: string): bigint => {
  const withoutZone = address.split('%')[0];
  const lastColon = withoutZone.lastIndexOf(':');
  const tail = withoutZone.slice(lastColon + 1);
  const normalized = tail.includes('.')
    ? `${withoutZone.slice(0, lastColon + 1)}${(ipv4ToBigInt(tail) >> 16n).toString(16)}:${(ipv4ToBigInt(tail) & 0xffffn).toString(16)}`
    : withoutZone;
  const [head, rest] = normalized.split('::');
  const headGroups = head ? head.split(':') : [];
  const restGroups = rest ? rest.split(':') : [];
  const fill = normalized.includes('::') ? new Array<string>(8 - headGroups.length - restGroups.length).fill('0') : [];
  return [...headGroups, ...fill, ...restGroups].reduce((value, group) => (value << 16n) | BigInt(Number.parseInt(group, 16)), 0n);
};

const inBlock = (value: bigint, network: bigint, prefix: number, bits: number): boolean => {
  const shift = BigInt(bits - prefix);
  return value >> shift === network >> shift;
};

/** The IPv4 address inside an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`), if it is one. */
const mappedIpv4 = (value: bigint): bigint | undefined => (value >> 32n === 0xffffn ? value & 0xffffffffn : undefined);

const ipv4IsGlobal = (value: bigint): boolean =>
  !IPV4_NOT_GLOBAL.some(([network, prefix]) => inBlock(value, ipv4ToBigInt(network), prefix, 32));

/** Whether an IP address literal is globally reachable. Anything that is not an IP address is not. */
export const isGlobalAddress = (address: string): boolean => {
  const family = isIP(address.split('%')[0]);
  if (family === 4) return ipv4IsGlobal(ipv4ToBigInt(address));
  if (family !== 6) return false;
  const value = ipv6ToBigInt(address);
  const mapped = mappedIpv4(value);
  if (mapped !== undefined) return ipv4IsGlobal(mapped);
  return !IPV6_NOT_GLOBAL.some(([network, prefix]) => inBlock(value, ipv6ToBigInt(network), prefix, 128));
};

export interface AddressPolicy {
  readonly resolve: Resolver;
  /**
   * TEST ONLY. Origins (`scheme://host:port`, exactly as `URL.origin` gives them) that are accepted although they
   * are not `https` or not globally reachable, so a test can deliver to a receiver on this machine. Empty by default.
   */
  readonly testOnlyOrigins: ReadonlyArray<string>;
}

export type AddressDecision =
  | { readonly ok: true; readonly url: URL; readonly addresses: ReadonlyArray<string> }
  | { readonly ok: false; readonly reason: string };

/** The host of a URL as an address literal or name, without the brackets a URL puts around IPv6. */
const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, '');

/**
 * Decides whether the producer may send to a URL: an absolute `https` URL whose host is, or resolves only to,
 * globally reachable addresses. A name with any address that is not global is refused, so a name that answers with
 * both cannot be used to reach inside.
 */
export const checkCallbackUrl = async (raw: string, policy: AddressPolicy): Promise<AddressDecision> => {
  if (!URL.canParse(raw)) return { ok: false, reason: 'CallbackUrl is not an absolute URL.' };
  const url = new URL(raw);
  const host = hostOf(url);
  if (policy.testOnlyOrigins.includes(url.origin)) {
    const addresses = isIP(host) !== 0 ? [host] : await policy.resolve(host).catch(() => []);
    return addresses.length > 0 ? { ok: true, url, addresses } : { ok: false, reason: `CallbackUrl host ${host} does not resolve.` };
  }
  if (url.protocol !== 'https:') return { ok: false, reason: 'CallbackUrl must use the https scheme.' };
  if (url.username !== '' || url.password !== '') return { ok: false, reason: 'CallbackUrl must not carry credentials.' };
  const addresses = isIP(host) !== 0 ? [host] : await policy.resolve(host).catch(() => []);
  if (addresses.length === 0) return { ok: false, reason: `CallbackUrl host ${host} does not resolve.` };
  const refused = addresses.find(address => !isGlobalAddress(address));
  if (refused !== undefined) return { ok: false, reason: `CallbackUrl host ${host} is at ${refused}, which is not globally reachable.` };
  return { ok: true, url, addresses };
};
