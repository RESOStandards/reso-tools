/**
 * `authorize` with the RESO flag signs a person in to RESO with an emailed code, so `ask` works without an API
 * credential.
 *
 * What is worth holding still. The code reaches the server only as the answer to a prompt the MCP client shows, never
 * as a tool argument and never in a result. A client that cannot prompt gets a message and causes no request at all.
 * The sign-in is kept in memory, renewed while it is used and revoked when the server stops. A person the Cert API
 * refuses member services to is told so and keeps no sign-in. And `ask` uses the sign-in before any other credential,
 * handing it to the command through the environment only.
 *
 * Everything here talks to a stand-in for the Cert API on the loopback address, with made-up values. Nothing contacts a
 * RESO service, and no credentials file is opened.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { type Server as HttpServer, type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ASK_NO_CREDENTIAL_MESSAGE,
  ASK_SIGN_IN_ENDED_MESSAGE,
  ASK_TOOL_NAME,
  type AskRunInput,
  type AskRunResult,
  ENV_CERTIFICATION_API_KEY,
  ENV_CERT_API_TOKEN,
  ENV_RESO_CLIENT_ID,
  ENV_RESO_CLIENT_SECRET,
  ENV_RESO_TOKEN_URI,
  askCommandArgs,
  createAskHandler
} from '../src/ask.js';
import { ARG_EMAIL, ARG_RESO, AUTHORIZE_TOOL_NAME, CREDENTIAL_ARG_NAMES } from '../src/auth-env.js';
import { CODE_FIELD, codePromptFor } from '../src/code-prompt.js';
import { handlers } from '../src/handlers.js';
import { SERVER_INSTRUCTIONS } from '../src/instructions.js';
import { RENEW_BEFORE_MS, type ResoSessionStore, createResoSessionStore, openResoSession } from '../src/reso-session.js';
import { DEFAULT_CERT_API_ORIGIN, SESSION_PATH, SIGN_IN_MODE } from '../src/reso-sign-in-transport.js';
import {
  type CodePrompt,
  type CodePromptAnswer,
  MAX_CODE_ATTEMPTS,
  RESO_EMAIL_REQUIRED_MESSAGE,
  RESO_NO_PROMPT_MESSAGE,
  createResoSignInHandler
} from '../src/reso-sign-in.js';
import { INPUT_CLOSED_EVENTS, SHUTDOWN_SIGNALS, type ShutdownHost, endSessionOnShutdown } from '../src/shutdown.js';
import { allTools } from '../src/tools.js';

const require = createRequire(import.meta.url);
const packageRoot = dirname(require.resolve('../package.json'));

const EMAIL = 'person@example.com';
const FULL_NAME = 'Made Up Person';
const RIGHT_CODE = '246810';
const WRONG_CODE = '135791';
const OPENED_SIGN_IN = 'made-up-opened-sign-in';
const MADE_UP_SUBJECT = 'made-up-subject';
const MADE_UP_REFRESH = 'made-up-refresh-value';
const EXPIRES_IN_SECONDS = 3600;
const CODE_REFUSED = 'Made-up refusal: that code is not the one that was sent.';
const MEMBERS_ONLY = { code: 'desktop_not_available', message: 'Made-up refusal: member services are for RESO members.' };
const QUESTION = 'What does StandardStatus mean?';

/** An access value shaped as the transport expects, three dotted parts with the subject in the second, built here so no literal token is in the source. */
const madeUpAccess = (label: string): string =>
  [`made-up-${label}`, Buffer.from(JSON.stringify({ sub: MADE_UP_SUBJECT })).toString('base64url'), 'made-up-part'].join('.');

const FIRST_ACCESS = madeUpAccess('first');
const RENEWED_ACCESS = madeUpAccess('renewed');

interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly bearerSeen: string;
  readonly body: Record<string, unknown>;
}

interface CertApiBehavior {
  /** What `GET /session` answers. Default: the person, signed in. */
  readonly session?: { readonly status: number; readonly body: Record<string, unknown> };
  /** The status `POST /session/refresh` answers with. Default 200. */
  readonly refreshStatus?: number;
}

interface CertApiStandIn {
  readonly origin: string;
  readonly seen: ReadonlyArray<SeenRequest>;
  readonly server: HttpServer;
  readonly to: (method: string, path: string) => ReadonlyArray<SeenRequest>;
}

const LOGIN = `${SESSION_PATH}/login`;
const VERIFY = `${SESSION_PATH}/verify`;
const REFRESH = `${SESSION_PATH}/refresh`;

