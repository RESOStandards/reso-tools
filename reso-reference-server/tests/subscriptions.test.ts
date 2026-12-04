/**
 * EntityEvent subscriptions (RCP-49): the rules of the resource, pull, push, signing, endpoint verification and
 * failed deliveries. Each test names the section of the proposal it holds the server to. The setup is the real
 * rules, store, queue and worker on SQLite in memory, with a scripted endpoint and a clock the test moves.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DeadLetter } from '../src/subscriptions/delivery-worker.js';
import { backoffSeconds, retryAfterSeconds } from '../src/subscriptions/delivery-worker.js';
import { type Changed, type Outcome, etagOf } from '../src/subscriptions/service.js';
import { HEADER_CHALLENGE, HEADER_ID, sign } from '../src/subscriptions/signing.js';
import {
  type Harness,
  START_MS,
  admin,
  alice,
  bob,
  createHarness,
  defaultSettings,
  sequencesOf,
  signaturesOf,
  timestampOf
} from './helpers/subscription-harness.js';

const open: Harness[] = [];
const harness = async (...args: Parameters<typeof createHarness>): Promise<Harness> => {
  const created = await createHarness(...args);
  open.push(created);
  return created;
};
afterEach(() => {
  for (const created of open.splice(0)) created.close();
});

const CALLBACK = 'https://my.api.com/feeds';
const CANCELED = "ResourceName eq 'OpenHouse' and EventTypes/any(EventType: EventType eq 'Canceled')";

/** The value of an outcome the test expects to be accepted. */
const accepted = <T>(outcome: Outcome<T>): T => {
  if (!outcome.ok) throw new Error(`Expected the request to be accepted, but it was refused: ${outcome.target}: ${outcome.message}`);
  return outcome.value;
};

/** Creates a push subscription, gives the endpoint its secret and starts it. */
const startedPush = async (h: Harness, body: Readonly<Record<string, unknown>> = {}): Promise<Changed> => {
  const created = accepted(await h.subscriptions.service.create(alice, { CallbackUrl: CALLBACK, ...body }));
  h.endpointSecrets.unshift(created.issuedSecret ?? '');
  return accepted(await h.subscriptions.service.update(alice, created.subscription.key, { ActiveYN: true }));
};

const position = async (h: Harness, key: string): Promise<number> => accepted(await h.subscriptions.service.read(alice, key)).sequence;
const isActive = async (h: Harness, key: string): Promise<boolean> => accepted(await h.subscriptions.service.read(alice, key)).active;

describe('EventTypes on the EntityEvent Resource (Section 2.2)', () => {
  it('gives an event the type Canceled when the record was canceled, and an empty collection otherwise, never null', async () => {
    const h = await harness();
    await h.addOpenHouse('Active');
    await h.addOpenHouse('Canceled');
    await h.addMember();
    const events = await h.dal.queryCollection(h.eventContext, { $orderby: 'EntityEventSequence asc' });
    expect(events.value.map(event => event.EventTypes)).toEqual([[], ['Canceled'], []]);
  });

  it('returns the same EventTypes each time the same EntityEventSequence is requested', async () => {
    const h = await harness();
    await h.addOpenHouse('Canceled');
    const read = async (): Promise<unknown> =>
      (await h.dal.queryCollection(h.eventContext, { $filter: 'EntityEventSequence eq 1' })).value[0].EventTypes;
    expect(await read()).toEqual(['Canceled']);
    expect(await read()).toEqual(await read());
  });
});

describe('filtering on EventTypes (Section 2.3)', () => {
  it('filters with any and eq, alone and joined to EntityEventSequence and ResourceName', async () => {
    const h = await harness();
    await h.addOpenHouse('Canceled'); // 1
    await h.addOpenHouse('Active'); // 2
    await h.addMember(); // 3
    await h.addOpenHouse('Canceled'); // 4
    const query = async ($filter: string): Promise<ReadonlyArray<number>> =>
      sequencesOf((await h.dal.queryCollection(h.eventContext, { $filter, $orderby: 'EntityEventSequence asc' })).value);

    expect(await query("EventTypes/any(EventType: EventType eq 'Canceled')")).toEqual([1, 4]);
    expect(await query(`EntityEventSequence gt 1 and ${CANCELED}`)).toEqual([4]);
    // any is false for an event with no event types.
    expect(await query("ResourceName eq 'Member' and EventTypes/any(EventType: EventType eq 'Canceled')")).toEqual([]);
  });
});

