/**
 * The version the server reports at initialize is the package's version.
 *
 * The two are written in two places: `package.json`, which npm publishes, and the server's constructor, which is what
 * a client is told. Nothing else keeps them equal, and a release that bumps one and not the other reports the wrong
 * version to every client. The check is on what comes back over stdio.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const packagePath = require.resolve('../package.json');
const entry = join(dirname(packagePath), 'dist', 'index.js');

describe('the version a client is told', () => {
  it.runIf(existsSync(entry))('is the version in package.json', () => {
    const request = `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'version-test', version: '0' } }
    })}\n`;
    const stdout = execFileSync('node', [entry], { input: request, encoding: 'utf8', timeout: 20_000, stdio: ['pipe', 'pipe', 'ignore'] });
    const reply = stdout
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as { result?: { serverInfo?: { version?: string } } })
      .find(message => message.result?.serverInfo !== undefined);
    const declared = (JSON.parse(readFileSync(packagePath, 'utf8')) as { version: string }).version;

    expect(reply?.result?.serverInfo?.version).toBe(declared);
  });
});