/** A stand-in for the Cert API's session routes on 127.0.0.1 that records each request. */
const startCertApi = async (behavior: CertApiBehavior = {}): Promise<CertApiStandIn> => {
  const seen: SeenRequest[] = [];
  const answer = (request: SeenRequest): { readonly status: number; readonly body: Record<string, unknown> } => {
    if (request.method === 'POST' && request.path === LOGIN) return { status: 200, body: { session: OPENED_SIGN_IN } };
    if (request.method === 'POST' && request.path === VERIFY) {
      return request.body.code === RIGHT_CODE && request.body.session === OPENED_SIGN_IN
        ? { status: 200, body: { accessToken: FIRST_ACCESS, refreshToken: MADE_UP_REFRESH, expiresIn: EXPIRES_IN_SECONDS } }
        : { status: 401, body: { message: CODE_REFUSED } };
    }
    if (request.method === 'POST' && request.path === REFRESH) {
      const status = behavior.refreshStatus ?? 200;
      return { status, body: status === 200 ? { accessToken: RENEWED_ACCESS, expiresIn: EXPIRES_IN_SECONDS } : {} };
    }
    if (request.method === 'GET' && request.path === SESSION_PATH) {
      return behavior.session ?? { status: 200, body: { authenticated: true, email: EMAIL, fullName: FULL_NAME, isAdmin: false } };
    }
    if (request.method === 'DELETE' && request.path === SESSION_PATH) return { status: 200, body: {} };
    return { status: 404, body: {} };
  };
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const recorded: SeenRequest = {
        method: request.method ?? '',
        path: request.url ?? '',
        bearerSeen: request.headers.authorization ?? '',
        body: text === '' ? {} : (JSON.parse(text) as Record<string, unknown>)
      };
      seen.push(recorded);
      const { status, body } = answer(recorded);
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    server,
    to: (method, path) => seen.filter(request => request.method === method && request.path === path)
  };
};

/** A prompt that answers as told, in order, and records the message shown each time. */
const scriptedPrompt = (
  ...answers: ReadonlyArray<CodePromptAnswer>
): { readonly shown: ReadonlyArray<string>; readonly prompt: CodePrompt } => {
  const shown: string[] = [];
  return {
    shown,
    prompt: async message => {
      shown.push(message);
      return answers[shown.length - 1] ?? { kind: 'canceled' };
    }
  };
};

const typed = (code: string): CodePromptAnswer => ({ kind: 'code', code });

/** A runner for `ask` that records what it was given, so no process starts. */
const recordingRunner = (
  result: Partial<AskRunResult> = {}
): { readonly calls: ReadonlyArray<AskRunInput>; readonly run: (input: AskRunInput) => Promise<AskRunResult> } => {
  const calls: AskRunInput[] = [];
  return {
    calls,
    run: async input => {
      calls.push(input);
      return { exitCode: 0, stdout: JSON.stringify({ answer: 'An answer.' }), stderr: '', timedOut: false, ...result };
    }
  };
};

const running: HttpServer[] = [];

const certApi = async (behavior: CertApiBehavior = {}): Promise<CertApiStandIn> => {
  const standIn = await startCertApi(behavior);
  running.push(standIn.server);
  return standIn;
};