describe('creating a subscription (Sections 2.4 and 2.5)', () => {
  it('begins a subscription created without EntityEventSequence at the most recent event, and at 0 when the log is empty', async () => {
    const h = await harness();
    expect(accepted(await h.subscriptions.service.create(alice, {})).subscription.sequence).toBe(0);
    await h.addOpenHouse();
    await h.addOpenHouse();
    expect(accepted(await h.subscriptions.service.create(alice, {})).subscription.sequence).toBe(2);
  });

  it('creates a subscription without a CallbackUrl started, and with no secret', async () => {
    const h = await harness();
    const created = accepted(await h.subscriptions.service.create(alice, { EntityEventFilter: CANCELED }));
    expect(created.subscription.active).toBe(true);
    expect(created.issuedSecret).toBeUndefined();
    expect(created.subscription.secret).toBeNull();
  });

  it('creates a subscription with a CallbackUrl stopped, and returns a whsec_ secret of 24 to 64 bytes', async () => {
    const h = await harness();
    const created = accepted(await h.subscriptions.service.create(alice, { CallbackUrl: CALLBACK }));
    expect(created.subscription.active).toBe(false);
    expect(created.issuedSecret).toMatch(/^whsec_/);
    const bytes = Buffer.from((created.issuedSecret ?? '').slice('whsec_'.length), 'base64').length;
    expect(bytes).toBeGreaterThanOrEqual(24);
    expect(bytes).toBeLessThanOrEqual(64);
  });

  it('gives two subscriptions different secrets', async () => {
    const h = await harness();
    const first = accepted(await h.subscriptions.service.create(alice, { CallbackUrl: CALLBACK }));
    const second = accepted(await h.subscriptions.service.create(alice, { CallbackUrl: CALLBACK }));
    expect(first.issuedSecret).not.toBe(second.issuedSecret);
  });

  it('refuses a create request that has a CallbackUrl and sets ActiveYN to true', async () => {
    const h = await harness();
    expect(await h.subscriptions.service.create(alice, { CallbackUrl: CALLBACK, ActiveYN: true })).toMatchObject({
      ok: false,
      status: 400,
      target: 'ActiveYN'
    });
    expect(await h.subscriptions.store.list()).toEqual([]);
  });

  it.each([
    ['a filter that does not parse', { EntityEventFilter: "ResourceName eq eq 'OpenHouse'" }, 'EntityEventFilter'],
    ['a filter on a field the resource does not have', { EntityEventFilter: "NoSuchField eq 'x'" }, 'EntityEventFilter'],
    ['a filter that refers to EntityEventSequence', { EntityEventFilter: 'EntityEventSequence gt 5' }, 'EntityEventFilter'],
    [
      'a SigningSecret the client chose',
      { CallbackUrl: CALLBACK, SigningSecret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw' },
      'SigningSecret'
    ],
    [
      'CallbackCredentialId, which this resource does not have',
      { CallbackUrl: CALLBACK, CallbackCredentialId: 'credentials1234' },
      'CallbackCredentialId'
    ],
    ['an EntityEventSource that cannot be sent as a header', { EntityEventSource: 'two\nlines' }, 'EntityEventSource'],
    ['an http CallbackUrl', { CallbackUrl: 'http://my.api.com/feeds' }, 'CallbackUrl'],
    ['a loopback CallbackUrl', { CallbackUrl: 'https://127.0.0.1/feeds' }, 'CallbackUrl'],
    ['a private-use CallbackUrl', { CallbackUrl: 'https://10.0.0.5/feeds' }, 'CallbackUrl'],
    ['a link-local CallbackUrl', { CallbackUrl: 'https://169.254.169.254/feeds' }, 'CallbackUrl'],
    ['a negative EntityEventSequence', { EntityEventSequence: -1 }, 'EntityEventSequence'],
    ['an ActiveYN that is not a Boolean', { ActiveYN: 'yes' }, 'ActiveYN'],
    ['a field the resource does not have', { Nonsense: 1 }, 'Nonsense']
  ])('refuses %s with 400 and names the field, and creates nothing', async (_name, body, target) => {
    const h = await harness();
    expect(await h.subscriptions.service.create(alice, body)).toMatchObject({ ok: false, status: 400, target });
    expect(await h.subscriptions.store.list()).toEqual([]);
  });

  it('does not mistake the name inside a string literal for a reference to EntityEventSequence', async () => {
    const h = await harness();
    expect((await h.subscriptions.service.create(alice, { EntityEventFilter: "ResourceRecordKey eq 'EntityEventSequence'" })).ok).toBe(
      true
    );
  });

  it('accepts ResourceName eq, the any expression and the two joined by and', async () => {
    const h = await harness();
    for (const filter of ["ResourceName eq 'OpenHouse'", "EventTypes/any(EventType: EventType eq 'Canceled')", CANCELED]) {
      expect((await h.subscriptions.service.create(alice, { EntityEventFilter: filter })).ok).toBe(true);
    }
  });
});

describe('ownership (Section 2.4)', () => {
  it('answers 404 to another client that reads, updates, deletes or pulls a subscription', async () => {
    const h = await harness();
    const { key } = accepted(await h.subscriptions.service.create(alice, {})).subscription;
    const service = h.subscriptions.service;
    expect(await service.read(bob, key)).toMatchObject({ ok: false, status: 404 });
    expect(await service.update(bob, key, { ActiveYN: false })).toMatchObject({ ok: false, status: 404 });
    expect(await service.pull(bob, key, 10, 0)).toMatchObject({ ok: false, status: 404 });
    expect(await service.remove(bob, key)).toMatchObject({ ok: false, status: 404 });
    expect(await service.list(bob)).toEqual([]);
    // Untouched by the refused requests.
    expect((await service.read(alice, key)).ok).toBe(true);
    expect(await isActive(h, key)).toBe(true);
  });

  it('lets a client the server authorizes to administer subscriptions read any of them', async () => {
    const h = await harness();
    const { key } = accepted(await h.subscriptions.service.create(alice, {})).subscription;
    expect((await h.subscriptions.service.read(admin, key)).ok).toBe(true);
    expect(await h.subscriptions.service.list(admin)).toHaveLength(1);
  });
});

describe('updating and deleting (Section 2.5)', () => {
  it('changes nothing when an update is refused', async () => {
    const h = await harness();
    const created = accepted(await h.subscriptions.service.create(alice, { EntityEventFilter: CANCELED, EntityEventSequence: 7 }));
    const { key } = created.subscription;
    expect(await h.subscriptions.service.update(alice, key, { EntityEventSequence: 9, EntityEventFilter: 'not a filter' })).toMatchObject({
      ok: false,
      target: 'EntityEventFilter'
    });
    expect(accepted(await h.subscriptions.service.read(alice, key))).toEqual(created.subscription);
  });

  it('creates the secret when an update first gives a subscription a CallbackUrl, and stops the subscription', async () => {
    const h = await harness();
    const { key } = accepted(await h.subscriptions.service.create(alice, {})).subscription;
    const updated = accepted(await h.subscriptions.service.update(alice, key, { CallbackUrl: CALLBACK }));
    expect(updated.issuedSecret).toMatch(/^whsec_/);
    expect(updated.subscription.active).toBe(false);
  });

  it('discards the secret when an update removes the CallbackUrl', async () => {
    const h = await harness();
    const { key } = accepted(await h.subscriptions.service.create(alice, { CallbackUrl: CALLBACK })).subscription;
    const updated = accepted(await h.subscriptions.service.update(alice, key, { CallbackUrl: null }));
    expect(updated.subscription.secret).toBeNull();
    expect(await h.subscriptions.service.update(alice, key, { SigningSecret: null })).toMatchObject({ ok: false, target: 'SigningSecret' });
  });

  it('stops delivering as soon as a subscription is deleted, and then answers 404', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h);
    await h.addOpenHouse();
    await h.subscriptions.worker.publish();
    expect(h.queue.peek()).toHaveLength(1);

    accepted(await h.subscriptions.service.remove(alice, subscription.key));
    expect(await h.subscriptions.worker.deliver()).toEqual(['dropped']);
    expect(h.deliveries()).toEqual([]);
    expect(await h.subscriptions.service.read(alice, subscription.key)).toMatchObject({ ok: false, status: 404 });
  });
});

