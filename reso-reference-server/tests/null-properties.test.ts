/**
 * A property with no value is served as `null` on every backend, never left out.
 *
 * The SQL backends return every column. MongoDB stores only the properties a record has, so a property with no value
 * was missing from its responses. OData 4.01 leaves one out only when a client asks for `omit-values=nulls` and the
 * response says it applied it (Protocol, 8.2.8.6).
 *
 * SQLite always runs. PostgreSQL and MongoDB run when their URL is given:
 *   TYPED_KEYS_POSTGRES_URL=postgresql://user:password@127.0.0.1:5432/postgres
 *   TYPED_KEYS_MONGODB_URL=mongodb://127.0.0.1:27017
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BACKENDS, type TypedKeyServer, removeTypedKeyServer, startTypedKeyServer } from './helpers/typed-key-server.js';

const records = (answer: { readonly json: Record<string, unknown> }): ReadonlyArray<Record<string, unknown>> =>
  Array.isArray(answer.json.value) ? (answer.json.value as ReadonlyArray<Record<string, unknown>>) : [];

for (const { backend, url, available } of BACKENDS) {
  describe.skipIf(!available)(`a property with no value on ${backend}`, () => {
    let server: TypedKeyServer & Parameters<typeof removeTypedKeyServer>[0];
    const get = (path: string) => server.request('GET', path);

    // A gadget with only a name, and a part with only the gadget it belongs to.
    const setup: number[] = [];
    beforeAll(async () => {
      server = await startTypedKeyServer(backend, url);
      setup.push((await server.request('PATCH', "/Gadget('a')", { body: '{"Name":"only a name"}' })).status);
      setup.push((await server.request('PATCH', "/Part('p1')", { body: '{"GadgetKey":"a"}' })).status);
    });

    afterAll(async () => {
      if (server !== undefined) await removeTypedKeyServer(server);
    });

    it('writes the records the tests read', () => {
      expect(setup).toEqual([200, 200]);
    });

    it('is null in a collection', async () => {
      const [gadget] = records(await get("/Gadget?$filter=GadgetKey eq 'a'"));
      expect(gadget).toMatchObject({ GadgetKey: 'a', Name: 'only a name', Serial: null, Price: null, Rating: null });
    });

    it('is null in a record read by its key', async () => {
      const answer = await get("/Gadget('a')");
      expect(answer.status).toBe(200);
      expect(answer.json).toMatchObject({ GadgetKey: 'a', Name: 'only a name', Serial: null, Price: null, Rating: null });
    });

    it('is null when selected, and a property not selected is still left out', async () => {
      const [gadget] = records(await get("/Gadget?$filter=GadgetKey eq 'a'&$select=Name,Serial"));
      expect(gadget).toMatchObject({ Name: 'only a name', Serial: null });
      expect(gadget).not.toHaveProperty('Price');
    });

    it('is null in an expanded record', async () => {
      const answer = await get("/Gadget('a')?$expand=Parts");
      const parts = answer.json.Parts as ReadonlyArray<Record<string, unknown>>;
      expect(parts).toHaveLength(1);
      expect(parts[0]).toMatchObject({ PartKey: 'p1', GadgetKey: 'a', WidgetKey: null, Count: null });
    });
  });
}