afterEach(() => {
  for (const server of running.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

/** A sign-in handler against the stand-in, with a store of its own. */
const signInAt = (
  api: CertApiStandIn,
  overrides: { readonly now?: () => number } = {}
): { readonly sessions: ResoSessionStore; readonly signIn: ReturnType<typeof createResoSignInHandler> } => {
  const sessions = createResoSessionStore();
  return { sessions, signIn: createResoSignInHandler({ apiOrigin: api.origin, fetch, sessions, ...overrides }) };
};

const RESO_ARGS = { [ARG_RESO]: true, [ARG_EMAIL]: EMAIL };

describe('authorize takes a flag for RESO and an email, and nothing a code could go in', () => {
  const tool = allTools.find(candidate => candidate.name === AUTHORIZE_TOOL_NAME);
  const properties = (tool?.inputSchema.properties ?? {}) as Record<string, { readonly type: string; readonly description: string }>;

  it('adds the flag and the email to the arguments it already had, and requires none of them', () => {
    expect(Object.keys(properties).sort()).toEqual([...CREDENTIAL_ARG_NAMES, 'scope', ARG_RESO, ARG_EMAIL].sort());
    expect(properties[ARG_RESO].type).toBe('boolean');
    expect(properties[ARG_EMAIL].type).toBe('string');
    expect(tool?.inputSchema.required).toEqual([]);
  });

  it('tells an AI client to pass the email and the flag, and never a code', () => {
    expect(tool?.description).toMatch(/signs the person in to RESO/);
    expect(tool?.description).toMatch(/the MCP client itself prompts/);
    expect(tool?.description).toMatch(/never ask for the code in the chat and never pass one/i);
    expect(properties[ARG_EMAIL].description).toMatch(/not a secret/);
    expect(SERVER_INSTRUCTIONS).toMatch(/never into the chat/);
  });

  it('signs in at the Cert API the command line signs in at, in its mode', () => {
    expect(DEFAULT_CERT_API_ORIGIN).toBe('https://cert-api.reso.org');
    expect(SIGN_IN_MODE).toBe('cli');
  });
});

describe('the flag routes authorize to the RESO sign-in', () => {
  // Both calls stop before anything is sent, so the real handler can be called here with no stand-in.
  it('asks for the email when the flag comes without one', async () => {
    const result = await handlers[AUTHORIZE_TOOL_NAME]({ [ARG_RESO]: true });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(RESO_EMAIL_REQUIRED_MESSAGE);
  });

  it('takes the flag as the word a client that sends text would send', async () => {
    const result = await handlers[AUTHORIZE_TOOL_NAME]({ [ARG_RESO]: 'true', [ARG_EMAIL]: EMAIL });

    expect(result.content[0].text).toBe(RESO_NO_PROMPT_MESSAGE);
  });

  it('sends the code request, with the email and the command line mode, only when the flag is set', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    await signIn(RESO_ARGS, { promptForCode: scriptedPrompt({ kind: 'declined' }).prompt });

    expect(api.to('POST', LOGIN)).toHaveLength(1);
    expect(api.to('POST', LOGIN)[0].body).toEqual({ email: EMAIL, mode: SIGN_IN_MODE });
  });
});

describe('the code is taken only through the prompt', () => {
  it('signs in with the code the person typed into the prompt, and keeps the sign-in', async () => {
    const api = await certApi();
    const { sessions, signIn } = signInAt(api);
    const asked = scriptedPrompt(typed(RIGHT_CODE));
    const result = await signIn(RESO_ARGS, { promptForCode: asked.prompt });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toMatch(`Signed in to RESO as ${FULL_NAME} (${EMAIL}).`);
    expect(asked.shown).toHaveLength(1);
    expect(asked.shown[0]).toContain(EMAIL);
    expect(api.to('POST', VERIFY)[0].body).toEqual({ email: EMAIL, code: RIGHT_CODE, session: OPENED_SIGN_IN, mode: SIGN_IN_MODE });
    expect(api.to('GET', SESSION_PATH)[0].bearerSeen).toBe(`Bearer ${FIRST_ACCESS}`);
    expect(sessions.current()?.email).toBe(EMAIL);
  });

  it('returns no code and no token', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    const result = await signIn(RESO_ARGS, { promptForCode: scriptedPrompt(typed(RIGHT_CODE)).prompt });
    const returned = JSON.stringify(result);

    for (const secret of [RIGHT_CODE, FIRST_ACCESS, MADE_UP_REFRESH, OPENED_SIGN_IN]) expect(returned).not.toContain(secret);
  });

  it('masks the code and the tokens even if the Cert API were to repeat them in a refusal', async () => {
    const said = `Made-up refusal that repeats ${RIGHT_CODE}, ${FIRST_ACCESS} and ${MADE_UP_REFRESH}.`;
    const api = await certApi({ session: { status: 403, body: { code: MEMBERS_ONLY.code, message: said } } });
    const { signIn } = signInAt(api);
    const result = await signIn(RESO_ARGS, { promptForCode: scriptedPrompt(typed(RIGHT_CODE)).prompt });

    expect(result.content[0].text).toMatch(/Made-up refusal that repeats \*\*\*, \*\*\* and \*\*\*\./);
  });

  it('ignores a code passed as an argument: nothing is checked until the prompt is answered', async () => {
    const api = await certApi();
    const { sessions, signIn } = signInAt(api);
    const result = await signIn({ ...RESO_ARGS, code: RIGHT_CODE }, { promptForCode: scriptedPrompt({ kind: 'declined' }).prompt });

    expect(result.isError).toBe(true);
    expect(api.to('POST', VERIFY)).toHaveLength(0);
    expect(sessions.current()).toBeUndefined();
  });
});

describe('a client that cannot prompt', () => {
  it('gets the fallback, and no request is made', async () => {
    const api = await certApi();
    const { sessions, signIn } = signInAt(api);
    const result = await signIn(RESO_ARGS, {});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(RESO_NO_PROMPT_MESSAGE);
    expect(api.seen).toHaveLength(0);
    expect(sessions.current()).toBeUndefined();
  });

  it('is pointed to the credentials file, and told not to collect or relay the code', () => {
    expect(RESO_NO_PROMPT_MESSAGE).toMatch(/no code was requested and nothing was sent/);
    expect(RESO_NO_PROMPT_MESSAGE).toMatch(/do not ask the person to type the code in the chat/i);
    expect(RESO_NO_PROMPT_MESSAGE).toMatch(/do not pass one in a tool call/);
    expect(RESO_NO_PROMPT_MESSAGE).toMatch(/--credentials <path>/);
    for (const name of [ENV_RESO_TOKEN_URI, ENV_RESO_CLIENT_ID, ENV_RESO_CLIENT_SECRET]) expect(RESO_NO_PROMPT_MESSAGE).toContain(name);
  });
});

describe('a prompt that is not answered with a code', () => {
  const outcomes: ReadonlyArray<readonly [string, CodePrompt, RegExp]> = [
    ['declined', async () => ({ kind: 'declined' }), /declined the prompt/],
    ['closed', async () => ({ kind: 'canceled' }), /closed without a code/],
    [
      'failed',
      async () => {
        throw new Error(`a client error that repeats ${RIGHT_CODE}`);
      },
      /did not return an answer/
    ]
  ];

  it.each(outcomes)('keeps no sign-in and checks no code when the prompt is %s', async (_name, promptForCode, said) => {
    const api = await certApi();
    const { sessions, signIn } = signInAt(api);
    const result = await signIn(RESO_ARGS, { promptForCode });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(said);
    expect(result.content[0].text).not.toContain(RIGHT_CODE);
    expect(api.to('POST', VERIFY)).toHaveLength(0);
    expect(sessions.current()).toBeUndefined();
  });
});

describe('a wrong code', () => {
  it('is asked for again in the prompt, with why, and the right one then signs in', async () => {
    const api = await certApi();
    const { sessions, signIn } = signInAt(api);
    const asked = scriptedPrompt(typed(WRONG_CODE), typed(RIGHT_CODE));
    const result = await signIn(RESO_ARGS, { promptForCode: asked.prompt });

    expect(result.isError).toBeFalsy();
    expect(asked.shown).toHaveLength(2);
    expect(asked.shown[1]).toContain(CODE_REFUSED);
    expect(api.to('POST', VERIFY)).toHaveLength(2);
    expect(sessions.current()).toBeDefined();
  });

  it(`stops after ${MAX_CODE_ATTEMPTS} wrong codes and keeps no sign-in`, async () => {
    const api = await certApi();
    const { sessions, signIn } = signInAt(api);
    const asked = scriptedPrompt(typed(WRONG_CODE), typed(WRONG_CODE), typed(WRONG_CODE), typed(RIGHT_CODE));
    const result = await signIn(RESO_ARGS, { promptForCode: asked.prompt });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(`${MAX_CODE_ATTEMPTS} codes did not work.`);
    expect(result.content[0].text).not.toContain(WRONG_CODE);
    expect(api.to('POST', VERIFY)).toHaveLength(MAX_CODE_ATTEMPTS);
    expect(sessions.current()).toBeUndefined();
  });
});

describe('a person the Cert API refuses member services to', () => {
  it('is told so in its words, and the sign-in is revoked and not kept', async () => {
    const api = await certApi({ session: { status: 403, body: MEMBERS_ONLY } });
    const { sessions, signIn } = signInAt(api);
    const result = await signIn(RESO_ARGS, { promptForCode: scriptedPrompt(typed(RIGHT_CODE)).prompt });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/member services are not open to person@example\.com/);
    expect(result.content[0].text).toContain(MEMBERS_ONLY.message);
    expect(api.to('DELETE', SESSION_PATH)).toHaveLength(1);
    expect(api.to('DELETE', SESSION_PATH)[0].body).toEqual({ refreshToken: MADE_UP_REFRESH });
    expect(sessions.current()).toBeUndefined();
  });

  it('leaves ask with its setup guidance, which names the sign-in too', async () => {
    const api = await certApi({ session: { status: 403, body: MEMBERS_ONLY } });
    const { sessions, signIn } = signInAt(api);
    await signIn(RESO_ARGS, { promptForCode: scriptedPrompt(typed(RIGHT_CODE)).prompt });
    const runner = recordingRunner();
    const result = await createAskHandler({ env: {}, run: runner.run, sessions })({ question: QUESTION });

    expect(runner.calls).toHaveLength(0);
    expect(result.content[0].text).toBe(ASK_NO_CREDENTIAL_MESSAGE);
    expect(ASK_NO_CREDENTIAL_MESSAGE).toMatch(`call ${AUTHORIZE_TOOL_NAME} with ${ARG_RESO} set to true`);
    expect(ASK_NO_CREDENTIAL_MESSAGE).toMatch(/never ask for that code in the chat/i);
  });
});