describe('pulling events through a subscription (Sections 2.6 and 2.7)', () => {
  const pullSetup = async (): Promise<{ readonly h: Harness; readonly key: string }> => {
    const h = await harness();
    const { key } = accepted(
      await h.subscriptions.service.create(alice, { EntityEventFilter: CANCELED, EntityEventSequence: 0 })
    ).subscription;
    await h.addOpenHouse('Canceled'); // 1
    await h.addOpenHouse('Active'); // 2
    await h.addMember(); // 3
    await h.addOpenHouse('Canceled'); // 4
    await h.addOpenHouse('Canceled'); // 5
    return { h, key };
  };

  it('returns the events that match the filter and follow the position, in ascending order', async () => {
    const { h, key } = await pullSetup();
    const events = accepted(await h.subscriptions.service.pull(alice, key, 100, 0));
    expect(sequencesOf(events)).toEqual([1, 4, 5]);
    expect(
      events.every(event => event.ResourceName === 'OpenHouse' && (event.EventTypes as ReadonlyArray<string>).includes('Canceled'))
    ).toBe(true);
  });

  it('does not move the position when events are read: the same request returns the same events', async () => {
    const { h, key } = await pullSetup();
    const first = accepted(await h.subscriptions.service.pull(alice, key, 100, 0));
    const second = accepted(await h.subscriptions.service.pull(alice, key, 100, 0));
    expect(second).toEqual(first);
    expect(await position(h, key)).toBe(0);
  });

  it('returns only later events after the consumer moves the position', async () => {
    const { h, key } = await pullSetup();
    accepted(await h.subscriptions.service.update(alice, key, { EntityEventSequence: 4 }));
    expect(sequencesOf(accepted(await h.subscriptions.service.pull(alice, key, 100, 0)))).toEqual([5]);
  });

  it('continues with the first later event when the position is no event of the subscription', async () => {
    const { h, key } = await pullSetup();
    // 2 and 3 exist but do not match; the next matching event is 4.
    accepted(await h.subscriptions.service.update(alice, key, { EntityEventSequence: 2 }));
    expect(sequencesOf(accepted(await h.subscriptions.service.pull(alice, key, 100, 0)))).toEqual([4, 5]);
  });

  it('pages with top and skip', async () => {
    const { h, key } = await pullSetup();
    expect(sequencesOf(accepted(await h.subscriptions.service.pull(alice, key, 2, 0)))).toEqual([1, 4]);
    expect(sequencesOf(accepted(await h.subscriptions.service.pull(alice, key, 2, 2)))).toEqual([5]);
  });

  it('returns the empty collection when there are no events', async () => {
    const h = await harness();
    const { key } = accepted(await h.subscriptions.service.create(alice, {})).subscription;
    expect(accepted(await h.subscriptions.service.pull(alice, key, 100, 0))).toEqual([]);
  });

  it('answers a pull of a stopped subscription with a 4XX, keeps its filter and position, and resumes when started', async () => {
    const { h, key } = await pullSetup();
    accepted(await h.subscriptions.service.update(alice, key, { EntityEventSequence: 1 }));
    accepted(await h.subscriptions.service.update(alice, key, { ActiveYN: false }));
    expect(await h.subscriptions.service.pull(alice, key, 100, 0)).toMatchObject({ ok: false, status: 409 });

    const stopped = accepted(await h.subscriptions.service.read(alice, key));
    expect(stopped).toMatchObject({ filter: CANCELED, sequence: 1, active: false });

    accepted(await h.subscriptions.service.update(alice, key, { ActiveYN: true }));
    expect(sequencesOf(accepted(await h.subscriptions.service.pull(alice, key, 100, 0)))).toEqual([4, 5]);
  });

  it('supports the pull for a subscription that has a CallbackUrl', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    expect(sequencesOf(accepted(await h.subscriptions.service.pull(alice, subscription.key, 100, 0)))).toEqual([1]);
  });
});

describe('endpoint verification (Section 2.11)', () => {
  it('sends a signed challenge with no events before any delivery, and starts the subscription when it is answered', async () => {
    const h = await harness();
    await h.addOpenHouse();
    const started = await startedPush(h, { EntityEventSequence: 0 });
    expect(started.subscription.active).toBe(true);

    expect(h.received).toHaveLength(1);
    const [challenge] = h.received;
    expect(challenge.request.url).toBe(CALLBACK);
    expect(Buffer.from(challenge.challenge ?? '', 'base64')).toHaveLength(32);
    expect(challenge.verified).toBe(true);
    expect(challenge.body.value).toEqual([]);
    expect(challenge.body['@reso.context']).toBe('urn:reso:metadata:2.0:resource:entityevent');
  });

  it('sends a new challenge for every request', async () => {
    const h = await harness();
    await startedPush(h);
    await startedPush(h);
    expect(h.received[0].challenge).not.toBe(h.received[1].challenge);
  });

  it.each([['wrong'], ['no-header'], ['redirect'], ['error']] as const)(
    'refuses to start the subscription when the endpoint answers the challenge with: %s',
    async mode => {
      const h = await harness();
      const created = accepted(await h.subscriptions.service.create(alice, { CallbackUrl: CALLBACK, EntityEventSequence: 0 }));
      h.endpointSecrets.unshift(created.issuedSecret ?? '');
      h.answerChallenge(mode);
      await h.addOpenHouse();

      expect(await h.subscriptions.service.update(alice, created.subscription.key, { ActiveYN: true })).toMatchObject({
        ok: false,
        status: 400,
        target: 'CallbackUrl'
      });
      expect(await isActive(h, created.subscription.key)).toBe(false);
      // Nothing is delivered to an endpoint that has not passed verification.
      expect(await h.subscriptions.worker.publish()).toBe(0);
      expect(h.deliveries()).toEqual([]);
    }
  );

  it('refuses to start when the endpoint holds a different secret', async () => {
    const h = await harness();
    const created = accepted(await h.subscriptions.service.create(alice, { CallbackUrl: CALLBACK }));
    h.endpointSecrets.unshift('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw');
    expect((await h.subscriptions.service.update(alice, created.subscription.key, { ActiveYN: true })).ok).toBe(false);
  });

  it('stops the subscription when its CallbackUrl is changed, and verifies the new URL before delivering to it', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    const moved = accepted(await h.subscriptions.service.update(alice, subscription.key, { CallbackUrl: 'https://my.api.com/new' }));
    expect(moved.subscription.active).toBe(false);
    expect(moved.issuedSecret).toBeUndefined();

    await h.addOpenHouse();
    expect(await h.subscriptions.worker.publish()).toBe(0);

    accepted(await h.subscriptions.service.update(alice, subscription.key, { ActiveYN: true }));
    const challenges = h.received.filter(entry => entry.challenge !== undefined);
    expect(challenges.map(entry => entry.request.url)).toEqual([CALLBACK, 'https://my.api.com/new']);
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    expect(h.deliveries().map(entry => entry.request.url)).toEqual(['https://my.api.com/new']);
  });

  it('does not ask again for a URL that already passed, when a stopped subscription is started', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h);
    accepted(await h.subscriptions.service.update(alice, subscription.key, { ActiveYN: false }));
    accepted(await h.subscriptions.service.update(alice, subscription.key, { ActiveYN: true }));
    expect(h.received.filter(entry => entry.challenge !== undefined)).toHaveLength(1);
  });

  it('never puts a challenge on a request that delivers events', async () => {
    const h = await harness();
    await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    expect(h.deliveries()).toHaveLength(1);
    expect(h.deliveries().every(entry => !(HEADER_CHALLENGE in entry.request.headers))).toBe(true);
  });
});

