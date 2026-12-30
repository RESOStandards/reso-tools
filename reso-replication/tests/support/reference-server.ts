/**
 * A reference server for tests: SQLite in a temporary folder, with the committed seed loaded.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createApp, loadConfig } from '@reso-standards/reso-reference-server';

const referenceServerFile = (name: string): string => {
  const entry = createRequire(import.meta.url).resolve('@reso-standards/reso-reference-server');
  return join(dirname(dirname(entry)), name);
};

export const ADMIN_TOKEN = 'admin-token';

export interface Running {
  readonly base: string;
  readonly close: () => Promise<void>;
}

export const serve = async (): Promise<Running> => {
  // Vitest sets BASE_URL for Vite; the server would take it as its public base and write next links as `//Property`.
  Reflect.deleteProperty(process.env, 'BASE_URL');
  const dir = await mkdtemp(join(tmpdir(), 'engine-reference-'));
  const config = loadConfig({
    dbBackend: 'sqlite',
    sqliteDbPath: join(dir, 'test.db'),
    metadataPath: referenceServerFile('server-metadata.json')
  });
  const instance = await createApp({ config });
  const server = instance.app.listen(0, '127.0.0.1');
  await new Promise<void>(done => server.once('listening', () => done()));
  const { port } = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  const seeded = await fetch(`${base}/admin/seed`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${ADMIN_TOKEN}` },
    body: '{}'
  });
  if (!seeded.ok) throw new Error(`seed failed: ${seeded.status} ${await seeded.text()}`);
  return {
    base,
    close: async () => {
      await new Promise<void>(done => server.close(() => done()));
      instance.cleanup();
      await rm(dir, { recursive: true, force: true });
    }
  };
};