describe('the sign-in is renewed while the server runs and revoked when it stops', () => {
  const tokens = { accessToken: FIRST_ACCESS, refreshToken: MADE_UP_REFRESH, expiresIn: EXPIRES_IN_SECONDS };
  const expiresAt = EXPIRES_IN_SECONDS * 1000;

  it('uses the access token as it is until it is within a minute of expiring, then renews it once', async () => {
    const api = await certApi();
    const clock = { now: 0 };
    const session = openResoSession({ apiOrigin: api.origin, email: EMAIL, tokens, now: () => clock.now });

    clock.now = expiresAt - RENEW_BEFORE_MS - 1;
    expect(await session.accessToken()).toBe(FIRST_ACCESS);
    expect(api.to('POST', REFRESH)).toHaveLength(0);

    clock.now = expiresAt - RENEW_BEFORE_MS;
    expect(await Promise.all([session.accessToken(), session.accessToken()])).toEqual([RENEWED_ACCESS, RENEWED_ACCESS]);
    expect(api.to('POST', REFRESH)).toHaveLength(1);
    expect(api.to('POST', REFRESH)[0].body).toEqual({ mode: SIGN_IN_MODE, refreshToken: MADE_UP_REFRESH, sub: MADE_UP_SUBJECT });

    expect(await session.accessToken()).toBe(RENEWED_ACCESS);
    expect(api.to('POST', REFRESH)).toHaveLength(1);
  });

  it('revokes the refresh token at the Cert API when the store ends, once', async () => {
    const api = await certApi();
    const sessions = createResoSessionStore();
    sessions.hold(openResoSession({ apiOrigin: api.origin, email: EMAIL, tokens }));

    expect(await sessions.end()).toBe(true);
    expect(api.to('DELETE', SESSION_PATH)).toHaveLength(1);
    expect(api.to('DELETE', SESSION_PATH)[0].body).toEqual({ refreshToken: MADE_UP_REFRESH });
    expect(sessions.current()).toBeUndefined();

    expect(await sessions.end()).toBe(false);
    expect(api.to('DELETE', SESSION_PATH)).toHaveLength(1);
  });

  it('gives no token once it has ended', async () => {
    const api = await certApi();
    const session = openResoSession({ apiOrigin: api.origin, email: EMAIL, tokens });
    await session.end();

    await expect(session.accessToken()).rejects.toThrow(/sign-in has ended/i);
  });

  it('ends an earlier sign-in when a new one is made', async () => {
    const api = await certApi();
    const { sessions, signIn } = signInAt(api);
    await signIn(RESO_ARGS, { promptForCode: scriptedPrompt(typed(RIGHT_CODE)).prompt });
    const first = sessions.current();
    await signIn(RESO_ARGS, { promptForCode: scriptedPrompt(typed(RIGHT_CODE)).prompt });

    expect(api.to('DELETE', SESSION_PATH)).toHaveLength(1);
    expect(sessions.current()).not.toBe(first);
    await expect(first?.accessToken()).rejects.toThrow(/sign-in has ended/i);
  });
});