describe('pushing events through a subscription (Section 2.8)', () => {
  it('delivers EntityEvent records only, in RESO Common Format, in ascending order, and moves the position after a 2xx', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, {
      EntityEventFilter: CANCELED,
      EntityEventSequence: 0,
      EntityEventSource: 'OpenHouse Canceled'
    });
    await h.addOpenHouse('Canceled'); // 1
    await h.addOpenHouse('Active'); // 2
    await h.addOpenHouse('Canceled'); // 3

    expect(await h.subscriptions.worker.publish()).toBe(1);
    expect(await h.subscriptions.worker.deliver()).toEqual(['delivered']);

    const [delivery] = h.deliveries();
    expect(delivery.request.headers['Content-Type']).toBe('application/json');
    expect(delivery.body['@reso.context']).toBe('urn:reso:metadata:2.0:resource:entityevent');
    expect(sequencesOf(delivery.body.value)).toEqual([1, 3]);
    // Only fields of the EntityEvent Resource: no data of the record the event refers to.
    for (const event of delivery.body.value) {
      expect(Object.keys(event).sort()).toEqual([
        'EntityEventSequence',
        'EventTypes',
        'ResourceName',
        'ResourceRecordKey',
        'ResourceRecordUrl'
      ]);
      expect(event.EventTypes).toEqual(['Canceled']);
    }
    expect(delivery.request.headers.EntityEventSource).toBe('OpenHouse Canceled');
    expect(await position(h, subscription.key)).toBe(3);
  });

  it('sends no EntityEventSource header when the subscription has no label, and never an Authorization header (Section 2.10)', async () => {
    const h = await harness();
    await startedPush(h, { EntityEventSequence: 0 });
    await startedPush(h, { EntityEventSequence: 0, EntityEventSource: 'labeled' });
    await h.addOpenHouse();
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    const [plain, labeled] = [...h.deliveries()].sort(
      (a, b) => Object.keys(a.request.headers).length - Object.keys(b.request.headers).length
    );
    expect('EntityEventSource' in plain.request.headers).toBe(false);
    expect(labeled.request.headers.EntityEventSource).toBe('labeled');
    // A delivery is authenticated by its signature alone. The challenge carries no Authorization header either.
    expect(h.received.every(entry => !Object.keys(entry.request.headers).some(name => name.toLowerCase() === 'authorization'))).toBe(true);
  });

  it('does not send a later message until the earlier one has succeeded', async () => {
    const h = await harness({ batchSize: 2 });
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    for (let count = 0; count < 5; count += 1) await h.addOpenHouse();
    h.answer(() => ({ status: 500, headers: {} }));

    await h.subscriptions.worker.publish();
    expect(await h.subscriptions.worker.deliver()).toEqual(['retry-scheduled']);
    // While the first message waits for its retry, nothing else is queued or sent for this subscription.
    expect(await h.subscriptions.worker.publish()).toBe(0);
    expect(h.queue.peek()).toHaveLength(1);
    expect(await position(h, subscription.key)).toBe(0);

    h.answer(() => undefined);
    h.advance(3600);
    for (let pass = 0; pass < 3; pass += 1) {
      await h.subscriptions.worker.deliver();
      await h.subscriptions.worker.publish();
    }
    await h.subscriptions.worker.deliver();
    const delivered = h.deliveries().filter(entry => entry.atMs > h.now() - 1000);
    expect(delivered.map(entry => sequencesOf(entry.body.value))).toEqual([[1, 2], [3, 4], [5]]);
    expect(await position(h, subscription.key)).toBe(5);
  });

  it('holds back only the subscription whose endpoint fails', async () => {
    const h = await harness();
    const failing = await startedPush(h, { EntityEventSequence: 0, CallbackUrl: 'https://my.api.com/failing' });
    const healthy = await startedPush(h, { EntityEventSequence: 0, CallbackUrl: 'https://my.api.com/healthy' });
    await h.addOpenHouse();
    h.answer(entry => (entry.request.url.endsWith('/failing') ? { status: 503, headers: {} } : undefined));

    await h.subscriptions.worker.publish();
    expect([...(await h.subscriptions.worker.deliver())].sort()).toEqual(['delivered', 'retry-scheduled']);
    expect(await position(h, healthy.subscription.key)).toBe(1);
    expect(await position(h, failing.subscription.key)).toBe(0);
  });

  it('delivers nothing while a subscription is stopped, and continues after its position when it is started', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse(); // 1
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();

    accepted(await h.subscriptions.service.update(alice, subscription.key, { ActiveYN: false }));
    await h.addOpenHouse(); // 2
    await h.addOpenHouse(); // 3
    expect(await h.subscriptions.worker.publish()).toBe(0);
    expect(await h.subscriptions.worker.deliver()).toEqual([]);
    expect(h.deliveries()).toHaveLength(1);

    accepted(await h.subscriptions.service.update(alice, subscription.key, { ActiveYN: true }));
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    expect(sequencesOf(h.deliveries()[1].body.value)).toEqual([2, 3]);
  });

  it('drops a queued message when the consumer stops the subscription before it is sent', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    await h.subscriptions.worker.publish();
    accepted(await h.subscriptions.service.update(alice, subscription.key, { ActiveYN: false }));
    expect(await h.subscriptions.worker.deliver()).toEqual(['dropped']);
    expect(h.deliveries()).toEqual([]);
  });

  it('continues from the new position when the consumer moves it, and drops the message built for the old one', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse(); // 1
    await h.addOpenHouse(); // 2
    await h.addOpenHouse(); // 3
    await h.subscriptions.worker.publish();
    accepted(await h.subscriptions.service.update(alice, subscription.key, { EntityEventSequence: 2 }));

    expect(await h.subscriptions.worker.deliver()).toEqual(['dropped']);
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    expect(h.deliveries().map(entry => sequencesOf(entry.body.value))).toEqual([[3]]);
  });

  it('delivers through a subscription only events that its owner can read from the EntityEvent Resource', async () => {
    const h = await harness();
    await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse('Canceled');
    await h.addMember();
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    const served = (await h.dal.queryCollection(h.eventContext, { $orderby: 'EntityEventSequence asc' })).value;
    const delivered = h.deliveries()[0].body.value;
    expect(delivered).toEqual(served.map(event => Object.fromEntries(Object.entries(event).filter(([, value]) => value !== null))));
  });
});

