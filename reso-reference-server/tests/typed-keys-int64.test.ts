/**
 * Keys read by their metadata type, exact Edm.Int64 values above 2^53 and `IEEE754Compatible`, through a whole server.
 *
 * Every test runs on SQLite. The same tests run on PostgreSQL and MongoDB when a server is given:
 *
 *   TYPED_KEYS_POSTGRES_URL=postgresql://user:password@127.0.0.1:5432/postgres
 *   TYPED_KEYS_MONGODB_URL=mongodb://127.0.0.1:27017
 *
 * Each run makes its own database on that server and drops it afterwards. Without the variable the backend is skipped.
 *
 * Bodies are read as text or with `parseExact`, which keeps the digits of any integer a JavaScript number cannot hold:
 * a plain `JSON.parse` would round what the server sent and hide the very error these tests are for.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BACKENDS, FIRST_SEQUENCE, type TypedKeyServer, removeTypedKeyServer, startTypedKeyServer } from './helpers/typed-key-server.js';

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

const IEEE = 'application/json;IEEE754Compatible=true';
const IEEE_CONTENT_TYPE = 'application/json;IEEE754Compatible=true;charset=utf-8';
const PLAIN_CONTENT_TYPE = 'application/json; charset=utf-8';

/** The nth sequence the server writes, counting from 0, as digits. */
const sequence = (n: number): string => (FIRST_SEQUENCE + BigInt(n)).toString();

/** A key above 2^53 for the resource with a numeric key. */
const WIDGET_KEY = '16306586587758601';
/** An Edm.Int64 value above 2^53 that a JavaScript number would round (to ...596). */
const SERIAL = '16306586587758597';

const records = (answer: { readonly json: Record<string, unknown> }): ReadonlyArray<Record<string, unknown>> =>
  Array.isArray(answer.json.value) ? (answer.json.value as ReadonlyArray<Record<string, unknown>>) : [];

