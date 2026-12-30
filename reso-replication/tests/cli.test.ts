/**
 * The `reso-replicate` command line against the reference server: replicate into a state directory and resume, audit
 * after a delete, read events by consumer, and the exit codes.
 */

import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type CliIo, EXIT, runCli } from '../src/cli/command.js';
import { ENGINE_FILES } from '../src/output/files.js';
import { ADMIN_TOKEN, type Running, serve } from './support/reference-server.js';

const state: { server?: Running; dir?: string } = {};

beforeAll(async () => {
  state.server = await serve();
  state.dir = await mkdtemp(join(tmpdir(), 'engine-cli-'));
}, 60_000);

afterAll(async () => {
  await state.server?.close();
  if (state.dir) await rm(state.dir, { recursive: true, force: true });
});

const base = (): string => {
  if (!state.server) throw new Error('no server');
  return state.server.base;
};
const dir = (name: string): string => {
  if (!state.dir) throw new Error('no folder');
  return join(state.dir, name);
};

const cli = async (...argv: ReadonlyArray<string>) => {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { stdout: line => out.push(line), stderr: line => err.push(line), env: {} };
  const code = await runCli(argv, io);
  const lines = out.filter(line => line.startsWith('{')).map(line => JSON.parse(line) as Record<string, unknown>);
  return { code, out, err, lines, result: lines.find(line => line.type === 'result') };
};

const REPLICATE = (): ReadonlyArray<string> => [
  'replicate',
  '--url',
  base(),
  '--state',
  dir('state'),
  '--models',
  'Property',
  '--strategies',
  'next-link',
  '--expand',
  'none',
  '--page-size',
  '20',
  '--validate',
  '--out',
  dir('out'),
  '--json'
];

describe('the command line', () => {
  it('exits 2 with the usage for a missing command, an unknown command or an unknown option', async () => {
    expect((await cli()).code).toBe(EXIT.usage);
    expect((await cli('replicat')).code).toBe(EXIT.usage);
    const unknown = await cli('replicate', '--url', 'http://127.0.0.1:9', '--nope');
    expect(unknown.code).toBe(EXIT.usage);
    expect(unknown.err.join('\n')).toContain('Commands');
    expect((await cli('replicate')).err[0]).toContain('--url is required');
  });

  it('replicates into a state directory, writes the report files and resumes', async () => {
    const first = await cli(...REPLICATE());
    expect(first.code, first.err.join('\n')).toBe(EXIT.done);
    expect(first.result).toMatchObject({
      status: 'complete',
      resumed: false,
      walks: 1,
      walksSkipped: 0,
      recordsRead: 50,
      recordsHeld: 50,
      recordsWithErrors: 0
    });
    expect(first.lines.filter(line => line.type === 'page').length).toBeGreaterThan(1);
    for (const name of Object.values(ENGINE_FILES)) expect(existsSync(join(dir('out'), name)), name).toBe(true);

    const again = await cli(...REPLICATE());
    expect(again.code).toBe(EXIT.done);
    expect(again.result).toMatchObject({ status: 'complete', resumed: true, walks: 1, walksSkipped: 1, recordsRead: 0, recordsHeld: 50 });
    // The files a resumed run writes describe only what it read, and say so.
    const summary = JSON.parse(readFileSync(join(dir('out'), ENGINE_FILES.replication), 'utf8')) as { Resumed?: unknown };
    expect(summary.Resumed).toBe(true);
  });

  it('audits the records held after a delete on the server', async () => {
    const page = (await (await fetch(`${base()}/Property?$select=ListingKey&$top=1`)).json()) as {
      value: ReadonlyArray<{ ListingKey: string }>;
    };
    const key = page.value[0]?.ListingKey;
    const deleted = await fetch(`${base()}/Property('${key}')`, { method: 'DELETE', headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
    expect(deleted.status).toBeLessThan(300);

    const audit = await cli('audit', '--url', base(), '--state', dir('state'), '--model', 'Property', '--json');
    expect(audit.code, audit.err.join('\n')).toBe(EXIT.done);
    expect(audit.result).toMatchObject({ status: 'complete', method: 'keys', added: 0, removed: 1 });
  });

  it('reads events by consumer, and moves its position only on --commit', async () => {
    const read = (...extra: ReadonlyArray<string>) => cli('events', '--state', dir('state'), '--consumer', 'reader', '--json', ...extra);
    const peek = await read();
    expect(peek.code).toBe(EXIT.done);
    const events = peek.lines.filter(line => line.type === 'event');
    // One event per record: 49 upserts for the records held, and a delete for the one the audit removed.
    expect(events.length).toBe(50);
    expect(events.filter(event => event.kind === 'delete').length).toBe(1);
    expect((await read()).lines.filter(line => line.type === 'event').length).toBe(50);

    const committed = await read('--commit', '--limit', '30');
    expect(committed.result).toMatchObject({ events: 30, committed: true });
    const rest = await read('--commit');
    expect(rest.result).toMatchObject({ events: 20, committed: true });
    expect((await read()).result).toMatchObject({ events: 0, committed: false });
  });

  it('exits 4 for a model that cannot be audited', async () => {
    const audit = await cli('audit', '--url', base(), '--state', dir('state'), '--model', 'Nope', '--json');
    expect(audit.code).toBe(EXIT.notAuditable);
  });

  it('writes a line per walk and a result line as text', async () => {
    const text = await cli('replicate', '--url', base(), '--models', 'Member', '--strategies', 'next-link', '--expand', 'none');
    expect(text.code, text.err.join('\n')).toBe(EXIT.done);
    expect(text.out.some(line => line.startsWith('next-link:Member: done'))).toBe(true);
    expect(text.out[text.out.length - 1]).toMatch(/^complete: 1 walk \(0 skipped, 0 failed\)/);
  });
});