describe('the server ends the sign-in when it is stopped', () => {
  /** A stand-in for the process: listeners are kept so a test can fire them, and `resent` settles when a signal is passed on. */
  const fakeHost = (): { readonly host: ShutdownHost; readonly fire: (name: string) => void; readonly resent: Promise<string> } => {
    const listeners = new Map<string, () => void>();
    const passedOn = Promise.withResolvers<string>();
    return {
      host: {
        input: { once: (event, listener) => listeners.set(`input:${event}`, listener) },
        once: (signal, listener) => listeners.set(signal, listener),
        resend: signal => passedOn.resolve(signal)
      },
      fire: name => listeners.get(name)?.(),
      resent: passedOn.promise
    };
  };

  it('listens for every way the input closes and every stop signal', () => {
    const heard: string[] = [];
    endSessionOnShutdown(async () => undefined, {
      input: { once: event => heard.push(`input:${event}`) },
      once: signal => heard.push(signal),
      resend: () => undefined
    });

    expect(heard).toEqual([...INPUT_CLOSED_EVENTS.map(event => `input:${event}`), ...SHUTDOWN_SIGNALS]);
    expect(INPUT_CLOSED_EVENTS).toContain('end');
    expect(SHUTDOWN_SIGNALS).toEqual(expect.arrayContaining(['SIGINT', 'SIGTERM']));
  });

  it('revokes a held sign-in at the Cert API when the input closes, and does not stop the process itself', async () => {
    const api = await certApi();
    const { sessions, signIn } = signInAt(api);
    await signIn(RESO_ARGS, { promptForCode: scriptedPrompt(typed(RIGHT_CODE)).prompt });
    const { host, fire } = fakeHost();
    const ended = Promise.withResolvers<boolean>();
    const stopped: string[] = [];
    endSessionOnShutdown(() => sessions.end().then(revoked => ended.resolve(revoked)), {
      ...host,
      resend: signal => {
        stopped.push(signal);
      }
    });
    fire('input:end');

    expect(await ended.promise).toBe(true);
    expect(api.to('DELETE', SESSION_PATH)).toHaveLength(1);
    expect(sessions.current()).toBeUndefined();
    expect(stopped).toEqual([]);
  });

  it.each(SHUTDOWN_SIGNALS)('on %s, revokes the sign-in first and then passes the signal on', async signal => {
    const api = await certApi();
    const { sessions, signIn } = signInAt(api);
    await signIn(RESO_ARGS, { promptForCode: scriptedPrompt(typed(RIGHT_CODE)).prompt });
    const { host, fire, resent } = fakeHost();
    endSessionOnShutdown(() => sessions.end(), host);
    fire(signal);

    expect(await resent).toBe(signal);
    expect(api.to('DELETE', SESSION_PATH)).toHaveLength(1);
    expect(sessions.current()).toBeUndefined();
  });

  it('passes the signal on when nobody is signed in, and when ending the sign-in fails', async () => {
    const nobody = fakeHost();
    endSessionOnShutdown(() => createResoSessionStore().end(), nobody.host);
    nobody.fire('SIGTERM');
    expect(await nobody.resent).toBe('SIGTERM');

    const failing = fakeHost();
    endSessionOnShutdown(async () => {
      throw new Error('made-up failure');
    }, failing.host);
    failing.fire('SIGINT');
    expect(await failing.resent).toBe('SIGINT');
  });
});