describe('signing deliveries (Section 2.9)', () => {
  it('signs every delivery so that the endpoint verifies it with the secret returned at creation', async () => {
    const h = await harness();
    await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();

    const [delivery] = h.deliveries();
    expect(delivery.verified).toBe(true);
    const id = delivery.request.headers[HEADER_ID];
    expect(id).not.toContain('.');
    expect(timestampOf(delivery)).toBe(Math.floor(h.now() / 1000));
    // The signature is over the id, the timestamp and the body exactly as sent.
    expect(signaturesOf(delivery)).toEqual([sign(h.endpointSecrets[0], id, timestampOf(delivery), delivery.request.body)]);
  });

  it('gives two different messages different webhook-id values', async () => {
    const h = await harness();
    await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    await h.addOpenHouse();
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    const ids = h.deliveries().map(entry => entry.request.headers[HEADER_ID]);
    expect(new Set(ids).size).toBe(2);
  });

  it('never returns the secret after the response that created it', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h);
    const updated = accepted(await h.subscriptions.service.update(alice, subscription.key, { EntityEventSource: 'label' }));
    expect(updated.issuedSecret).toBeUndefined();
  });

  it('replaces the secret on request and signs with both secrets during the overlap period, the new one first', async () => {
    const h = await harness({ secretOverlapSeconds: 3600 });
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    const original = h.endpointSecrets[0];

    const replaced = accepted(await h.subscriptions.service.update(alice, subscription.key, { SigningSecret: null }));
    const replacement = replaced.issuedSecret ?? '';
    expect(replacement).toMatch(/^whsec_/);
    expect(replacement).not.toBe(original);
    // Replacing the secret does not stop the subscription.
    expect(replaced.subscription.active).toBe(true);

    await h.addOpenHouse();
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    const [during] = h.deliveries();
    const id = during.request.headers[HEADER_ID];
    expect(signaturesOf(during)).toEqual([
      sign(replacement, id, timestampOf(during), during.request.body),
      sign(original, id, timestampOf(during), during.request.body)
    ]);
    // The endpoint still holds only the old secret, and the delivery still verifies.
    expect(during.verified).toBe(true);
  });

  it('signs with the new secret alone once the overlap period has ended', async () => {
    const h = await harness({ secretOverlapSeconds: 3600 });
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    const replaced = accepted(await h.subscriptions.service.update(alice, subscription.key, { SigningSecret: null }));
    h.advance(3601);
    await h.addOpenHouse();
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    const [after] = h.deliveries();
    expect(signaturesOf(after)).toEqual([
      sign(replaced.issuedSecret ?? '', after.request.headers[HEADER_ID], timestampOf(after), after.request.body)
    ]);
  });
});

describe('failed deliveries and retries (Section 2.12)', () => {
  it('sends the same message again with the same webhook-id and body, a new timestamp and a signature that verifies', async () => {
    const h = await harness({ retryBaseSeconds: 5 });
    await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    h.answer(entry => (h.deliveries().length === 1 && entry.challenge === undefined ? { status: 500, headers: {} } : undefined));

    await h.subscriptions.worker.publish();
    expect(await h.subscriptions.worker.deliver()).toEqual(['retry-scheduled']);
    h.advance(60);
    expect(await h.subscriptions.worker.deliver()).toEqual(['delivered']);

    const [first, second] = h.deliveries();
    expect(second.request.headers[HEADER_ID]).toBe(first.request.headers[HEADER_ID]);
    expect(second.request.body).toBe(first.request.body);
    expect(timestampOf(second)).toBe(timestampOf(first) + 60);
    expect(signaturesOf(second)).not.toEqual(signaturesOf(first));
    expect(second.verified).toBe(true);
  });

  it('does not send again before the time a Retry-After header gives', async () => {
    const h = await harness({ retryBaseSeconds: 1 });
    await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    h.answer(() => ({ status: 429, headers: { 'retry-after': '60' } }));

    await h.subscriptions.worker.publish();
    expect(await h.subscriptions.worker.deliver()).toEqual(['retry-scheduled']);
    h.advance(59);
    expect(await h.subscriptions.worker.deliver()).toEqual([]);
    expect(h.deliveries()).toHaveLength(1);

    h.answer(() => undefined);
    h.advance(1);
    expect(await h.subscriptions.worker.deliver()).toEqual(['delivered']);
    expect(timestampOf(h.deliveries()[1]) - timestampOf(h.deliveries()[0])).toBe(60);
  });

  it('honors a Retry-After given as a date', () => {
    const now = Date.parse('2026-12-03T16:00:00Z');
    expect(retryAfterSeconds('Thu, 03 Dec 2026 16:02:00 GMT', now)).toBe(120);
    expect(retryAfterSeconds('90', now)).toBe(90);
    expect(retryAfterSeconds('Thu, 03 Dec 2026 15:00:00 GMT', now)).toBe(0);
    expect(retryAfterSeconds('soon', now)).toBeUndefined();
    expect(retryAfterSeconds(undefined, now)).toBeUndefined();
  });

  it('increases the delay between attempts, with random variation, up to the maximum', () => {
    expect([1, 2, 3, 4].map(attempt => backoffSeconds(attempt, 5, 3600, 0))).toEqual([5, 10, 20, 40]);
    expect(backoffSeconds(3, 5, 3600, 0.99)).toBeGreaterThan(20);
    expect(backoffSeconds(3, 5, 3600, 0.99)).toBeLessThanOrEqual(25);
    expect(backoffSeconds(30, 5, 3600, 0.5)).toBe(3600);
  });

  it('waits longer before each attempt', async () => {
    const h = await harness({ retryBaseSeconds: 10, maxAttempts: 10 });
    await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    h.answer(() => new Error('connect ECONNREFUSED'));
    await h.subscriptions.worker.publish();

    await h.subscriptions.worker.deliver();
    h.advance(9);
    expect(await h.subscriptions.worker.deliver()).toEqual([]);
    h.advance(4); // 13 s: past 10 s plus at most a quarter
    expect(await h.subscriptions.worker.deliver()).toEqual(['retry-scheduled']);
    h.advance(19);
    expect(await h.subscriptions.worker.deliver()).toEqual([]);
  });

  it('treats a redirect as a failed delivery', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    h.answer(() => ({ status: 307, headers: { location: 'https://elsewhere.example.com/' } }));
    await h.subscriptions.worker.publish();
    expect(await h.subscriptions.worker.deliver()).toEqual(['retry-scheduled']);
    expect(h.deliveries().map(entry => entry.request.url)).toEqual([CALLBACK]);
    expect(await position(h, subscription.key)).toBe(0);
  });

  it('stops the subscription when the endpoint answers 410 Gone, and does not start it again by itself', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    h.answer(() => ({ status: 410, headers: {} }));

    await h.subscriptions.worker.publish();
    expect(await h.subscriptions.worker.deliver()).toEqual(['dead-lettered']);
    expect(await isActive(h, subscription.key)).toBe(false);
    expect(await position(h, subscription.key)).toBe(0);

    // The endpoint answers normally again; the subscription stays stopped until its owner starts it.
    h.answer(() => undefined);
    h.advance(86400);
    await h.addOpenHouse();
    expect(await h.subscriptions.worker.publish()).toBe(0);
    expect(await h.subscriptions.worker.deliver()).toEqual([]);
    expect(await isActive(h, subscription.key)).toBe(false);
    expect(h.deliveries()).toHaveLength(1);
  });

  it('stops the subscription when the attempts are used up, keeps its position, and writes the message to the dead-letter queue', async () => {
    const h = await harness({ maxAttempts: 3, retryBaseSeconds: 1 });
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse(); // 1
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver(); // delivered: position 1

    await h.addOpenHouse(); // 2
    await h.addOpenHouse(); // 3
    h.answer(() => ({ status: 503, headers: {} }));
    await h.subscriptions.worker.publish();
    const results: string[] = [];
    for (let pass = 0; pass < 3; pass += 1) {
      results.push(...(await h.subscriptions.worker.deliver()));
      h.advance(3600);
    }
    expect(results).toEqual(['retry-scheduled', 'retry-scheduled', 'dead-lettered']);
    expect(h.deliveries()).toHaveLength(4);

    expect(await isActive(h, subscription.key)).toBe(false);
    // The position is the last event that was delivered successfully.
    expect(await position(h, subscription.key)).toBe(1);
    expect(h.queue.peek()).toEqual([]);

    const [dead] = h.deadLetter.peek();
    const letter = JSON.parse(dead.body) as DeadLetter;
    expect(letter).toMatchObject({ subscriptionKey: subscription.key, afterSequence: 1, toSequence: 3, attempts: 3 });
    expect(letter.reason).toContain('503');
  });

  it('delivers the events after the kept position once the endpoint recovers and the owner starts the subscription', async () => {
    const h = await harness({ maxAttempts: 1 });
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    await h.addOpenHouse();
    h.answer(() => ({ status: 500, headers: {} }));
    await h.subscriptions.worker.publish();
    expect(await h.subscriptions.worker.deliver()).toEqual(['dead-lettered']);

    h.answer(() => undefined);
    accepted(await h.subscriptions.service.update(alice, subscription.key, { ActiveYN: true }));
    await h.subscriptions.worker.publish();
    expect(await h.subscriptions.worker.deliver()).toEqual(['delivered']);
    // Nothing was lost: the message is built again from the position, not taken from the dead-letter queue.
    expect(sequencesOf(h.deliveries()[1].body.value)).toEqual([1, 2]);
    expect(await position(h, subscription.key)).toBe(2);
  });

  it('counts a connection that cannot be made as a failed delivery', async () => {
    const h = await harness();
    await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    h.answer(() => new Error('connect ECONNREFUSED'));
    await h.subscriptions.worker.publish();
    expect(await h.subscriptions.worker.deliver()).toEqual(['retry-scheduled']);
  });

  it('removes a message that is not a delivery from the queue', async () => {
    const h = await harness();
    await h.queue.send('not json', { groupId: 'x', deduplicationId: 'x' });
    expect(await h.subscriptions.worker.deliver()).toEqual(['dropped']);
    expect(h.queue.peek()).toEqual([]);
  });
});

