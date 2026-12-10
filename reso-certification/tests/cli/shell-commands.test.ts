/**
 * Commands at the signed-in shell's prompt: splitting a line into words, telling a command from a question, the
 * session's credentials for a command, and running one as a child of the same CLI. The child process is a stand-in;
 * the contract is what the shell starts it with and how it answers. Tokens are synthetic.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import {
  type ForkCommand,
  type ForkedCommand,
  INTERRUPTED_EXIT,
  SERVICES_RENEW_BEFORE_MS,
  type ShellCredentials,
  classifyLine,
  commandEnvironment,
  runCliCommand,
  sessionCredentials,
  splitCommandLine
} from '../../src/cli/shell-commands.js';
import {
  DEFAULT_RESO_SERVICES_URL,
  SHELL_TOKEN_ANSWER,
  SHELL_TOKEN_REQUEST,
  SIGNED_IN_SHELL_VARIABLE
} from '../../src/cli/signed-in-shell.js';

const API = 'https://cert-api.example.org';
const ACCESS = 'SENTINEL-session-access-token';
const SERVICES = 'SENTINEL-services-token';

describe('splitting a line into words', () => {
  it.each([
    ['cloud status', ['cloud', 'status']],
    ['  cloud    status  ', ['cloud', 'status']],
    ['restore --report "a b" c', ['restore', '--report', 'a b', 'c']],
    [`a 'b "c" d'`, ['a', 'b "c" d']],
    ['a\\ b', ['a b']],
    ['"a\\"b"', ['a"b']],
    ['a ""', ['a', '']],
    ['echo $HOME ~ *', ['echo', '$HOME', '~', '*']]
  ])('%s', (line, words) => {
    expect(splitCommandLine(line)).toEqual({ ok: true, words });
  });

  it('names an unclosed quote and a trailing backslash', () => {
    expect(splitCommandLine('a "b')).toEqual({ ok: false, problem: 'The double quote is not closed.' });
    expect(splitCommandLine("a 'b")).toEqual({ ok: false, problem: 'The single quote is not closed.' });
    expect(splitCommandLine('a b\\')).toEqual({ ok: false, problem: 'The line ends with a backslash.' });
  });
});

describe('telling a command from a question', () => {
  const commands = new Set(['cloud', 'restore', 'validate', 'ask', 'shell']);

  it('runs a line that starts with a command, with or without reso-cert', () => {
    expect(classifyLine('cloud status --json', commands)).toEqual({ kind: 'command', argv: ['cloud', 'status', '--json'] });
    expect(classifyLine('reso-cert restore --help', commands)).toEqual({ kind: 'command', argv: ['restore', '--help'] });
  });

  it('asks anything else, and always a line ending in a question mark', () => {
    expect(classifyLine('What does restore do', commands)).toEqual({ kind: 'question', text: 'What does restore do' });
    expect(classifyLine('validate this payload?', commands)).toEqual({ kind: 'question', text: 'validate this payload?' });
    expect(classifyLine('Cloud runs, how do they work', commands)).toEqual({ kind: 'question', text: 'Cloud runs, how do they work' });
  });

  it("keeps ask in the shell's conversation, and says where the person already is for shell", () => {
    expect(classifyLine('ask what is a lockbox', commands)).toEqual({ kind: 'question', text: 'what is a lockbox' });
    expect(classifyLine('ask', commands)).toEqual({ kind: 'problem', message: 'Type a question after ask.' });
    expect(classifyLine('reso-cert shell', commands)).toEqual({ kind: 'already-in-shell' });
  });

  it('names what is wrong with a command line it cannot split, and a bare reso-cert', () => {
    expect(classifyLine('restore --report "unfinished', commands)).toEqual({ kind: 'problem', message: 'The double quote is not closed.' });
    expect(classifyLine('reso-cert', commands)).toEqual({ kind: 'problem', message: 'Type a command after reso-cert, or /help.' });
  });
});

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

describe("the session's credentials for a command", () => {
  const mint = (responses: ReadonlyArray<Response>) => {
    const queue = [...responses];
    return vi.fn<typeof fetch>(async () => queue.shift() ?? json(500, {}));
  };

  it('gives the Cert API the session access token itself', async () => {
    const credentials = sessionCredentials({ authorization: async () => `Bearer ${ACCESS}`, apiOrigin: API, fetch: mint([]) });
    await expect(credentials.token('cert-api')).resolves.toBe(ACCESS);
  });

  it('asks the Cert API for a services token on the session, as the desktop does, with no client secret', async () => {
    const fetch = mint([json(200, { access_token: SERVICES, expires_in: 3600 })]);
    const onSecret = vi.fn();
    const credentials = sessionCredentials({ authorization: async () => `Bearer ${ACCESS}`, apiOrigin: API, fetch, onSecret });

    await expect(credentials.token('services')).resolves.toBe(SERVICES);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = fetch.mock.calls[0] ?? [];
    expect(url).toBe(`${API}/api/v1/oauth/token`);
    expect(init).toMatchObject({ method: 'POST', redirect: 'manual', body: 'grant_type=client_credentials' });
    expect(init?.headers).toMatchObject({ Authorization: `Bearer ${ACCESS}`, 'Content-Type': 'application/x-www-form-urlencoded' });
    expect(onSecret).toHaveBeenCalledWith(SERVICES);
  });

  it('keeps the services token until shortly before it lapses, then asks again', async () => {
    const clock = { now: 1_000_000 };
    const fetch = mint([
      json(200, { access_token: SERVICES, expires_in: 600 }),
      json(200, { access_token: `${SERVICES}-2`, expires_in: 600 })
    ]);
    const credentials = sessionCredentials({
      authorization: async () => `Bearer ${ACCESS}`,
      apiOrigin: API,
      fetch,
      now: () => clock.now
    });
    await credentials.token('services');
    clock.now += 600_000 - SERVICES_RENEW_BEFORE_MS - 1;
    await expect(credentials.token('services')).resolves.toBe(SERVICES);
    clock.now += 1;
    await expect(credentials.token('services')).resolves.toBe(`${SERVICES}-2`);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("names the Cert API's refusal without the session token", async () => {
    const fetch = mint([json(401, { error: 'invalid_client', error_description: 'No provider for this user.' })]);
    const credentials = sessionCredentials({ authorization: async () => `Bearer ${ACCESS}`, apiOrigin: API, fetch });
    const failure = await credentials.token('services').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      'The Cert API did not grant a RESO Services token for this sign-in (HTTP 401: invalid_client, No provider for this user.).'
    );
    expect((failure as Error).message).not.toContain(ACCESS);
  });

  it('refuses a redirect from the token endpoint rather than following it', async () => {
    const fetch = mint([new Response(null, { status: 302, headers: { Location: 'https://elsewhere.example.org/' } })]);
    const credentials = sessionCredentials({ authorization: async () => `Bearer ${ACCESS}`, apiOrigin: API, fetch });
    await expect(credentials.token('services')).rejects.toThrow('(HTTP 302)');
  });
});

/** A started command that records what it was started with and what it was sent. */
const fakeFork = () => {
  const started: { entry: string; argv: ReadonlyArray<string>; env: NodeJS.ProcessEnv; stdio: unknown }[] = [];
  const sent: unknown[] = [];
  const emitter = new EventEmitter();
  const state = { connected: true };
  const child: ForkedCommand = {
    get connected() {
      return state.connected;
    },
    send: (message, callback) => {
      sent.push(message);
      callback(null);
      return true;
    },
    on: (event: string, listener: (...args: never[]) => void) => emitter.on(event, listener)
  };
  const fork: ForkCommand = (entry, argv, options) => {
    started.push({ entry, argv, env: options.env, stdio: options.stdio });
    return child;
  };
  return { fork, started, sent, emit: (event: string, ...args: unknown[]) => emitter.emit(event, ...args), state };
};