describe('ask uses the sign-in before any other credential', () => {
  const FILE_SECRET = 'made-up-file-value';
  const fileEnv = {
    [ENV_RESO_TOKEN_URI]: 'https://token-uri.invalid/made-up',
    [ENV_RESO_CLIENT_ID]: 'made-up-id',
    [ENV_RESO_CLIENT_SECRET]: FILE_SECRET,
    [ENV_CERTIFICATION_API_KEY]: 'made-up-key'
  };

  const signedIn = async (behavior: CertApiBehavior = {}, now?: () => number) => {
    const api = await certApi(behavior);
    const { sessions, signIn } = signInAt(api, now === undefined ? {} : { now });
    await signIn(RESO_ARGS, { promptForCode: scriptedPrompt(typed(RIGHT_CODE)).prompt });
    return { api, sessions };
  };

  it('asks with the session token and none of the credentials file, when both are there', async () => {
    const { sessions } = await signedIn();
    const runner = recordingRunner();
    const result = await createAskHandler({ env: fileEnv, run: runner.run, sessions })({ question: QUESTION });

    expect(result.isError).toBeFalsy();
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0].env[ENV_CERT_API_TOKEN]).toBe(FIRST_ACCESS);
    for (const name of Object.keys(fileEnv)) expect(runner.calls[0].env[name]).toBe('');
  });

  it('passes it through the environment only: the arguments hold the question and no token', async () => {
    const { sessions } = await signedIn();
    const runner = recordingRunner();
    await createAskHandler({ env: {}, run: runner.run, sessions })({ question: QUESTION });

    expect(Object.keys(runner.calls[0]).sort()).toEqual(['env', 'question', 'timeoutMs']);
    expect(runner.calls[0].question).toBe(QUESTION);
    expect(askCommandArgs(runner.calls[0].question).join(' ')).not.toContain(FIRST_ACCESS);
  });

  it('never returns the session token, even if the command were to print it', async () => {
    const { sessions } = await signedIn();
    const runner = recordingRunner({ exitCode: 2, stdout: '', stderr: `Error: rejected ${FIRST_ACCESS}\n` });
    const result = await createAskHandler({ env: {}, run: runner.run, sessions })({ question: QUESTION });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain(FIRST_ACCESS);
  });

  it('asks with the renewed token once the first is close to expiring', async () => {
    const clock = { now: 0 };
    const { api, sessions } = await signedIn({}, () => clock.now);
    clock.now = EXPIRES_IN_SECONDS * 1000;
    const runner = recordingRunner();
    await createAskHandler({ env: {}, run: runner.run, sessions })({ question: QUESTION });

    expect(api.to('POST', REFRESH)).toHaveLength(1);
    expect(runner.calls[0].env[ENV_CERT_API_TOKEN]).toBe(RENEWED_ACCESS);
  });

  it('says the sign-in has ended when it cannot be renewed, drops it and sends nothing', async () => {
    const clock = { now: 0 };
    const { sessions } = await signedIn({ refreshStatus: 401 }, () => clock.now);
    clock.now = EXPIRES_IN_SECONDS * 1000;
    const runner = recordingRunner();
    const result = await createAskHandler({ env: fileEnv, run: runner.run, sessions })({ question: QUESTION });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(ASK_SIGN_IN_ENDED_MESSAGE);
    expect(runner.calls).toHaveLength(0);
    expect(sessions.current()).toBeUndefined();
  });

  it('keeps the sign-in and sends nothing when the Cert API fails to renew it for another reason', async () => {
    const clock = { now: 0 };
    const { sessions } = await signedIn({ refreshStatus: 503 }, () => clock.now);
    clock.now = EXPIRES_IN_SECONDS * 1000;
    const runner = recordingRunner();
    const result = await createAskHandler({ env: {}, run: runner.run, sessions })({ question: QUESTION });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/could not be renewed, so nothing was sent/);
    expect(runner.calls).toHaveLength(0);
    expect(sessions.current()).toBeDefined();
  });

  it('falls back to the credentials file when nobody is signed in', async () => {
    const runner = recordingRunner();
    await createAskHandler({ env: fileEnv, run: runner.run, sessions: createResoSessionStore() })({ question: QUESTION });

    expect(runner.calls[0].env[ENV_RESO_CLIENT_SECRET]).toBe(FILE_SECRET);
    expect(runner.calls[0].env[ENV_CERT_API_TOKEN]).toBe('');
  });
});