describe('the delivery loop', () => {
  it('publishes and delivers by itself, woken by each new event, until it is told to stop', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    const controller = new AbortController();
    const failures: unknown[] = [];
    const arrived = new Promise<void>(done => {
      h.answer(entry => {
        if (sequencesOf(entry.body.value).includes(2)) done();
        return undefined;
      });
    });
    const running = h.subscriptions.worker.run(controller.signal, err => {
      failures.push(err);
    });

    await h.addOpenHouse(); // 1
    await h.addOpenHouse(); // 2
    await arrived;
    controller.abort();
    await running;

    expect(h.deliveries().flatMap(entry => sequencesOf(entry.body.value))).toEqual([1, 2]);
    expect(failures).toEqual([]);
    // The loop waited on the queue between events; the clock the test controls never moved.
    expect(h.now()).toBe(START_MS);
    expect((await position(h, subscription.key)) >= 1).toBe(true);
  });

  it('waits on the queue after a pass that failed, and tries again when it is woken', async () => {
    const h = await harness();
    const controller = new AbortController();
    const failures: unknown[] = [];
    // Closing the database makes every pass fail at its first step.
    h.db.close();
    const running = h.subscriptions.worker.run(controller.signal, err => {
      failures.push(err);
      if (failures.length === 2) controller.abort();
    });
    // After the first failure the loop is waiting on the queue, not trying again.
    await vi.waitFor(() => expect(h.queue.waiting()).toBe(1));
    expect(failures).toHaveLength(1);
    h.queue.wake();
    await running;
    expect(failures).toHaveLength(2);
  });

  it('stops within the pass: a message received when it is told to stop is given back, and nothing is sent', async () => {
    const h = await harness();
    await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    await h.subscriptions.worker.publish();
    const controller = new AbortController();
    controller.abort();
    expect(await h.subscriptions.worker.deliver(0, controller.signal)).toEqual(['left-for-later']);
    expect(h.deliveries()).toEqual([]);
    // Given back at once: the next pass delivers it.
    expect(await h.subscriptions.worker.deliver()).toEqual(['delivered']);
  });

  it('ends a long poll when the subscriptions are stopped', async () => {
    const h = await harness();
    h.subscriptions.start();
    await vi.waitFor(() => expect(h.queue.waiting()).toBe(1));
    await h.subscriptions.stop();
    expect(h.queue.waiting()).toBe(0);
  });
});