const credentialsOf = (tokens: Partial<Record<'cert-api' | 'services', string>>): ShellCredentials => ({
  token: async kind => {
    const token = tokens[kind];
    if (token === undefined) throw new Error(`No ${kind} token here.`);
    return token;
  }
});

const flush = () => new Promise(resolve => setImmediate(resolve));

describe('running a command', () => {
  it('starts the same CLI with the words typed, the sign-in origin and no token in its environment', async () => {
    const child = fakeFork();
    const running = runCliCommand({
      argv: ['cloud', 'status'],
      entry: '/cli/index.js',
      apiOrigin: API,
      credentials: credentialsOf({ 'cert-api': ACCESS, services: SERVICES }),
      env: { PATH: '/bin' },
      fork: child.fork
    });
    child.emit('exit', 0, null);
    await expect(running).resolves.toBe(0);

    const [start] = child.started;
    expect(start?.entry).toBe('/cli/index.js');
    expect(start?.argv).toEqual(['cloud', 'status']);
    expect(start?.stdio).toEqual(['ignore', 'inherit', 'inherit', 'ipc']);
    expect(start?.env[SIGNED_IN_SHELL_VARIABLE]).toBe(API);
    expect(start?.env.RESO_SERVICES_URL).toBe(DEFAULT_RESO_SERVICES_URL);
    expect(JSON.stringify(start)).not.toContain(ACCESS);
    expect(JSON.stringify(start)).not.toContain(SERVICES);
  });

  it('answers each token request by its id, and a refusal in words', async () => {
    const child = fakeFork();
    const running = runCliCommand({
      argv: ['cloud', 'status'],
      entry: '/cli/index.js',
      apiOrigin: API,
      credentials: credentialsOf({ services: SERVICES }),
      fork: child.fork
    });
    child.emit('message', { type: SHELL_TOKEN_REQUEST, id: 'r1', kind: 'services' });
    child.emit('message', { type: SHELL_TOKEN_REQUEST, id: 'r2', kind: 'cert-api' });
    child.emit('message', { type: 'something-else', id: 'r3' });
    await flush();
    expect(child.sent).toEqual([
      { type: SHELL_TOKEN_ANSWER, id: 'r1', ok: true, token: SERVICES },
      { type: SHELL_TOKEN_ANSWER, id: 'r2', ok: false, message: 'No cert-api token here.' }
    ]);
    child.emit('exit', 0, null);
    await running;
  });

  it('does not answer a command that has already ended', async () => {
    const child = fakeFork();
    const running = runCliCommand({
      argv: ['cloud'],
      entry: '/e',
      apiOrigin: API,
      credentials: credentialsOf({ services: SERVICES }),
      fork: child.fork
    });
    child.emit('message', { type: SHELL_TOKEN_REQUEST, id: 'late', kind: 'services' });
    child.state.connected = false;
    await flush();
    expect(child.sent).toEqual([]);
    child.emit('exit', 0, null);
    await running;
  });

  it("resolves the command's exit code, 130 when it was stopped with Ctrl-C, and keeps a set services address", async () => {
    const failing = fakeFork();
    const first = runCliCommand({
      argv: ['restore'],
      entry: '/e',
      apiOrigin: API,
      credentials: credentialsOf({}),
      env: { RESO_SERVICES_URL: 'https://services.example.org' },
      fork: failing.fork
    });
    failing.emit('exit', 2, null);
    await expect(first).resolves.toBe(2);
    expect(failing.started[0]?.env.RESO_SERVICES_URL).toBe('https://services.example.org');

    const stopped = fakeFork();
    const second = runCliCommand({ argv: ['core'], entry: '/e', apiOrigin: API, credentials: credentialsOf({}), fork: stopped.fork });
    stopped.emit('exit', null, 'SIGINT');
    await expect(second).resolves.toBe(INTERRUPTED_EXIT);
  });

  it('rejects when the command could not be started', async () => {
    const broken = fakeFork();
    const running = runCliCommand({ argv: ['cloud'], entry: '/e', apiOrigin: API, credentials: credentialsOf({}), fork: broken.fork });
    broken.emit('error', new Error('spawn failed'));
    await expect(running).rejects.toThrow('spawn failed');
  });
});

describe('the environment a command starts with', () => {
  it('adds the sign-in origin and a default services address to what the shell has, and nothing else', () => {
    const env = commandEnvironment({ HOME: '/home/p', RESO_SERVICES_URL: '  ' }, API);
    expect(env).toEqual({ HOME: '/home/p', [SIGNED_IN_SHELL_VARIABLE]: API, RESO_SERVICES_URL: DEFAULT_RESO_SERVICES_URL });
  });
});