// ── The prompt, over the SDK's own client and server ──

type ElicitReply = { readonly action: 'accept' | 'decline' | 'cancel'; readonly content?: Record<string, string> };

/** An SDK server and client joined in memory. The client declares `elicitation` as given, and answers a prompt as told. */
const connected = async (
  elicitation: Record<string, unknown> | undefined,
  reply: ElicitReply = { action: 'cancel' }
): Promise<{ readonly server: Server; readonly prompts: ReadonlyArray<unknown>; readonly close: () => Promise<void> }> => {
  const server = new Server({ name: 'sign-in-test-server', version: '0' }, { capabilities: {} });
  const client = new Client(
    { name: 'sign-in-test-client', version: '0' },
    { capabilities: elicitation === undefined ? {} : { elicitation } }
  );
  const prompts: unknown[] = [];
  if (elicitation !== undefined) {
    client.setRequestHandler(ElicitRequestSchema, async request => {
      prompts.push(request.params);
      return reply;
    });
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { server, prompts, close: async () => void (await Promise.all([client.close(), server.close()])) };
};

describe('the prompt is an MCP elicitation request, sent only to a client that declared it', () => {
  it('asks a client that declared elicitation for one field, and takes the code from its answer', async () => {
    const link = await connected({}, { action: 'accept', content: { [CODE_FIELD]: ` ${RIGHT_CODE} ` } });
    const prompt = codePromptFor(link.server);

    expect(prompt).toBeDefined();
    expect(await prompt?.('Enter the code.')).toEqual({ kind: 'code', code: RIGHT_CODE });
    expect(link.prompts).toHaveLength(1);
    expect(link.prompts[0]).toMatchObject({
      mode: 'form',
      message: 'Enter the code.',
      requestedSchema: { type: 'object', properties: { [CODE_FIELD]: { type: 'string' } }, required: [CODE_FIELD] }
    });
    await link.close();
  });

  it('also prompts a client that declared the form mode by name', async () => {
    const link = await connected({ form: {}, url: {} }, { action: 'accept', content: { [CODE_FIELD]: RIGHT_CODE } });

    expect(await codePromptFor(link.server)?.('Enter the code.')).toEqual({ kind: 'code', code: RIGHT_CODE });
    await link.close();
  });

  it('reports a declined prompt, a canceled one and an empty answer as no code', async () => {
    const declined = await connected({}, { action: 'decline' });
    const canceled = await connected({}, { action: 'cancel' });
    const empty = await connected({}, { action: 'accept', content: { [CODE_FIELD]: '  ' } });

    expect(await codePromptFor(declined.server)?.('Enter the code.')).toEqual({ kind: 'declined' });
    expect(await codePromptFor(canceled.server)?.('Enter the code.')).toEqual({ kind: 'canceled' });
    expect(await codePromptFor(empty.server)?.('Enter the code.')).toEqual({ kind: 'canceled' });
    await Promise.all([declined.close(), canceled.close(), empty.close()]);
  });

  it('gives no prompt for a client that declared no elicitation, or only the link mode', async () => {
    const none = await connected(undefined);
    const linkOnly = await connected({ url: {} });

    expect(codePromptFor(none.server)).toBeUndefined();
    expect(codePromptFor(linkOnly.server)).toBeUndefined();
    expect(linkOnly.prompts).toHaveLength(0);
    await Promise.all([none.close(), linkOnly.close()]);
  });

  it('signs in end to end with the code traveling only in the answer to the prompt', async () => {
    const api = await certApi();
    const link = await connected({}, { action: 'accept', content: { [CODE_FIELD]: RIGHT_CODE } });
    const { sessions, signIn } = signInAt(api);
    const promptForCode = codePromptFor(link.server);
    const result = await signIn(RESO_ARGS, promptForCode === undefined ? {} : { promptForCode });

    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).not.toContain(RIGHT_CODE);
    expect(sessions.current()).toBeDefined();
    await link.close();
  });

  it('makes no request to the Cert API for a client that declared no elicitation', async () => {
    const api = await certApi();
    const link = await connected(undefined);
    const { signIn } = signInAt(api);
    const promptForCode = codePromptFor(link.server);
    const result = await signIn(RESO_ARGS, promptForCode === undefined ? {} : { promptForCode });

    expect(result.content[0].text).toBe(RESO_NO_PROMPT_MESSAGE);
    expect(api.seen).toHaveLength(0);
    await link.close();
  });
});