describe('one message at a time, whatever happens in between (Sections 2.8 and 2.12)', () => {
  it('does not send a second message after a stop, new events and a restart while a retry was waiting, and keeps to the Retry-After', async () => {
    const h = await harness({ retryBaseSeconds: 1 });
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse(); // 1
    h.answer(() => ({ status: 429, headers: { 'retry-after': '60' } }));
    await h.subscriptions.worker.publish();
    expect(await h.subscriptions.worker.deliver()).toEqual(['retry-scheduled']);

    // The consumer stops the subscription, more events arrive, and it starts the subscription again.
    accepted(await h.subscriptions.service.update(alice, subscription.key, { ActiveYN: false }));
    await h.addOpenHouse(); // 2
    accepted(await h.subscriptions.service.update(alice, subscription.key, { ActiveYN: true }));
    h.answer(() => undefined);

    // Before the time the endpoint asked for, nothing is queued and nothing is sent.
    h.advance(30);
    expect(await h.subscriptions.worker.publish()).toBe(0);
    expect(await h.subscriptions.worker.deliver()).toEqual([]);
    expect(h.deliveries()).toHaveLength(1);

    // After it: the message from before the stop is dropped, and one new message carries both events, in order.
    h.advance(30);
    expect(await h.subscriptions.worker.deliver()).toEqual(['dropped']);
    expect(await h.subscriptions.worker.publish()).toBe(1);
    expect(h.queue.peek()).toHaveLength(1);
    expect(await h.subscriptions.worker.deliver()).toEqual(['delivered']);
    expect(h.deliveries().map(entry => sequencesOf(entry.body.value))).toEqual([[1], [1, 2]]);
    expect(timestampOf(h.deliveries()[1]) - timestampOf(h.deliveries()[0])).toBe(60);
    expect(await position(h, subscription.key)).toBe(2);
  });

  it('never has two messages queued for one subscription', async () => {
    const h = await harness();
    await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    expect(await h.subscriptions.worker.publish()).toBe(1);
    await h.addOpenHouse();
    expect(await h.subscriptions.worker.publish()).toBe(0);
    expect(h.queue.peek()).toHaveLength(1);
  });

  it('sends only the message the subscription is waiting on: any other queued message is dropped', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    await h.subscriptions.worker.publish();
    const [queued] = h.queue.peek();
    // The same message under another id, as a second process or an old run might have left it.
    const stray = { ...(JSON.parse(queued.body) as Record<string, unknown>), messageId: 'msg_stray' };
    await h.queue.send(JSON.stringify(stray), { groupId: subscription.key, deduplicationId: 'stray' });
    expect(await h.subscriptions.worker.deliver()).toEqual(['delivered', 'dropped']);
    expect(h.deliveries()).toHaveLength(1);
  });

  it('gives a message its own webhook-id even when it carries the same events as an earlier one', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    // The consumer moves the position back to receive the event again: a new message, so a new id.
    accepted(await h.subscriptions.service.update(alice, subscription.key, { EntityEventSequence: 0 }));
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    const [first, again] = h.deliveries();
    expect(sequencesOf(again.body.value)).toEqual(sequencesOf(first.body.value));
    expect(again.request.headers[HEADER_ID]).not.toBe(first.request.headers[HEADER_ID]);
    expect(again.request.headers[HEADER_ID]).not.toContain('.');
  });

  it('clears a mark that has no message behind it when the server starts', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    // A process that stopped between marking and queuing leaves this behind.
    await h.subscriptions.store.change(subscription.key, () => ({ pendingMessage: 'msg_never_queued' }));
    expect(await h.subscriptions.worker.publish()).toBe(0);
    await h.subscriptions.worker.recover();
    expect(await h.subscriptions.worker.publish()).toBe(1);
  });
});

describe('changes that cross (lost updates)', () => {
  it('does not move a position the consumer changed while the delivery was in the air', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    for (let count = 0; count < 3; count += 1) await h.addOpenHouse();
    h.answer(async () => {
      accepted(await h.subscriptions.service.update(alice, subscription.key, { EntityEventSequence: 1 }));
      return undefined;
    });
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    // The delivery carried events 1 to 3 and was accepted, but the consumer said 1 meanwhile: 1 stands.
    expect(await position(h, subscription.key)).toBe(1);
  });

  it('does not move the position of a subscription the consumer stopped while the delivery was in the air', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    h.answer(async () => {
      accepted(await h.subscriptions.service.update(alice, subscription.key, { ActiveYN: false }));
      return undefined;
    });
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    expect(accepted(await h.subscriptions.service.read(alice, subscription.key))).toMatchObject({ sequence: 0, active: false });
  });

  it('does not stop a subscription the consumer changed while its last attempt was failing', async () => {
    const h = await harness({ maxAttempts: 1 });
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.addOpenHouse();
    h.answer(async () => {
      accepted(await h.subscriptions.service.update(alice, subscription.key, { EntityEventSequence: 1 }));
      return { status: 500, headers: {} };
    });
    await h.subscriptions.worker.publish();
    expect(await h.subscriptions.worker.deliver()).toEqual(['dead-lettered']);
    expect(await isActive(h, subscription.key)).toBe(true);
  });

  it('does not overwrite a delivery that succeeded while an update was being worked out', async () => {
    const h = await harness();
    const created = accepted(await h.subscriptions.service.create(alice, { CallbackUrl: CALLBACK, EntityEventSequence: 0 }));
    h.endpointSecrets.unshift(created.issuedSecret ?? '');
    const { key } = created.subscription;
    // While the endpoint is being verified for the start, the position moves, as a delivery's success moves it.
    h.whileChallenged(async () => {
      h.whileChallenged(async () => undefined);
      await h.subscriptions.store.change(key, () => ({ sequence: 7 }));
    });
    const started = accepted(await h.subscriptions.service.update(alice, key, { ActiveYN: true, EntityEventSource: 'label' }));
    // The update was worked out again from the new state: its own fields are written, and 7 is not taken back to 0.
    expect(started.subscription).toMatchObject({ sequence: 7, active: true, source: 'label' });
    expect(h.received.filter(entry => entry.challenge !== undefined)).toHaveLength(2);
  });
});