for (const { backend, url, available } of BACKENDS) {
  describe.skipIf(!available)(`typed keys and exact Int64 on ${backend}`, () => {
    let server: TypedKeyServer & Parameters<typeof removeTypedKeyServer>[0];
    const get = (path: string, headers?: Record<string, string>) => server.request('GET', path, { headers });
    const send = (method: string, path: string, body: string, headers?: Record<string, string>) =>
      server.request(method, path, { body, headers });

    // The data every test reads. Each write is one event, so the log is: sequence(0) gadget a, sequence(1) gadget
    // O'Brien, sequence(2) the widget, sequence(3) and sequence(4) the two parts.
    // The statuses of those writes, checked by the first test: a failed write then shows as one failed test, and the
    // tests after it still run and say what else is wrong.
    const setup: number[] = [];
    beforeAll(async () => {
      server = await startTypedKeyServer(backend, url);
      const writes: ReadonlyArray<readonly [string, string]> = [
        // The Int64 value is a bare JSON number above 2^53: the server has to keep its digits from the request on.
        ["/Gadget('a')", `{"Name":"first","Serial":${SERIAL},"Price":12.5,"Rating":4.25}`],
        ["/Gadget('O''Brien')", '{"Name":"quoted","Serial":7,"Price":3}'],
        [`/Widget(${WIDGET_KEY})`, '{"Name":"numeric"}'],
        ["/Part('p1')", `{"WidgetKey":${WIDGET_KEY},"GadgetKey":"a","Count":${SERIAL}}`],
        ["/Part('p2')", `{"WidgetKey":${WIDGET_KEY},"GadgetKey":"a","Count":2}`]
      ];
      for (const [path, body] of writes) setup.push((await send('PATCH', path, body)).status);
    });

    it('writes the records the tests read', () => {
      expect(setup).toEqual([200, 200, 200, 200, 200]);
    });

    afterAll(async () => {
      if (server !== undefined) await removeTypedKeyServer(server);
    });

    describe('a numeric key', () => {
      it('is read without quotes', async () => {
        const answer = await get(`/EntityEvent(${sequence(1)})`);
        expect(answer.status).toBe(200);
        expect(answer.json.EntityEventSequence).toBe(sequence(1));
        expect(answer.json.ResourceRecordKey).toBe("O'Brien");
      });

      it('is refused in quotes: 400 with an OData error', async () => {
        const answer = await get(`/EntityEvent('${sequence(1)}')`);
        expect(answer.status).toBe(400);
        expect(answer.contentType).toBe(PLAIN_CONTENT_TYPE);
        expect(JSON.stringify(answer.json.error)).toContain('Edm.Int64');
        expect(JSON.stringify(answer.json.error)).toContain('without quotes');
      });

      it('is refused when it is not a number, is empty or is out of range: 400', async () => {
        expect((await get('/EntityEvent(abc)')).status).toBe(400);
        expect((await get('/EntityEvent()')).status).toBe(400);
        expect((await get('/EntityEvent(1.5)')).status).toBe(400);
        expect((await get('/EntityEvent(9223372036854775808)')).status).toBe(400);
        expect((await get('/EntityEvent(%ZZ)')).status).toBe(400);
      });

      it('is 404 when it is well formed and no record has it', async () => {
        const answer = await get('/EntityEvent(5)');
        expect(answer.status).toBe(404);
        expect(answer.contentType).toBe(PLAIN_CONTENT_TYPE);
        expect((answer.json.error as Record<string, unknown>).code).toBe('40400');
        expect((await get(`/EntityEvent(${sequence(900)})`)).status).toBe(404);
      });

      it('may be named: Resource(KeyField=value)', async () => {
        expect((await get(`/EntityEvent(EntityEventSequence=${sequence(0)})`)).json.EntityEventSequence).toBe(sequence(0));
        expect((await get(`/EntityEvent(ResourceName=${sequence(0)})`)).status).toBe(400);
      });

      it('is written without quotes in @odata.id and @odata.editLink', async () => {
        const answer = await get(`/EntityEvent(${sequence(0)})`);
        expect(answer.json['@odata.id']).toBe(`${server.base}/EntityEvent(${sequence(0)})`);
        expect(answer.json['@odata.editLink']).toBe(`${server.base}/EntityEvent(${sequence(0)})`);
      });

      it('reads, updates and deletes a record of a writable resource, and is refused in quotes for each', async () => {
        const read = await get(`/Widget(${WIDGET_KEY})`);
        expect(read.status).toBe(200);
        expect(read.json.WidgetKey).toBe(WIDGET_KEY);
        expect(read.json['@odata.id']).toBe(`${server.base}/Widget(${WIDGET_KEY})`);
        expect((await get(`/Widget('${WIDGET_KEY}')`)).status).toBe(400);
        // One apart from the key and the same once rounded to a double: an exact comparison finds nothing.
        expect((await get('/Widget(16306586587758600)')).status).toBe(404);

        expect((await send('PATCH', `/Widget('${WIDGET_KEY}')`, '{"Name":"quoted"}')).status).toBe(400);
        const updated = await send('PATCH', `/Widget(${WIDGET_KEY})`, '{"Name":"renamed"}');
        expect(updated.status).toBe(200);
        expect(updated.json.Name).toBe('renamed');
        expect(updated.json.WidgetKey).toBe(WIDGET_KEY);
        expect(updated.location).toBe(`${server.base}/Widget(${WIDGET_KEY})`);

        // A record made only to be deleted, so the tests that read the first one do not depend on order.
        expect((await send('PATCH', '/Widget(42)', '{"Name":"short-lived"}')).status).toBe(200);
        expect((await server.request('DELETE', "/Widget('42')")).status).toBe(400);
        expect((await server.request('DELETE', '/Widget(42)')).status).toBe(204);
        expect((await server.request('DELETE', '/Widget(42)')).status).toBe(404);
        expect((await get('/Widget(42)')).status).toBe(404);
      });

      it('leads to the related records on a navigation property path', async () => {
        const answer = await get(`/Widget(${WIDGET_KEY})/Parts?$orderby=PartKey`);
        expect(answer.status).toBe(200);
        expect(records(answer).map(part => part.PartKey)).toEqual(['p1', 'p2']);
        expect(records(answer)[0].WidgetKey).toBe(WIDGET_KEY);
        expect((await get(`/Widget('${WIDGET_KEY}')/Parts`)).status).toBe(400);
        expect((await get('/Widget(77)/Parts')).status).toBe(404);
      });

      it('writes the record URL of an event without quotes', async () => {
        const answer = await get(`/EntityEvent(${sequence(2)})`);
        expect(answer.json.ResourceName).toBe('Widget');
        expect(answer.json.ResourceRecordKey).toBe(WIDGET_KEY);
        expect(String(answer.json.ResourceRecordUrl)).toMatch(new RegExp(`/Widget\\(${WIDGET_KEY}\\)$`));
      });
    });

    describe('a string key', () => {
      it('is read in single quotes', async () => {
        const answer = await get("/Gadget('a')");
        expect(answer.status).toBe(200);
        expect(answer.json.GadgetKey).toBe('a');
        expect(answer.json['@odata.id']).toBe(`${server.base}/Gadget('a')`);
      });

      it('is refused without quotes, even when it looks like a number: 400', async () => {
        expect((await get('/Gadget(a)')).status).toBe(400);
        const answer = await get('/Gadget(123)');
        expect(answer.status).toBe(400);
        expect(JSON.stringify(answer.json.error)).toContain('Edm.String');
        expect(JSON.stringify(answer.json.error)).toContain('single quotes');
      });

      it('carries a single quote doubled, in the request and in the links it gets back', async () => {
        const answer = await get("/Gadget('O''Brien')");
        expect(answer.status).toBe(200);
        expect(answer.json.GadgetKey).toBe("O'Brien");
        expect(answer.json['@odata.id']).toBe(`${server.base}/Gadget('O''Brien')`);
        expect((await get("/Gadget('O%27%27Brien')")).json.GadgetKey).toBe("O'Brien");
        // One quote alone ends the literal early: malformed.
        expect((await get("/Gadget('O'Brien')")).status).toBe(400);
        const event = await get(`/EntityEvent(${sequence(1)})`);
        expect(String(event.json.ResourceRecordUrl)).toMatch(/\/Gadget\('O''Brien'\)$/);
      });

      it('is 404 when no record has it', async () => {
        expect((await get("/Gadget('missing')")).status).toBe(404);
        // A quoted number is a string, and a fine key for a string-keyed resource.
        expect((await get("/Gadget('123')")).status).toBe(404);
      });

      it('updates and deletes by the quoted key and refuses the bare one', async () => {
        expect((await send('PATCH', '/Gadget(a)', '{"Name":"bare"}')).status).toBe(400);
        const updated = await send('PATCH', "/Gadget('a')", '{"Name":"renamed"}');
        expect(updated.status).toBe(200);
        expect(updated.json.Name).toBe('renamed');
        expect(updated.location).toBe(`${server.base}/Gadget('a')`);

        expect((await send('PATCH', "/Gadget('gone')", '{"Name":"short-lived"}')).status).toBe(200);
        expect((await server.request('DELETE', '/Gadget(gone)')).status).toBe(400);
        expect((await server.request('DELETE', "/Gadget('gone')")).status).toBe(204);
        expect((await server.request('DELETE', "/Gadget('gone')")).status).toBe(404);
      });

      it('leads to the related records on a navigation property path', async () => {
        const answer = await get("/Gadget('a')/Parts?$orderby=PartKey");
        expect(answer.status).toBe(200);
        expect(records(answer).map(part => part.PartKey)).toEqual(['p1', 'p2']);
        expect((await get('/Gadget(a)/Parts')).status).toBe(400);
        expect((await get("/Gadget('missing')/Parts")).status).toBe(404);
      });
    });

    describe('the read-only EntityEvent Resource', () => {
      // The write routes of a read-only resource are not registered, so a write falls through to the application's
      // answer for an unknown route. That is 404 whichever way the key is written, before and after this change.
      // A write to a read-only resource is 405 Method Not Allowed, with the Allow header and an OData error, whatever
      // form the key is in: the method is refused before the key is read.
      it('refuses writes: 405 with Allow and an OData error, and the event is unchanged', async () => {
        const { '@odata.etag': _etagBefore, ...before } = (await get(`/EntityEvent(${sequence(0)})`)).json;
        const writes: ReadonlyArray<readonly [string, string, string | undefined]> = [
          ['POST', '/EntityEvent', '{"ResourceName":"x"}'],
          ['PUT', `/EntityEvent(${sequence(0)})`, '{"ResourceName":"x"}'],
          ['PATCH', `/EntityEvent(${sequence(0)})`, '{"ResourceName":"x"}'],
          ['PATCH', `/EntityEvent('${sequence(0)}')`, '{"ResourceName":"x"}'],
          ['DELETE', `/EntityEvent(${sequence(0)})`, undefined]
        ];
        for (const [method, path, body] of writes) {
          const answer = await server.request(method, path, body === undefined ? {} : { body });
          const error = answer.json.error as { readonly code?: string; readonly message?: string } | undefined;
          expect([method, path, answer.status, error?.code]).toEqual([method, path, 405, '40500']);
          expect(error?.message).toContain(method);
        }
        expect((await fetch(`${server.base}/EntityEvent(${sequence(0)})`, { method: 'DELETE' })).headers.get('allow')).toBe('GET');
        const { '@odata.etag': _etagAfter, ...after } = (await get(`/EntityEvent(${sequence(0)})`)).json;
        expect(after).toEqual(before);
        expect(after.ResourceName).toBe('Gadget');
      });
    });

    describe('Edm.Int64 above 2^53', () => {
      it('starts the sequence where ENTITY_EVENT_SEQUENCE_START says and counts on exactly', async () => {
        const answer = await get('/EntityEvent?$orderby=EntityEventSequence&$top=5');
        expect(records(answer).map(event => event.EntityEventSequence)).toEqual([0, 1, 2, 3, 4].map(sequence));
        // The digits are in the body as a JSON number, not as a string.
        expect(answer.text).toContain(`"EntityEventSequence":${sequence(0)},`);
        expect(answer.contentType).toBe(PLAIN_CONTENT_TYPE);
      });

      it('compares a $filter literal exactly', async () => {
        const sequences = async (filter: string): Promise<ReadonlyArray<unknown>> => {
          const answer = await get(`/EntityEvent?$filter=${encodeURIComponent(filter)}&$orderby=EntityEventSequence&$top=3&$count=true`);
          expect(answer.status).toBe(200);
          return records(answer).map(event => event.EntityEventSequence);
        };
        // sequence(0) rounds down to an even double: compared as doubles, `gt sequence(0)` would also return sequence(0).
        expect(await sequences(`EntityEventSequence gt ${sequence(0)}`)).toEqual([sequence(1), sequence(2), sequence(3)]);
        expect(await sequences(`EntityEventSequence ge ${sequence(0)}`)).toEqual([sequence(0), sequence(1), sequence(2)]);
        expect(await sequences(`EntityEventSequence eq ${sequence(2)}`)).toEqual([sequence(2)]);
        expect(await sequences(`EntityEventSequence lt ${sequence(2)}`)).toEqual([sequence(0), sequence(1)]);
        expect(await sequences(`EntityEventSequence le ${sequence(0)}`)).toEqual([sequence(0)]);
        expect(await sequences(`EntityEventSequence in (${sequence(0)},${sequence(2)})`)).toEqual([sequence(0), sequence(2)]);
        expect(await sequences(`EntityEventSequence ne ${sequence(0)} and EntityEventSequence lt ${sequence(3)}`)).toEqual([
          sequence(1),
          sequence(2)
        ]);
      });

      it('answers 400 for an integer literal no Edm.Int64 can hold', async () => {
        expect((await get('/EntityEvent?$filter=EntityEventSequence gt 99999999999999999999')).status).toBe(400);
      });

      it('stores a value from a request body exactly and returns it exactly', async () => {
        const answer = await get("/Gadget('a')");
        expect(answer.json.Serial).toBe(SERIAL);
        expect(answer.text).toContain(`"Serial":${SERIAL}`);
        const found = await get(`/Gadget?$filter=Serial eq ${SERIAL}&$select=GadgetKey,Serial`);
        expect(records(found).map(gadget => gadget.GadgetKey)).toEqual(['a']);
        // The neighbors that round to the same double are different integers.
        expect(records(await get('/Gadget?$filter=Serial eq 16306586587758596'))).toEqual([]);
        expect(records(await get('/Gadget?$filter=Serial eq 16306586587758598'))).toEqual([]);
      });

      it('returns it exactly inside an expanded record', async () => {
        const answer = await get("/Gadget('a')?$expand=Parts");
        const parts = [...(answer.json.Parts as ReadonlyArray<Record<string, unknown>>)].sort((a, b) =>
          String(a.PartKey).localeCompare(String(b.PartKey))
        );
        expect(parts.map(part => [part.PartKey, part.Count, part.WidgetKey])).toEqual([
          ['p1', SERIAL, WIDGET_KEY],
          ['p2', 2, WIDGET_KEY]
        ]);
      });

      it('leaves integers within the safe range as they were', async () => {
        const answer = await get("/Gadget('O''Brien')");
        expect(answer.json.Serial).toBe(7);
        expect(answer.text).toContain('"Serial":7');
      });
    });

    describe('IEEE754Compatible', () => {
      it('is off unless asked for: every number is a JSON number, the count included', async () => {
        const answer = await get('/Gadget?$filter=GadgetKey eq %27a%27&$count=true');
        expect(answer.contentType).toBe(PLAIN_CONTENT_TYPE);
        expect(answer.text).toContain('"@odata.count":1');
        expect(answer.text).toContain(`"Serial":${SERIAL}`);
        expect(records(answer)[0].Price).toBe(12.5);
        const off = await get("/Gadget('a')", { Accept: 'application/json;IEEE754Compatible=false' });
        expect(off.contentType).toBe(PLAIN_CONTENT_TYPE);
        expect(off.json.Price).toBe(12.5);
      });

      it('from Accept: Edm.Int64, Edm.Decimal and the count are strings, and the Content-Type says so', async () => {
        const answer = await get('/Gadget?$filter=GadgetKey eq %27a%27&$count=true', { Accept: IEEE });
        expect(answer.status).toBe(200);
        expect(answer.contentType).toBe(IEEE_CONTENT_TYPE);
        expect(answer.json['@odata.count']).toBe('1');
        const [gadget] = records(answer);
        expect(gadget.Serial).toBe(SERIAL);
        expect(answer.text).toContain(`"Serial":"${SERIAL}"`);
        expect(gadget.Price).toBe('12.5');
        // Edm.Double is not one of the two types: still a JSON number.
        expect(gadget.Rating).toBe(4.25);
      });

      it('from $format, which also goes into the next link', async () => {
        const answer = await get(`/EntityEvent?$count=true&$orderby=EntityEventSequence&$format=${encodeURIComponent(IEEE)}`, {
          Prefer: 'odata.maxpagesize=2'
        });
        expect(answer.contentType).toBe(IEEE_CONTENT_TYPE);
        expect(answer.text).toContain(`"EntityEventSequence":"${sequence(0)}"`);
        expect(typeof answer.json['@odata.count']).toBe('string');
        expect(String(answer.json['@odata.nextLink'])).toContain(`$format=${encodeURIComponent(IEEE)}`);
      });

      it('on a single record, an expanded record and a navigation property path', async () => {
        const single = await get(`/EntityEvent(${sequence(0)})`, { Accept: IEEE });
        expect(single.contentType).toBe(IEEE_CONTENT_TYPE);
        expect(single.text).toContain(`"EntityEventSequence":"${sequence(0)}"`);
        // The key in a link is a key literal, not a JSON value: still bare.
        expect(single.json['@odata.id']).toBe(`${server.base}/EntityEvent(${sequence(0)})`);

        const expanded = await get("/Gadget('a')?$expand=Parts", { Accept: IEEE });
        expect((expanded.json.Parts as ReadonlyArray<Record<string, unknown>>).map(part => part.Count).sort()).toEqual(
          [SERIAL, '2'].sort()
        );

        const path = await get(`/Widget(${WIDGET_KEY})/Parts?$count=true&$orderby=PartKey`, { Accept: IEEE });
        expect(path.contentType).toBe(IEEE_CONTENT_TYPE);
        expect(path.json['@odata.count']).toBe('2');
        expect(records(path).map(part => part.Count)).toEqual([SERIAL, '2']);
        expect(records(path)[0].WidgetKey).toBe(WIDGET_KEY);
        expect(path.text).toContain(`"WidgetKey":"${WIDGET_KEY}"`);
      });

      it('accepts strings for Edm.Int64 and Edm.Decimal in a request body whose Content-Type carries it', async () => {
        const written = await send('PATCH', "/Gadget('s')", '{"Name":"strings","Serial":"16306586587758599","Price":"19.75"}', {
          'Content-Type': IEEE,
          Accept: IEEE
        });
        expect(written.status).toBe(200);
        expect(written.contentType).toBe(IEEE_CONTENT_TYPE);
        expect(written.json.Serial).toBe('16306586587758599');
        // Read back without the parameter: the same values, as JSON numbers.
        const read = await get("/Gadget('s')");
        expect(read.text).toContain('"Serial":16306586587758599');
        expect(read.json.Price).toBe(19.75);
      });

      it('refuses those strings when the Content-Type does not carry it', async () => {
        const answer = await send('PATCH', "/Gadget('t')", '{"Name":"strings","Serial":"16306586587758599"}');
        expect(answer.status).toBe(400);
        expect((await get("/Gadget('t')")).status).toBe(404);
      });
    });
  });
}