// ── The copied transport ──

describe('the sign-in transport is a copy of the one the command line uses', () => {
  const source = join(packageRoot, '..', 'reso-certification', 'src', 'sign-in', 'sign-in.ts');
  const copy = join(packageRoot, 'src', 'reso-sign-in-transport.ts');

  it.runIf(existsSync(source))('matches its source line for line after its own header', () => {
    const copied = readFileSync(copy, 'utf8');

    expect(copied.endsWith(readFileSync(source, 'utf8'))).toBe(true);
    expect(copied).toMatch(/A copy of `reso-certification\/src\/sign-in\/sign-in\.ts`/);
  });
});

// ── The built server, over stdio ──

const entry = join(packageRoot, 'dist', 'index.js');

describe.runIf(existsSync(entry))('the built server, over stdio, with a client that declared no elicitation', () => {
  const line = (payload: Record<string, unknown>): string => `${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`;
  const message = (id: number, method: string, params: Record<string, unknown>): string => line({ id, method, params });

  // The call below stops before anything is sent: this client declared no elicitation, so no code is requested.
  const replies = (): ReadonlyArray<Record<string, unknown>> =>
    execFileSync('node', [entry], {
      input: [
        message(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'sign-in-test', version: '0' } }),
        line({ method: 'notifications/initialized' }),
        message(2, 'tools/list', {}),
        message(3, 'tools/call', { name: AUTHORIZE_TOOL_NAME, arguments: RESO_ARGS }),
        message(4, 'tools/call', { name: ASK_TOOL_NAME, arguments: { question: QUESTION } })
      ].join(''),
      encoding: 'utf8',
      timeout: 20_000,
      stdio: ['pipe', 'pipe', 'ignore'],
      // No credential of any kind: only what Node needs to start.
      env: { PATH: process.env.PATH }
    })
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as Record<string, unknown>);

  it('lists the flag, answers the sign-in with the fallback, leaves ask with its guidance, and exits when its input closes', () => {
    const all = replies();
    const listed = all.find(reply => reply.id === 2)?.result as {
      tools: ReadonlyArray<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
    };
    const authorize = listed.tools.find(tool => tool.name === AUTHORIZE_TOOL_NAME);
    expect(Object.keys(authorize?.inputSchema.properties ?? {})).toEqual(expect.arrayContaining([ARG_RESO, ARG_EMAIL]));
    expect(Object.keys(authorize?.inputSchema.properties ?? {})).not.toContain('code');

    const signIn = all.find(reply => reply.id === 3)?.result as { isError?: boolean; content: ReadonlyArray<{ text: string }> };
    expect(signIn.isError).toBe(true);
    expect(signIn.content[0].text).toBe(RESO_NO_PROMPT_MESSAGE);

    const asked = all.find(reply => reply.id === 4)?.result as { isError?: boolean; content: ReadonlyArray<{ text: string }> };
    expect(asked.content[0].text).toBe(ASK_NO_CREDENTIAL_MESSAGE);
  });
});