describe('ETags and If-Match', () => {
  it("gives the same ETag for the same state and a new one after every change, the producer's included", async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    const read = async (): Promise<string> => etagOf(accepted(await h.subscriptions.service.read(alice, subscription.key)));
    const first = await read();
    expect(first).toMatch(/^W\/"\d+"$/);
    expect(await read()).toBe(first);

    await h.addOpenHouse();
    await h.subscriptions.worker.publish();
    await h.subscriptions.worker.deliver();
    const afterDelivery = await read();
    expect(afterDelivery).not.toBe(first);

    accepted(await h.subscriptions.service.update(alice, subscription.key, { EntityEventSource: 'label' }));
    expect(await read()).not.toBe(afterDelivery);
  });

  it('refuses an update whose If-Match names an earlier version with 412, and changes nothing', async () => {
    const h = await harness();
    const created = accepted(await h.subscriptions.service.create(alice, { EntityEventSequence: 3 }));
    const { key } = created.subscription;
    const stale = etagOf(created.subscription);
    accepted(await h.subscriptions.service.update(alice, key, { EntityEventSequence: 5 }));

    expect(await h.subscriptions.service.update(alice, key, { EntityEventSequence: 9 }, stale)).toMatchObject({
      ok: false,
      status: 412,
      target: 'If-Match'
    });
    expect(await position(h, key)).toBe(5);
  });

  it('makes the update when If-Match names the current version, or is *', async () => {
    const h = await harness();
    const created = accepted(await h.subscriptions.service.create(alice, {}));
    const { key } = created.subscription;
    const second = accepted(await h.subscriptions.service.update(alice, key, { EntityEventSequence: 5 }, etagOf(created.subscription)));
    expect(second.subscription.sequence).toBe(5);
    // The strong form of the same tag matches too: the comparison is weak.
    const strong = etagOf(second.subscription).replace(/^W\//, '');
    expect((await h.subscriptions.service.update(alice, key, { EntityEventSequence: 6 }, strong)).ok).toBe(true);
    expect((await h.subscriptions.service.update(alice, key, { EntityEventSequence: 7 }, '*')).ok).toBe(true);
  });

  it('refuses a delete whose If-Match names an earlier version with 412, and deletes with the current one', async () => {
    const h = await harness();
    const created = accepted(await h.subscriptions.service.create(alice, {}));
    const { key } = created.subscription;
    const updated = accepted(await h.subscriptions.service.update(alice, key, { EntityEventSequence: 5 }));
    expect(await h.subscriptions.service.remove(alice, key, etagOf(created.subscription))).toMatchObject({ ok: false, status: 412 });
    expect((await h.subscriptions.service.read(alice, key)).ok).toBe(true);
    expect((await h.subscriptions.service.remove(alice, key, etagOf(updated.subscription))).ok).toBe(true);
  });

  it('refuses an update with 412 when the subscription changes while the update is being worked out', async () => {
    const h = await harness();
    const created = accepted(await h.subscriptions.service.create(alice, { CallbackUrl: CALLBACK }));
    h.endpointSecrets.unshift(created.issuedSecret ?? '');
    const { key } = created.subscription;
    h.whileChallenged(async () => {
      await h.subscriptions.store.change(key, () => ({ sequence: 7 }));
    });
    // The client named a version; it was current when the request arrived and is not when the change is written.
    const outcome = await h.subscriptions.service.update(alice, key, { ActiveYN: true }, etagOf(created.subscription));
    expect(outcome).toMatchObject({ ok: false, status: 412 });
    expect(await isActive(h, key)).toBe(false);
  });
});

describe('signing secrets at rest', () => {
  const storedSecrets = (h: Harness): ReadonlyArray<Record<string, unknown>> =>
    h.db.prepare('SELECT * FROM "EntityEventSubscription"').all() as ReadonlyArray<Record<string, unknown>>;

  it('stores the secret encrypted: the secret itself is nowhere in the row', async () => {
    const h = await harness();
    const created = accepted(await h.subscriptions.service.create(alice, { CallbackUrl: CALLBACK }));
    const issued = created.issuedSecret ?? '';
    const [row] = storedSecrets(h);
    expect(String(row.SubscriptionSecret)).toMatch(/^enc\.v1\./);
    expect(JSON.stringify(row)).not.toContain(issued);
    expect(JSON.stringify(row)).not.toContain(issued.slice('whsec_'.length));
    // What the service hands back is the stored form too, never the secret.
    expect(created.subscription.secret).toBe(row.SubscriptionSecret);
  });

  it('stores the replaced secret encrypted as well, during the overlap', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h);
    const replaced = accepted(await h.subscriptions.service.update(alice, subscription.key, { SigningSecret: null }));
    const [row] = storedSecrets(h);
    expect(String(row.SubscriptionPreviousSecret)).toMatch(/^enc\.v1\./);
    expect(JSON.stringify(row)).not.toContain(h.endpointSecrets[0]);
    expect(JSON.stringify(row)).not.toContain(replaced.issuedSecret ?? '');
  });

  it('with no key configured, refuses a subscription with a CallbackUrl at create and at update, and still serves pull', async () => {
    const { secretKey: _none, ...withoutKey } = defaultSettings;
    const keyless = await createHarness({}, withoutKey);
    open.push(keyless);
    expect(keyless.subscriptions.protectsSecrets).toBe(false);

    expect(await keyless.subscriptions.service.create(alice, { CallbackUrl: CALLBACK })).toMatchObject({
      ok: false,
      status: 400,
      target: 'CallbackUrl'
    });
    const pull = accepted(await keyless.subscriptions.service.create(alice, { EntityEventSequence: 0 }));
    await keyless.addOpenHouse();
    expect(sequencesOf(accepted(await keyless.subscriptions.service.pull(alice, pull.subscription.key, 10, 0)))).toEqual([1]);
    expect(await keyless.subscriptions.service.update(alice, pull.subscription.key, { CallbackUrl: CALLBACK })).toMatchObject({
      ok: false,
      status: 400,
      target: 'CallbackUrl'
    });
    expect(await keyless.subscriptions.store.list()).toHaveLength(1);
  });

  it('never uses a secret that is stored unencrypted: the subscription cannot be started until the secret is replaced', async () => {
    const h = await harness();
    const created = accepted(await h.subscriptions.service.create(alice, { CallbackUrl: CALLBACK, EntityEventSequence: 0 }));
    const { key } = created.subscription;
    // As a server from before encryption would have left it.
    await h.subscriptions.store.change(key, () => ({ secret: created.issuedSecret ?? '' }));
    h.endpointSecrets.unshift(created.issuedSecret ?? '');

    expect(await h.subscriptions.service.update(alice, key, { ActiveYN: true })).toMatchObject({
      ok: false,
      status: 400,
      target: 'SigningSecret'
    });
    expect(h.received).toEqual([]);

    // Replacing it puts the subscription right. The unreadable one is dropped, not kept for an overlap.
    const replaced = accepted(await h.subscriptions.service.update(alice, key, { SigningSecret: null }));
    expect(replaced.subscription.previousSecret).toBeNull();
    h.endpointSecrets.unshift(replaced.issuedSecret ?? '');
    expect((await h.subscriptions.service.update(alice, key, { ActiveYN: true })).ok).toBe(true);
  });

  it('stops a started subscription whose secret can no longer be opened, without sending anything unsigned', async () => {
    const h = await harness();
    const { subscription } = await startedPush(h, { EntityEventSequence: 0 });
    await h.subscriptions.store.change(subscription.key, () => ({ secret: 'enc.v1.b3RoZXI.-.AAAA.AAAA.AAAA' }));
    await h.addOpenHouse();
    await h.subscriptions.worker.publish();
    expect(await h.subscriptions.worker.deliver()).toEqual(['dead-lettered']);
    expect(h.deliveries()).toEqual([]);
    expect(await isActive(h, subscription.key)).toBe(false);
  });
});
