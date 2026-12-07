/**
 * The callback address rules of RCP-49, Section 2.11: https only, never an address that is not globally reachable,
 * checked at registration and again on the address connected to at each delivery. No test here touches DNS or the
 * network outside this machine: names are resolved by the resolver each test supplies.
 */

import { type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { type AddressPolicy, type Resolver, checkCallbackUrl, isGlobalAddress } from '../src/subscriptions/address-check.js';
import { createPoster } from '../src/subscriptions/http-poster.js';

const PUBLIC_V4 = '93.184.215.14';
const PUBLIC_V6 = '2606:2800:21f:cb07:6820:80da:af6b:8b2c';

const policy = (resolve: Resolver, testOnlyOrigins: ReadonlyArray<string> = []): AddressPolicy => ({ resolve, testOnlyOrigins });
const resolvesTo =
  (...addresses: ReadonlyArray<string>): Resolver =>
  async () =>
    addresses;
const neverResolves: Resolver = async () => {
  throw new Error('a literal address must not be resolved');
};

describe('isGlobalAddress', () => {
  it.each([
    ['127.0.0.1', 'loopback'],
    ['127.255.255.254', 'loopback'],
    ['10.1.2.3', 'private-use'],
    ['172.16.0.1', 'private-use'],
    ['172.31.255.255', 'private-use'],
    ['192.168.1.10', 'private-use'],
    ['169.254.169.254', 'link-local, the cloud metadata address'],
    ['100.64.0.1', 'shared address space'],
    ['0.0.0.0', 'this network'],
    ['192.0.2.7', 'documentation'],
    ['198.18.0.1', 'benchmarking'],
    ['224.0.0.1', 'multicast'],
    ['255.255.255.255', 'limited broadcast'],
    ['::1', 'IPv6 loopback'],
    ['::', 'unspecified'],
    ['fc00::1', 'unique-local'],
    ['fd12:3456:789a::1', 'unique-local'],
    ['fe80::1', 'link-local'],
    ['2001:db8::1', 'documentation'],
    ['ff02::1', 'multicast'],
    ['::ffff:127.0.0.1', 'IPv4-mapped loopback'],
    ['::ffff:10.0.0.1', 'IPv4-mapped private-use'],
    ['::ffff:a9fe:a9fe', 'IPv4-mapped link-local, in hexadecimal'],
    ['64:ff9b::7f00:1', 'NAT64 carrying an IPv4 address']
  ])('%s is not globally reachable (%s)', address => {
    expect(isGlobalAddress(address)).toBe(false);
  });

  it.each([
    [PUBLIC_V4],
    ['8.8.8.8'],
    ['172.15.255.255'],
    ['172.32.0.1'],
    ['100.63.255.255'],
    ['100.128.0.1'],
    [PUBLIC_V6],
    ['::ffff:8.8.8.8']
  ])('%s is globally reachable', address => {
    expect(isGlobalAddress(address)).toBe(true);
  });

  it('treats anything that is not an IP address as not reachable', () => {
    expect(isGlobalAddress('example.com')).toBe(false);
    expect(isGlobalAddress('')).toBe(false);
  });
});

describe('checkCallbackUrl', () => {
  it('accepts an https URL whose host resolves to a globally reachable address', async () => {
    const decision = await checkCallbackUrl('https://my.api.com/feeds', policy(resolvesTo(PUBLIC_V4)));
    expect(decision).toMatchObject({ ok: true, addresses: [PUBLIC_V4] });
  });

  it('refuses the http scheme', async () => {
    const decision = await checkCallbackUrl('http://my.api.com/feeds', policy(resolvesTo(PUBLIC_V4)));
    expect(decision).toMatchObject({ ok: false, reason: expect.stringContaining('https') });
  });

  it('refuses a URL that is not absolute', async () => {
    expect((await checkCallbackUrl('/feeds', policy(resolvesTo(PUBLIC_V4)))).ok).toBe(false);
  });

  it('refuses credentials in the URL', async () => {
    expect((await checkCallbackUrl('https://user:pass@my.api.com/feeds', policy(resolvesTo(PUBLIC_V4)))).ok).toBe(false);
  });

  it.each([
    ['https://127.0.0.1/feeds'],
    ['https://10.0.0.5:8443/feeds'],
    ['https://169.254.169.254/latest/meta-data'],
    ['https://[::1]/feeds'],
    ['https://[fd00::1]/feeds']
  ])('refuses the address literal in %s without resolving anything', async url => {
    expect((await checkCallbackUrl(url, policy(neverResolves))).ok).toBe(false);
  });

  it('refuses a host name that resolves to a private address', async () => {
    const decision = await checkCallbackUrl('https://internal.example.com/feeds', policy(resolvesTo('10.0.0.5')));
    expect(decision).toMatchObject({ ok: false, reason: expect.stringContaining('10.0.0.5') });
  });

  it('refuses a host name when any one of its addresses is not global', async () => {
    expect((await checkCallbackUrl('https://mixed.example.com/feeds', policy(resolvesTo(PUBLIC_V4, '127.0.0.1')))).ok).toBe(false);
  });

  it('refuses a host name that does not resolve', async () => {
    const failing: Resolver = async () => {
      throw new Error('ENOTFOUND');
    };
    expect((await checkCallbackUrl('https://nowhere.example.com/feeds', policy(failing))).ok).toBe(false);
  });

  it('accepts a test-only origin, and only that exact origin', async () => {
    const allowed = policy(neverResolves, ['http://127.0.0.1:9000']);
    expect((await checkCallbackUrl('http://127.0.0.1:9000/feeds', allowed)).ok).toBe(true);
    expect((await checkCallbackUrl('http://127.0.0.1:9001/feeds', allowed)).ok).toBe(false);
    expect((await checkCallbackUrl('https://127.0.0.1:9000/feeds', allowed)).ok).toBe(false);
  });

  it('has no test-only origin unless one is configured', async () => {
    expect((await checkCallbackUrl('http://127.0.0.1:9000/feeds', policy(neverResolves))).ok).toBe(false);
  });
});

describe('the address is checked again at every delivery', () => {
  const servers: Server[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise<void>(done => server.close(() => done()))));
  });

  const listen = async (handler: Parameters<typeof createServer>[1]): Promise<{ readonly origin: string; readonly hits: () => number }> => {
    let hits = 0;
    const server = createServer((req, res) => {
      hits += 1;
      handler?.(req, res);
    });
    servers.push(server);
    await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
    return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, hits: () => hits };
  };

  const request = (url: string): Parameters<ReturnType<typeof createPoster>>[0] => ({
    url,
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
    timeoutMs: 2000
  });

  it('does not send when the name now resolves to an address that is not global', async () => {
    // Registered when the name resolved to a public address; by delivery time it points inside.
    const addresses = [PUBLIC_V4, '10.0.0.5'];
    const moving: Resolver = async () => [addresses[1]];
    expect((await checkCallbackUrl('https://moved.example.com/feeds', policy(resolvesTo(addresses[0])))).ok).toBe(true);
    await expect(createPoster(policy(moving))(request('https://moved.example.com/feeds'))).rejects.toMatchObject({
      name: 'AddressRefusedError'
    });
  });

  it('does not send to a loopback address that is not a configured test origin', async () => {
    const receiver = await listen((_req, res) => res.writeHead(200).end());
    await expect(createPoster(policy(neverResolves))(request(`${receiver.origin}/feeds`))).rejects.toMatchObject({
      name: 'AddressRefusedError'
    });
    expect(receiver.hits()).toBe(0);
  });

  it('sends to a configured test origin and returns the status and headers', async () => {
    const receiver = await listen((_req, res) => res.writeHead(429, { 'Retry-After': '60' }).end());
    const response = await createPoster(policy(neverResolves, [receiver.origin]))(request(`${receiver.origin}/feeds`));
    expect(response.status).toBe(429);
    expect(response.headers['retry-after']).toBe('60');
  });

  it('connects to the address that passed the check, whatever the name would resolve to', async () => {
    // "receiver.invalid" resolves nowhere in DNS. The request reaches the receiver only because the connection is
    // made to the address the check was given, and the Host header is still the name in the URL.
    const hosts: Array<string | undefined> = [];
    const receiver = await listen((req, res) => {
      hosts.push(req.headers.host);
      res.writeHead(200).end();
    });
    const port = new URL(receiver.origin).port;
    const named = `http://receiver.invalid:${port}`;
    const response = await createPoster(policy(resolvesTo('127.0.0.1'), [named]))(request(`${named}/feeds`));
    expect(response.status).toBe(200);
    expect(receiver.hits()).toBe(1);
    expect(hosts).toEqual([`receiver.invalid:${port}`]);
  });

  it('does not follow a redirect: the 3xx is the answer, and the second URL receives nothing', async () => {
    const second = await listen((_req, res) => res.writeHead(200).end());
    const first = await listen((_req, res) => res.writeHead(307, { Location: `${second.origin}/elsewhere` }).end());
    const response = await createPoster(policy(neverResolves, [first.origin, second.origin]))(request(`${first.origin}/feeds`));
    expect(response.status).toBe(307);
    expect(first.hits()).toBe(1);
    expect(second.hits()).toBe(0);
  });

  it('gives up when the endpoint does not answer in the time allowed', async () => {
    const slow = await listen(() => undefined);
    const poster = createPoster(policy(neverResolves, [slow.origin]));
    await expect(poster({ ...request(`${slow.origin}/feeds`), timeoutMs: 50 })).rejects.toBeInstanceOf(Error);
    for (const server of servers) server.closeAllConnections();
  });
});
