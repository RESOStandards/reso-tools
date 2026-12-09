/**
 * `authorize` with the RESO flag signs a person in to RESO with an emailed code, so `ask` works without an API
 * credential.
 *
 * What is worth holding still. The code is typed into a page the MCP server serves on the loopback address, and
 * reaches the server only from there: never as a tool argument, never in a result, never through the MCP client. The
 * page answers only for its own two names, refuses a form from another site, and stops answering when it is used, when
 * it expires and after three wrong codes. A client that declared URL mode elicitation is asked to open the page and
 * told when it has finished. Any other client is given the link. The sign-in is kept in memory, renewed while it is
 * used and revoked when the server stops. A person the Cert API refuses member services to is told so and keeps no
 * sign-in. And `ask` uses the sign-in before any other credential, handing it to the command through the environment
 * only.
 *
 * Everything here talks to a stand-in for the Cert API on the loopback address, with made-up values. Nothing contacts a
 * RESO service, and no credentials file is opened.
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import {
  type Server as HttpServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
  createServer,
  request as httpRequest
} from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ElicitRequestSchema, ElicitationCompleteNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ASK_NO_CREDENTIAL_MESSAGE,
  ASK_SIGN_IN_ENDED_MESSAGE,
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
import { handlers } from '../src/handlers.js';
import { SERVER_INSTRUCTIONS } from '../src/instructions.js';
import { RENEW_BEFORE_MS, type ResoSessionStore, createResoSessionStore, openResoSession } from '../src/reso-session.js';
import { DEFAULT_CERT_API_ORIGIN, SESSION_PATH, SIGN_IN_MODE } from '../src/reso-sign-in-transport.js';
import {
  ENV_CERT_API_ORIGIN,
  type LinkAnswer,
  MAX_CODE_ATTEMPTS,
  RESO_NOT_SIGNED_IN_MESSAGE,
  type ResoSignInContext,
  type ResoSignInDependencies,
  type ResoSignInResult,
  SIGN_IN_PAGE_LIFETIME_MS,
  type SignInLink,
  certApiOriginFrom,
  createResoSignInHandler
} from '../src/reso-sign-in.js';
import { INPUT_CLOSED_EVENTS, SHUTDOWN_SIGNALS, type ShutdownHost, endSessionOnShutdown } from '../src/shutdown.js';
import { signInLinkFor } from '../src/sign-in-link.js';
import {
  type CodeVerdict,
  SIGN_IN_CODE_FIELD,
  SIGN_IN_ID_BYTES,
  SIGN_IN_PAGE_ADDRESS,
  SIGN_IN_PAGE_PATH,
  type SignInPages,
  createSignInPages
} from '../src/sign-in-page.js';
import { allTools } from '../src/tools.js';

const require = createRequire(import.meta.url);
const packageRoot = dirname(require.resolve('../package.json'));

const EMAIL = 'person@example.com';
const OTHER_EMAIL = 'someone-else@example.com';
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
const MADE_UP_ELICITATION = 'made-up-elicitation';

/** An access value shaped as the transport expects, three dotted parts with the subject in the second, built here so no literal token is in the source. */
const madeUpAccess = (label: string): string =>
  [`made-up-${label}`, Buffer.from(JSON.stringify({ sub: MADE_UP_SUBJECT })).toString('base64url'), 'made-up-part'].join('.');

const FIRST_ACCESS = madeUpAccess('first');
const RENEWED_ACCESS = madeUpAccess('renewed');

/** Everything that must never be in a tool result, a page, a header or a line the server prints. */
const SECRETS: ReadonlyArray<string> = [RIGHT_CODE, WRONG_CODE, FIRST_ACCESS, RENEWED_ACCESS, MADE_UP_REFRESH, OPENED_SIGN_IN];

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
  /** A status `POST /session/verify` answers every code with, in place of checking it. */
  readonly verifyStatus?: number;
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
      if (behavior.verifyStatus !== undefined) return { status: behavior.verifyStatus, body: {} };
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
const opened: SignInPages[] = [];

const certApi = async (behavior: CertApiBehavior = {}): Promise<CertApiStandIn> => {
  const standIn = await startCertApi(behavior);
  running.push(standIn.server);
  return standIn;
};

afterEach(async () => {
  await Promise.all(opened.splice(0).map(pages => pages.close()));
  for (const server of running.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

// ── A browser, as far as the page can tell ──

interface Reply {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

/** One HTTP request with exactly the headers given, so a test can send a Host or an Origin a browser would not. */
const send = (
  url: string,
  options: { readonly method?: string; readonly headers?: Record<string, string>; readonly body?: string; readonly address?: string } = {}
): Promise<Reply> =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    const request = httpRequest(
      {
        host: options.address ?? target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
        agent: false
      },
      response => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') })
        );
      }
    );
    request.on('error', reject);
    request.end(options.body);
  });

const FORM_TYPE = 'application/x-www-form-urlencoded';

/** Submits the form as a browser does: the field urlencoded, and the page's own origin in `Origin`. */
const typeCode = (url: string, code: string, headers: Record<string, string> = {}): Promise<Reply> =>
  send(url, {
    method: 'POST',
    headers: { 'Content-Type': FORM_TYPE, Origin: new URL(url).origin, ...headers },
    body: new URLSearchParams({ [SIGN_IN_CODE_FIELD]: code }).toString()
  });

const LINK_PATTERN = new RegExp(`http://127\\.0\\.0\\.1:\\d+${SIGN_IN_PAGE_PATH}[A-Za-z0-9_-]+`);

const textOf = (result: ResoSignInResult): string => result.content[0].text;

/** The page's link, as a person would copy it out of a result. */
const linkIn = (result: ResoSignInResult): string => {
  const found = LINK_PATTERN.exec(textOf(result));
  if (found === null) throw new Error('The result holds no sign-in link.');
  return found[0];
};

interface SignInFixture {
  readonly sessions: ResoSessionStore;
  readonly pages: SignInPages;
  readonly signIn: (args: Record<string, unknown>, context?: ResoSignInContext) => Promise<ResoSignInResult>;
}

/** A sign-in handler against the stand-in, with a store and pages of its own. */
const signInAt = (api: CertApiStandIn, overrides: Partial<ResoSignInDependencies> = {}): SignInFixture => {
  const sessions = createResoSessionStore();
  const pages = createSignInPages(overrides.now === undefined ? {} : { now: overrides.now });
  opened.push(pages);
  return { sessions, pages, signIn: createResoSignInHandler({ apiOrigin: api.origin, fetch, sessions, pages, ...overrides }) };
};

const RESO_ARGS = { [ARG_RESO]: true, [ARG_EMAIL]: EMAIL };
const RESO_STATUS_ARGS = { [ARG_RESO]: true };

/** A client's way of opening the page, scripted: it records what it was asked and what it was told had finished. */
const scriptedLink = (
  answer: (request: { readonly elicitationId: string; readonly url: string; readonly message: string }) => Promise<LinkAnswer>
): {
  readonly asked: ReadonlyArray<{ readonly elicitationId: string; readonly url: string; readonly message: string }>;
  readonly completed: ReadonlyArray<string>;
  readonly link: SignInLink;
} => {
  const asked: Array<{ readonly elicitationId: string; readonly url: string; readonly message: string }> = [];
  const completed: string[] = [];
  return {
    asked,
    completed,
    link: {
      open: async request => {
        asked.push(request);
        return answer(request);
      },
      completed: async elicitationId => {
        completed.push(elicitationId);
      }
    }
  };
};

/** A person who agrees to open the page and types `code` there. */
const agreesAndTypes =
  (code: string) =>
  async (request: { readonly url: string }): Promise<LinkAnswer> => {
    await typeCode(request.url, code);
    return 'accept';
  };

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
    expect(tool?.description).toMatch(/types it into a sign-in page this MCP server serves on their own computer/);
    expect(tool?.description).toMatch(/never ask for the code in the chat and never pass one/i);
    expect(properties[ARG_EMAIL].description).toMatch(/not a secret/);
    expect(SERVER_INSTRUCTIONS).toMatch(/never into the chat/);
  });

  it('signs in at the Cert API the command line signs in at, in its mode', () => {
    expect(DEFAULT_CERT_API_ORIGIN).toBe('https://cert-api.reso.org');
    expect(SIGN_IN_MODE).toBe('cli');
  });
});

describe('where the Cert API is', () => {
  it("is RESO's own unless the variable names another", () => {
    expect(ENV_CERT_API_ORIGIN).toBe('RESO_CERT_API_ORIGIN');
    expect(certApiOriginFrom({})).toBe(DEFAULT_CERT_API_ORIGIN);
    expect(certApiOriginFrom({ [ENV_CERT_API_ORIGIN]: '  ' })).toBe(DEFAULT_CERT_API_ORIGIN);
    expect(certApiOriginFrom({ [ENV_CERT_API_ORIGIN]: 'https://cert-api.example.com/' })).toBe('https://cert-api.example.com');
  });

  it('takes plain http only for the loopback address, where a stand-in listens', () => {
    expect(certApiOriginFrom({ [ENV_CERT_API_ORIGIN]: 'http://127.0.0.1:8123' })).toBe('http://127.0.0.1:8123');
    expect(certApiOriginFrom({ [ENV_CERT_API_ORIGIN]: 'http://localhost:8123' })).toBe('http://localhost:8123');
    expect(() => certApiOriginFrom({ [ENV_CERT_API_ORIGIN]: 'http://cert-api.example.com' })).toThrow(/must be an https origin/);
  });

  it.each(['https://cert-api.example.com/api/v1', 'https://cert-api.example.com/?a=1', 'not an address'])('refuses %s', value => {
    expect(() => certApiOriginFrom({ [ENV_CERT_API_ORIGIN]: value })).toThrow(/Nothing was sent/);
  });

  it('is read from the environment by the handler, and a value it cannot use stops the sign-in before anything is sent', async () => {
    const api = await certApi();
    const pages = createSignInPages();
    opened.push(pages);
    const configured = createResoSignInHandler({
      env: { [ENV_CERT_API_ORIGIN]: api.origin },
      fetch,
      sessions: createResoSessionStore(),
      pages
    });
    await configured(RESO_ARGS);
    expect(api.to('POST', LOGIN)).toHaveLength(1);

    const refused = createResoSignInHandler({ env: { [ENV_CERT_API_ORIGIN]: 'http://cert-api.example.com' }, fetch, pages });
    const result = await refused({ [ARG_RESO]: true, [ARG_EMAIL]: OTHER_EMAIL });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/RESO_CERT_API_ORIGIN must be an https origin/);
    expect(api.to('POST', LOGIN)).toHaveLength(1);
  });
});

describe('the flag routes authorize to the RESO sign-in', () => {
  // Both calls stop before anything is sent, so the real handler can be called here with no stand-in.
  it('says nobody is signed in when the flag comes without an email, and how to sign in', async () => {
    const result = await handlers[AUTHORIZE_TOOL_NAME](RESO_STATUS_ARGS);

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toBe(RESO_NOT_SIGNED_IN_MESSAGE);
    expect(RESO_NOT_SIGNED_IN_MESSAGE).toMatch(/do not ask the person to type the code in the chat/i);
  });

  it('takes the flag as the word a client that sends text would send', async () => {
    const result = await handlers[AUTHORIZE_TOOL_NAME]({ [ARG_RESO]: 'true' });

    expect(result.content[0].text).toBe(RESO_NOT_SIGNED_IN_MESSAGE);
  });

  it('sends the code request, with the email and the command line mode, only when the flag is set', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    await signIn(RESO_ARGS);

    expect(api.to('POST', LOGIN)).toHaveLength(1);
    expect(api.to('POST', LOGIN)[0].body).toEqual({ email: EMAIL, mode: SIGN_IN_MODE });
  });

  it('says so, and opens no page, when the Cert API cannot be asked for a code', async () => {
    const { pages, signIn } = signInAt({ origin: 'http://127.0.0.1:1', seen: [], server: createServer(), to: () => [] });
    const result = await signIn(RESO_ARGS);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/The sign-in to RESO did not start: Could not reach the Cert API/);
    expect(pages.port()).toBeUndefined();
  });
});

describe('a client that cannot be asked to open the page is given the link', () => {
  it('returns at once with one sentence for the person and the link, and asks the AI for no code', async () => {
    const api = await certApi();
    const { pages, signIn } = signInAt(api);
    const result = await signIn(RESO_ARGS);

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toMatch(
      new RegExp(`^Open this link in a browser on this computer and type the code from your email there: ${LINK_PATTERN.source} `)
    );
    expect(textOf(result)).toContain(EMAIL);
    expect(textOf(result)).toMatch(/do not ask the person to type the code in the chat, and do not pass one in a tool call/i);
    expect(textOf(result)).toMatch(/finishes in the background/);
    expect(new URL(linkIn(result)).port).toBe(String(pages.port()));
  });

  it('keeps the address and everything else about the person out of the link', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    const link = new URL(linkIn(await signIn(RESO_ARGS)));

    expect(link.protocol).toBe('http:');
    expect(link.hostname).toBe(SIGN_IN_PAGE_ADDRESS);
    expect(link.search).toBe('');
    expect(link.hash).toBe('');
    // At least 128 bits from node:crypto, as base64url: here 256.
    expect(Buffer.from(link.pathname.slice(SIGN_IN_PAGE_PATH.length), 'base64url')).toHaveLength(SIGN_IN_ID_BYTES);
    expect(SIGN_IN_ID_BYTES * 8).toBeGreaterThanOrEqual(128);
  });

  it('signs in when the right code is typed on the page, in the background, and then says who is signed in', async () => {
    const api = await certApi();
    const { sessions, pages, signIn } = signInAt(api);
    const link = linkIn(await signIn(RESO_ARGS));
    const page = await send(link);
    const done = await typeCode(link, RIGHT_CODE);

    expect(page.status).toBe(200);
    expect(page.body).toContain(`name="${SIGN_IN_CODE_FIELD}"`);
    expect(page.body).toContain(EMAIL);
    expect(done.status).toBe(200);
    expect(done.body).toContain(`You are signed in to RESO as ${FULL_NAME} (${EMAIL}).`);
    expect(api.to('POST', VERIFY)[0].body).toEqual({ email: EMAIL, code: RIGHT_CODE, session: OPENED_SIGN_IN, mode: SIGN_IN_MODE });
    expect(api.to('GET', SESSION_PATH)[0].bearerSeen).toBe(`Bearer ${FIRST_ACCESS}`);
    expect(sessions.current()?.email).toBe(EMAIL);
    expect(pages.port()).toBeUndefined();

    const status = await signIn(RESO_STATUS_ARGS);
    expect(status.isError).toBeFalsy();
    expect(textOf(status)).toMatch(`Signed in to RESO as ${FULL_NAME} (${EMAIL}).`);
    expect(api.to('POST', LOGIN)).toHaveLength(1);
  });

  it('ignores a code passed as an argument: nothing is checked until the page is used', async () => {
    const api = await certApi();
    const { sessions, signIn } = signInAt(api);
    const result = await signIn({ ...RESO_ARGS, code: RIGHT_CODE });

    expect(textOf(result)).not.toContain(RIGHT_CODE);
    expect(api.to('POST', VERIFY)).toHaveLength(0);
    expect(sessions.current()).toBeUndefined();
  });
});

describe('a second call while a page is open', () => {
  it('gives the same link for the same address, in any letter case, and emails no second code', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    const first = linkIn(await signIn(RESO_ARGS));
    const second = linkIn(await signIn({ [ARG_RESO]: true, [ARG_EMAIL]: ` ${EMAIL.toUpperCase()} ` }));

    expect(second).toBe(first);
    expect(api.to('POST', LOGIN)).toHaveLength(1);
  });

  it('asks for one code when two calls for the same address arrive together', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    const [first, second] = await Promise.all([signIn(RESO_ARGS), signIn(RESO_ARGS)]);

    expect(linkIn(second)).toBe(linkIn(first));
    expect(api.to('POST', LOGIN)).toHaveLength(1);
  });

  it('says a page is open when asked who is signed in, without the link and without a new code', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    await signIn(RESO_ARGS);
    const status = await signIn(RESO_STATUS_ARGS);

    expect(textOf(status)).toMatch(`Nobody is signed in to RESO yet. A sign-in page is open for ${EMAIL}`);
    expect(api.to('POST', LOGIN)).toHaveLength(1);
  });

  it('closes the page for one address when a sign-in for another starts', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    const first = linkIn(await signIn(RESO_ARGS));
    const second = linkIn(await signIn({ [ARG_RESO]: true, [ARG_EMAIL]: OTHER_EMAIL }));

    expect(second).not.toBe(first);
    expect(api.to('POST', LOGIN)).toHaveLength(2);
    expect((await send(first.replace(/:\d+\//, `:${new URL(second).port}/`))).status).toBe(404);
    expect((await send(second)).status).toBe(200);
  });

  it('starts again with a new code and a new page once the first page is used up', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    const first = linkIn(await signIn(RESO_ARGS));
    await typeCode(first, RIGHT_CODE);
    const second = linkIn(await signIn(RESO_ARGS));

    expect(new URL(second).pathname).not.toBe(new URL(first).pathname);
    expect(api.to('POST', LOGIN)).toHaveLength(2);
  });
});

describe('the page is served only on this computer, to its own two names', () => {
  it('listens on the loopback address and on no other', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    const link = linkIn(await signIn(RESO_ARGS));
    const elsewhere = Object.values(networkInterfaces())
      .flatMap(found => found ?? [])
      .find(found => found.family === 'IPv4' && !found.internal)?.address;

    expect(new URL(link).hostname).toBe('127.0.0.1');
    expect((await send(link)).status).toBe(200);
    // This computer's address on its network, when it has one: nothing answers there.
    if (elsewhere !== undefined) await expect(send(link, { address: elsewhere })).rejects.toThrow();
  });

  it('answers for localhost and its port as well as for the address', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    const link = linkIn(await signIn(RESO_ARGS));

    expect((await send(link, { headers: { Host: `localhost:${new URL(link).port}` } })).status).toBe(200);
  });

  it.each(['attacker.example', 'attacker.example:PORT', '127.0.0.1', 'localhost', '127.0.0.1:1', '127.0.0.1.attacker.example:PORT'])(
    'refuses a request whose Host is %s, before the id is looked at',
    async named => {
      const api = await certApi();
      const { sessions, signIn } = signInAt(api);
      const link = linkIn(await signIn(RESO_ARGS));
      const host = named.replace('PORT', new URL(link).port);
      const page = await send(link, { headers: { Host: host } });
      const posted = await typeCode(link, RIGHT_CODE, { Host: host, Origin: `http://${host}` });

      expect(page.status).toBe(403);
      expect(page.body).not.toContain(SIGN_IN_CODE_FIELD);
      expect(posted.status).toBe(403);
      expect(api.to('POST', VERIFY)).toHaveLength(0);
      expect(sessions.current()).toBeUndefined();
    }
  );

  it.each(['https://attacker.example', 'http://attacker.example', 'null', 'http://127.0.0.1:1', 'https://127.0.0.1:PORT'])(
    'refuses a form posted with the Origin %s, and checks no code',
    async named => {
      const api = await certApi();
      const { sessions, signIn } = signInAt(api);
      const link = linkIn(await signIn(RESO_ARGS));
      const posted = await typeCode(link, RIGHT_CODE, { Origin: named.replace('PORT', new URL(link).port) });

      expect(posted.status).toBe(403);
      expect(api.to('POST', VERIFY)).toHaveLength(0);
      expect(sessions.current()).toBeUndefined();
      // The page is still there for the person it was opened for.
      expect((await typeCode(link, RIGHT_CODE)).body).toContain('You are signed in to RESO');
    }
  );

  it('takes a form with no Origin, and one whose Origin is the localhost name it was opened under', async () => {
    const api = await certApi();
    const first = signInAt(api);
    const link = linkIn(await first.signIn(RESO_ARGS));
    const bare = await send(link, {
      method: 'POST',
      headers: { 'Content-Type': FORM_TYPE },
      body: new URLSearchParams({ [SIGN_IN_CODE_FIELD]: RIGHT_CODE }).toString()
    });
    expect(bare.body).toContain('You are signed in to RESO');

    const second = signInAt(api);
    const other = linkIn(await second.signIn(RESO_ARGS));
    const named = `localhost:${new URL(other).port}`;
    const byName = await typeCode(other, RIGHT_CODE, { Host: named, Origin: `http://${named}` });
    expect(byName.body).toContain('You are signed in to RESO');
  });

  it('refuses a body that is not the form, and one too large to be it', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    const link = linkIn(await signIn(RESO_ARGS));
    const asJson = await send(link, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: new URL(link).origin },
      body: JSON.stringify({ [SIGN_IN_CODE_FIELD]: RIGHT_CODE })
    });
    const huge = await typeCode(link, 'x'.repeat(8192));
    const other = await send(link, { method: 'PUT' });

    expect(asJson.status).toBe(415);
    expect(huge.status).toBe(413);
    expect(other.status).toBe(405);
    expect(api.to('POST', VERIFY)).toHaveLength(0);
  });
});

describe('every response from the page', () => {
  it('forbids storing it, scripts, frames and anything from outside, and loads nothing', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    const link = linkIn(await signIn(RESO_ARGS));
    const replies = [
      await send(link),
      await send(link.slice(0, -1)),
      await send(link, { headers: { Host: 'attacker.example' } }),
      await typeCode(link, WRONG_CODE),
      await typeCode(link, RIGHT_CODE)
    ];

    expect(replies.map(reply => reply.status)).toEqual([200, 404, 403, 200, 200]);
    for (const reply of replies) {
      expect(reply.headers['cache-control']).toBe('no-store');
      expect(reply.headers['content-security-policy']).toMatch(/^default-src 'none';/);
      expect(reply.headers['content-security-policy']).toMatch(/form-action 'self'/);
      expect(reply.headers['content-security-policy']).toMatch(/frame-ancestors 'none'/);
      expect(reply.headers['content-security-policy']).not.toMatch(/script/);
      expect(reply.headers['x-content-type-options']).toBe('nosniff');
      expect(reply.headers.location).toBeUndefined();
      expect(reply.headers['set-cookie']).toBeUndefined();
      expect(reply.body).not.toMatch(/<script|<link|<img|<iframe|src=|href=|https?:\/\//i);
    }
  });

  it('shows the address as text, never as markup', async () => {
    const pages = createSignInPages();
    opened.push(pages);
    const page = await pages.open({
      email: '<b>"someone"</b>&@example.com',
      expiresAt: Date.now() + SIGN_IN_PAGE_LIFETIME_MS,
      maxAttempts: MAX_CODE_ATTEMPTS,
      check: async (): Promise<CodeVerdict> => ({ kind: 'wrong', message: '<i>refused</i>' })
    });
    const shown = await send(page.url);
    const refused = await typeCode(page.url, WRONG_CODE);

    expect(shown.body).toContain('&lt;b&gt;&quot;someone&quot;&lt;/b&gt;&amp;@example.com');
    expect(shown.body).not.toContain('<b>');
    expect(refused.body).toContain('&lt;i&gt;refused&lt;/i&gt;');
    expect(refused.body).not.toContain('<i>');
  });
});

describe('a wrong or expired id', () => {
  it('answers 404 for an id nobody was given, without saying whether a page is open', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    const link = linkIn(await signIn(RESO_ARGS));
    const origin = new URL(link).origin;
    const guess = Buffer.alloc(SIGN_IN_ID_BYTES, 1).toString('base64url');

    for (const path of ['/', SIGN_IN_PAGE_PATH, `${SIGN_IN_PAGE_PATH}${guess}`, `${new URL(link).pathname}/more`, '/favicon.ico']) {
      expect((await send(`${origin}${path}`)).status).toBe(404);
    }
    expect((await typeCode(`${origin}${SIGN_IN_PAGE_PATH}${guess}`, RIGHT_CODE)).status).toBe(404);
    expect(api.to('POST', VERIFY)).toHaveLength(0);
  });

  it(`answers 404 once the page is ${SIGN_IN_PAGE_LIFETIME_MS / 60_000} minutes old, and a code typed then is not checked`, async () => {
    const api = await certApi();
    const clock = { now: 0 };
    const { sessions, pages, signIn } = signInAt(api, { now: () => clock.now });
    const link = linkIn(await signIn(RESO_ARGS));

    clock.now = SIGN_IN_PAGE_LIFETIME_MS - 1;
    expect((await send(link)).status).toBe(200);

    clock.now = SIGN_IN_PAGE_LIFETIME_MS;
    expect((await typeCode(link, RIGHT_CODE)).status).toBe(404);
    expect(api.to('POST', VERIFY)).toHaveLength(0);
    expect(sessions.current()).toBeUndefined();
    expect(pages.port()).toBeUndefined();
    expect(textOf(await signIn(RESO_STATUS_ARGS))).toMatch(/The last attempt: The sign-in page expired after 10 minutes/);
  });

  it('expires by itself, with nobody opening it, and the listener closes with it', async () => {
    const api = await certApi();
    const { pages, signIn } = signInAt(api, { pageLifetimeMs: 1 });
    const waiting = scriptedLink(async () => 'accept');
    const result = await signIn(RESO_ARGS, { link: waiting.link });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/The sign-in page expired/);
    expect(pages.port()).toBeUndefined();
  });

  it('answers 404 for a page that has been used', async () => {
    const api = await certApi();
    const first = signInAt(api);
    const link = linkIn(await first.signIn(RESO_ARGS));
    await typeCode(link, RIGHT_CODE);
    // The listener closed with the page. Another sign-in opens one, and the used id is not on it either.
    const second = signInAt(api);
    const other = new URL(linkIn(await second.signIn(RESO_ARGS)));

    expect((await typeCode(`${other.origin}${new URL(link).pathname}`, RIGHT_CODE)).status).toBe(404);
    expect(api.to('POST', VERIFY)).toHaveLength(1);
  });
});

describe('a wrong code', () => {
  it('is said to be wrong on the page, with the tries left, and the right one then signs in', async () => {
    const api = await certApi();
    const { sessions, signIn } = signInAt(api);
    const link = linkIn(await signIn(RESO_ARGS));
    const first = await typeCode(link, WRONG_CODE);
    const second = await typeCode(link, WRONG_CODE);
    const third = await typeCode(link, RIGHT_CODE);

    expect(first.body).toContain(CODE_REFUSED);
    expect(first.body).toContain('2 tries are left.');
    expect(first.body).toContain(`name="${SIGN_IN_CODE_FIELD}"`);
    expect(first.body).not.toContain(WRONG_CODE);
    expect(second.body).toContain('One try is left.');
    expect(third.body).toContain('You are signed in to RESO');
    expect(api.to('POST', VERIFY)).toHaveLength(3);
    expect(sessions.current()).toBeDefined();
  });

  it(`closes the page after ${MAX_CODE_ATTEMPTS} of them, so a fourth code is refused even when it is right`, async () => {
    const api = await certApi();
    const { sessions, pages, signIn } = signInAt(api);
    const link = linkIn(await signIn(RESO_ARGS));
    const replies = [await typeCode(link, WRONG_CODE), await typeCode(link, WRONG_CODE), await typeCode(link, WRONG_CODE)];

    expect(MAX_CODE_ATTEMPTS).toBe(3);
    expect(replies[2].body).toContain(`${MAX_CODE_ATTEMPTS} codes did not work, so this page is closed and nobody was signed in.`);
    expect(replies[2].body).not.toContain(`name="${SIGN_IN_CODE_FIELD}"`);
    expect(pages.port()).toBeUndefined();
    await expect(typeCode(link, RIGHT_CODE)).rejects.toThrow();
    expect(api.to('POST', VERIFY)).toHaveLength(MAX_CODE_ATTEMPTS);
    expect(sessions.current()).toBeUndefined();
    expect(textOf(await signIn(RESO_STATUS_ARGS))).toMatch(`The last attempt: ${MAX_CODE_ATTEMPTS} codes did not work`);

    // With the listener up again for another sign-in, the dead page's id answers 404.
    const again = new URL(linkIn(await signIn(RESO_ARGS)));
    expect((await typeCode(`${again.origin}${new URL(link).pathname}`, RIGHT_CODE)).status).toBe(404);
    expect(api.to('POST', VERIFY)).toHaveLength(MAX_CODE_ATTEMPTS);
  });

  it('cannot be tried more times by sending several at once', async () => {
    const api = await certApi();
    const { sessions, signIn } = signInAt(api);
    const link = linkIn(await signIn(RESO_ARGS));
    const replies = await Promise.allSettled(Array.from({ length: 12 }, () => typeCode(link, WRONG_CODE)));

    expect(replies.length).toBe(12);
    expect(api.to('POST', VERIFY).length).toBeLessThanOrEqual(MAX_CODE_ATTEMPTS);
    expect(sessions.current()).toBeUndefined();
  });

  it('does not count an empty field, or a code the Cert API could not check', async () => {
    const api = await certApi({ verifyStatus: 503 });
    const { signIn } = signInAt(api);
    const link = linkIn(await signIn(RESO_ARGS));
    const empty = await typeCode(link, '   ');
    const unchecked = [
      await typeCode(link, RIGHT_CODE),
      await typeCode(link, RIGHT_CODE),
      await typeCode(link, RIGHT_CODE),
      await typeCode(link, RIGHT_CODE)
    ];

    expect(empty.body).toContain('Type the code from the email.');
    expect(api.to('POST', VERIFY)).toHaveLength(unchecked.length);
    for (const reply of unchecked) {
      expect(reply.body).toContain('The Cert API could not check the code (HTTP 503).');
      expect(reply.body).toContain(`name="${SIGN_IN_CODE_FIELD}"`);
      expect(reply.body).not.toMatch(/left\./);
    }
  });
});

describe('a person the Cert API refuses member services to', () => {
  it('is told so on the page in its words, and the sign-in is revoked and not kept', async () => {
    const api = await certApi({ session: { status: 403, body: MEMBERS_ONLY } });
    const { sessions, pages, signIn } = signInAt(api);
    const link = linkIn(await signIn(RESO_ARGS));
    const done = await typeCode(link, RIGHT_CODE);

    expect(done.body).toContain(`RESO member services are not open to ${EMAIL}.`);
    expect(done.body).toContain(MEMBERS_ONLY.message);
    expect(done.body).not.toContain(`name="${SIGN_IN_CODE_FIELD}"`);
    expect(api.to('DELETE', SESSION_PATH)).toHaveLength(1);
    expect(api.to('DELETE', SESSION_PATH)[0].body).toEqual({ refreshToken: MADE_UP_REFRESH });
    expect(sessions.current()).toBeUndefined();
    expect(pages.port()).toBeUndefined();
  });

  it('is told so in the result of a call that waited, and by a later call that asks who is signed in', async () => {
    const api = await certApi({ session: { status: 403, body: MEMBERS_ONLY } });
    const { signIn } = signInAt(api);
    const result = await signIn(RESO_ARGS, { link: scriptedLink(agreesAndTypes(RIGHT_CODE)).link });
    const status = await signIn(RESO_STATUS_ARGS);

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/member services are not open to person@example\.com/);
    expect(textOf(result)).toContain(MEMBERS_ONLY.message);
    expect(textOf(status)).toMatch(/^Nobody is signed in to RESO on this MCP server\. The last attempt: The code was accepted, but/);
  });

  it('leaves ask with its setup guidance, which names the sign-in too', async () => {
    const api = await certApi({ session: { status: 403, body: MEMBERS_ONLY } });
    const { sessions, signIn } = signInAt(api);
    await typeCode(linkIn(await signIn(RESO_ARGS)), RIGHT_CODE);
    const runner = recordingRunner();
    const result = await createAskHandler({ env: {}, run: runner.run, sessions })({ question: QUESTION });

    expect(runner.calls).toHaveLength(0);
    expect(result.content[0].text).toBe(ASK_NO_CREDENTIAL_MESSAGE);
    expect(ASK_NO_CREDENTIAL_MESSAGE).toMatch(`call ${AUTHORIZE_TOOL_NAME} with ${ARG_RESO} set to true`);
    expect(ASK_NO_CREDENTIAL_MESSAGE).toMatch(/sign-in page this MCP server serves on their own computer/);
    expect(ASK_NO_CREDENTIAL_MESSAGE).toMatch(/never ask for that code in the chat/i);
  });

  it('keeps nothing when the Cert API does not say who signed in', async () => {
    const api = await certApi({ session: { status: 500, body: {} } });
    const { sessions, signIn } = signInAt(api);
    const done = await typeCode(linkIn(await signIn(RESO_ARGS)), RIGHT_CODE);

    expect(done.body).toContain('The sign-in to RESO did not finish.');
    expect(api.to('DELETE', SESSION_PATH)).toHaveLength(1);
    expect(sessions.current()).toBeUndefined();
  });
});

describe('a client that can be asked to open the page', () => {
  it('is asked with the link, a new id and a message naming RESO and the address, and is told when the page finishes', async () => {
    const api = await certApi();
    const { sessions, pages, signIn } = signInAt(api, { newElicitationId: () => MADE_UP_ELICITATION });
    const client = scriptedLink(agreesAndTypes(RIGHT_CODE));
    const result = await signIn(RESO_ARGS, { link: client.link });

    expect(client.asked).toHaveLength(1);
    expect(client.asked[0].elicitationId).toBe(MADE_UP_ELICITATION);
    expect(client.asked[0].url).toMatch(new RegExp(`^${LINK_PATTERN.source}$`));
    expect(client.asked[0].message).toContain('RESO');
    expect(client.asked[0].message).toContain(EMAIL);
    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toMatch(`Signed in to RESO as ${FULL_NAME} (${EMAIL}).`);
    expect(textOf(result)).not.toMatch(LINK_PATTERN);
    expect(client.completed).toEqual([MADE_UP_ELICITATION]);
    expect(sessions.current()?.email).toBe(EMAIL);
    expect(pages.port()).toBeUndefined();
  });

  it('is sent a progress notice while the call waits for the page', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    const told: Array<readonly [number, string]> = [];
    const finished = Promise.withResolvers<void>();
    const client = scriptedLink(async () => 'accept');
    const calling = signIn(RESO_ARGS, {
      link: client.link,
      progress: async (progress, message) => {
        told.push([progress, message]);
        finished.resolve();
      }
    });
    await finished.promise;
    await typeCode(client.asked[0].url, RIGHT_CODE);
    await calling;

    expect(told[0]).toEqual([0, 'The sign-in page is open. Waiting for the code to be typed there.']);
  });

  it('answers that the page is still open when the wait ends first, and the sign-in then finishes in the background', async () => {
    const api = await certApi();
    const { sessions, signIn } = signInAt(api, { waitMs: 1 });
    const client = scriptedLink(async () => 'accept');
    const result = await signIn(RESO_ARGS, { link: client.link });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toMatch(/no code that worked has been typed there yet\. The sign-in finishes in the background/);
    expect(textOf(result)).not.toMatch(LINK_PATTERN);
    expect(client.completed).toEqual([]);

    await typeCode(client.asked[0].url, RIGHT_CODE);
    await vi.waitFor(() => expect(client.completed).toEqual([client.asked[0].elicitationId]));
    expect(sessions.current()?.email).toBe(EMAIL);
    expect(textOf(await signIn(RESO_STATUS_ARGS))).toMatch(`Signed in to RESO as ${FULL_NAME} (${EMAIL}).`);
  });

  it('stops waiting when the client cancels the call, and leaves the page open', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    const client = scriptedLink(async () => 'accept');
    const result = await signIn(RESO_ARGS, { link: client.link, signal: AbortSignal.abort() });

    expect(textOf(result)).toMatch(/finishes in the background/);
    expect((await send(client.asked[0].url)).status).toBe(200);
  });

  it('closes the page and keeps nothing when the person declines to open it', async () => {
    const api = await certApi();
    const { sessions, pages, signIn } = signInAt(api);
    const client = scriptedLink(async () => 'decline');
    const result = await signIn(RESO_ARGS, { link: client.link });

    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/The person declined to open the sign-in page, so the page was closed\./);
    expect(client.completed).toEqual([]);
    expect(pages.port()).toBeUndefined();
    expect(api.to('POST', VERIFY)).toHaveLength(0);
    expect(sessions.current()).toBeUndefined();
  });

  it('keeps the page when the request is dismissed, and asks again for the same page on the next call', async () => {
    const api = await certApi();
    const ids = ['made-up-first', 'made-up-second'];
    const { sessions, signIn } = signInAt(api, { newElicitationId: () => ids.shift() ?? 'made-up-more' });
    const answers: Array<(request: { readonly url: string }) => Promise<LinkAnswer>> = [async () => 'cancel', agreesAndTypes(RIGHT_CODE)];
    const client = scriptedLink(request => (answers.shift() ?? (async () => 'cancel'))(request));
    const dismissed = await signIn(RESO_ARGS, { link: client.link });
    const again = await signIn(RESO_ARGS, { link: client.link });

    expect(dismissed.isError).toBeFalsy();
    expect(textOf(dismissed)).toMatch(/dismissed without a choice\. The page is still open/);
    expect(textOf(dismissed)).not.toMatch(LINK_PATTERN);
    expect(client.asked.map(asked => asked.elicitationId)).toEqual(['made-up-first', 'made-up-second']);
    expect(client.asked[1].url).toBe(client.asked[0].url);
    expect(api.to('POST', LOGIN)).toHaveLength(1);
    expect(textOf(again)).toMatch('Signed in to RESO as');
    expect(client.completed).toEqual(['made-up-second']);
    expect(sessions.current()).toBeDefined();
  });

  it('gives the link in the result when the client said it could open a page and then failed to', async () => {
    const api = await certApi();
    const { signIn } = signInAt(api);
    const client = scriptedLink(async () => {
      throw new Error(`a client error that repeats ${RIGHT_CODE}`);
    });
    const result = await signIn(RESO_ARGS, { link: client.link });

    expect(result.isError).toBeFalsy();
    expect(textOf(result)).toMatch(LINK_PATTERN);
    expect(textOf(result)).not.toContain(RIGHT_CODE);
  });
});

// ── The request to open the page, over the SDK's own client and server ──

type ElicitAction = 'accept' | 'decline' | 'cancel';

/** An SDK server and client joined in memory. The client declares `elicitation` as given, and answers a request as told. */
const connected = async (
  elicitation: Record<string, unknown> | undefined,
  reply: (params: Record<string, unknown>) => Promise<ElicitAction> = async () => 'cancel'
): Promise<{
  readonly server: Server;
  readonly requests: ReadonlyArray<Record<string, unknown>>;
  readonly completions: ReadonlyArray<string>;
  readonly close: () => Promise<void>;
}> => {
  const server = new Server({ name: 'sign-in-test-server', version: '0' }, { capabilities: {} });
  const client = new Client(
    { name: 'sign-in-test-client', version: '0' },
    { capabilities: elicitation === undefined ? {} : { elicitation } }
  );
  const requests: Array<Record<string, unknown>> = [];
  const completions: string[] = [];
  if (elicitation !== undefined) {
    client.setRequestHandler(ElicitRequestSchema, async request => {
      requests.push(request.params);
      return { action: await reply(request.params) };
    });
    client.setNotificationHandler(ElicitationCompleteNotificationSchema, async notification => {
      completions.push(notification.params.elicitationId);
    });
  }
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { server, requests, completions, close: async () => void (await Promise.all([client.close(), server.close()])) };
};

describe('the request to open the page is an MCP elicitation in URL mode, sent only to a client that declared it', () => {
  it('sends mode "url" with an elicitationId, the link and a message, and then the completion notice', async () => {
    const api = await certApi();
    const mcp = await connected({ form: {}, url: {} }, async params => {
      await typeCode(String(params.url), RIGHT_CODE);
      return 'accept';
    });
    const { sessions, signIn } = signInAt(api);
    const link = signInLinkFor(mcp.server);
    const result = await signIn(RESO_ARGS, link === undefined ? {} : { link });

    expect(link).toBeDefined();
    expect(mcp.requests).toHaveLength(1);
    expect(Object.keys(mcp.requests[0]).sort()).toEqual(['elicitationId', 'message', 'mode', 'url']);
    expect(mcp.requests[0].mode).toBe('url');
    expect(mcp.requests[0].elicitationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(mcp.requests[0].url).toMatch(new RegExp(`^${LINK_PATTERN.source}$`));
    expect(mcp.requests[0].message).toContain('RESO');
    expect(mcp.requests[0].message).toContain(EMAIL);
    expect(JSON.stringify(mcp.requests)).not.toContain(RIGHT_CODE);
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).not.toContain(RIGHT_CODE);
    expect(sessions.current()).toBeDefined();
    await vi.waitFor(() => expect(mcp.completions).toEqual([mcp.requests[0].elicitationId]));
    await mcp.close();
  });

  it('also asks a client that declared only the URL mode', async () => {
    const mcp = await connected({ url: {} });

    expect(signInLinkFor(mcp.server)).toBeDefined();
    await mcp.close();
  });

  it('sends no request to a client that declared no elicitation, or only the form mode, and gives it the link', async () => {
    const api = await certApi();
    const none = await connected(undefined);
    const bare = await connected({});
    const formOnly = await connected({ form: {} });
    const { signIn } = signInAt(api);

    for (const mcp of [none, bare, formOnly]) {
      const link = signInLinkFor(mcp.server);
      const result = await signIn(RESO_ARGS, link === undefined ? {} : { link });

      expect(link).toBeUndefined();
      expect(mcp.requests).toHaveLength(0);
      expect(textOf(result)).toMatch(LINK_PATTERN);
    }
    await Promise.all([none.close(), bare.close(), formOnly.close()]);
  });

  it('reports a declined request and a dismissed one as the person chose', async () => {
    const declined = await connected({ url: {} }, async () => 'decline');
    const dismissed = await connected({ url: {} }, async () => 'cancel');
    const request = { elicitationId: MADE_UP_ELICITATION, url: 'http://127.0.0.1:1/sign-in/made-up', message: 'Open the page.' };

    expect(await signInLinkFor(declined.server)?.open(request)).toBe('decline');
    expect(await signInLinkFor(dismissed.server)?.open(request)).toBe('cancel');
    await Promise.all([declined.close(), dismissed.close()]);
  });
});

describe('no code and no token leaves the server except to the Cert API', () => {
  it('keeps them out of every tool result, every page and header, every request to the client and every line printed', async () => {
    const printed: string[] = [];
    const record = (...parts: ReadonlyArray<unknown>): boolean => {
      printed.push(parts.map(String).join(' '));
      return true;
    };
    const spies = [
      vi.spyOn(console, 'log').mockImplementation(record),
      vi.spyOn(console, 'info').mockImplementation(record),
      vi.spyOn(console, 'warn').mockImplementation(record),
      vi.spyOn(console, 'error').mockImplementation(record),
      vi.spyOn(console, 'debug').mockImplementation(record),
      vi.spyOn(process.stderr, 'write').mockImplementation(record)
    ];
    // The Cert API repeats every secret in its refusal, to show that its words are cleaned before they are shown.
    const said = `Made-up refusal that repeats ${RIGHT_CODE}, ${FIRST_ACCESS}, ${MADE_UP_REFRESH} and ${OPENED_SIGN_IN}.`;
    const api = await certApi({ session: { status: 403, body: { code: MEMBERS_ONLY.code, message: said } } });
    const { signIn } = signInAt(api);
    const pagesSeen: Reply[] = [];
    const client = scriptedLink(async request => {
      pagesSeen.push(await send(request.url), await typeCode(request.url, WRONG_CODE), await typeCode(request.url, RIGHT_CODE));
      return 'accept';
    });
    const results = [
      await signIn({ ...RESO_ARGS, code: RIGHT_CODE }, { link: client.link }),
      await signIn(RESO_STATUS_ARGS),
      await signIn(RESO_ARGS),
      await signIn(RESO_STATUS_ARGS)
    ];
    for (const spy of spies) spy.mockRestore();
    const everything = JSON.stringify({ results, pagesSeen, asked: client.asked, completed: client.completed, printed });

    expect(pagesSeen[2].body).toContain('Made-up refusal that repeats ***, ***, *** and ***.');
    expect(textOf(results[0])).toContain('Made-up refusal that repeats ***, ***, *** and ***.');
    for (const secret of SECRETS) expect(everything).not.toContain(secret);
    expect(printed).toEqual([]);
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
    await typeCode(linkIn(await signIn(RESO_ARGS)), RIGHT_CODE);
    const first = sessions.current();
    await typeCode(linkIn(await signIn(RESO_ARGS)), RIGHT_CODE);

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

  const signedInAt = async (api: CertApiStandIn): Promise<SignInFixture> => {
    const fixture = signInAt(api);
    await typeCode(linkIn(await fixture.signIn(RESO_ARGS)), RIGHT_CODE);
    return fixture;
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
    const { sessions } = await signedInAt(api);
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
    const { sessions } = await signedInAt(api);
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

  it('closes a page still open, and its listener, so nobody is signed in after the server has stopped', async () => {
    const api = await certApi();
    const { sessions, pages, signIn } = signInAt(api);
    const link = linkIn(await signIn(RESO_ARGS));
    const { host, fire, resent } = fakeHost();
    endSessionOnShutdown(async () => {
      await pages.close();
      return sessions.end();
    }, host);
    fire('SIGTERM');

    expect(await resent).toBe('SIGTERM');
    expect(pages.port()).toBeUndefined();
    await expect(typeCode(link, RIGHT_CODE)).rejects.toThrow();
    expect(api.to('POST', VERIFY)).toHaveLength(0);
    expect(sessions.current()).toBeUndefined();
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
    await typeCode(linkIn(await signIn(RESO_ARGS)), RIGHT_CODE);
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

type Message = Record<string, unknown>;

interface BuiltServer {
  readonly write: (payload: Message) => void;
  /** The first message from the server that matches, whether it has come already or not. */
  readonly next: (matches: (message: Message) => boolean) => Promise<Message>;
  /** Closes the server's input, as a client does to stop it, and resolves with its exit code. */
  readonly stop: () => Promise<number | null>;
  /** Everything the server wrote, to either stream. */
  readonly printed: () => string;
}

/** Starts `dist/index.js` with no credential of any kind, and the Cert API's address pointing at the stand-in. */
const startBuilt = (apiOrigin: string): BuiltServer => {
  const child = spawn('node', [entry], {
    env: { PATH: process.env.PATH, [ENV_CERT_API_ORIGIN]: apiOrigin },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  const output = { stdout: '', stderr: '', unread: '' };
  const messages: Message[] = [];
  const waiting: Array<{ readonly matches: (message: Message) => boolean; readonly resolve: (message: Message) => void }> = [];
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    output.stderr += chunk;
  });
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
    output.stdout += chunk;
    const lines = `${output.unread}${chunk}`.split('\n');
    output.unread = lines.pop() ?? '';
    for (const line of lines.filter(text => text.trim() !== '')) {
      const message = JSON.parse(line) as Message;
      messages.push(message);
      for (const waiter of waiting.splice(0)) {
        if (waiter.matches(message)) waiter.resolve(message);
        else waiting.push(waiter);
      }
    }
  });
  return {
    write: payload => {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...payload })}\n`);
    },
    next: matches => {
      const already = messages.find(matches);
      return already === undefined ? new Promise(resolve => waiting.push({ matches, resolve })) : Promise.resolve(already);
    },
    stop: () => {
      child.stdin.end();
      return exited;
    },
    printed: () => `${output.stdout}\n${output.stderr}`
  };
};

const answerTo =
  (id: number) =>
  (message: Message): boolean =>
    message.id === id && message.method === undefined;

const sentAs =
  (method: string) =>
  (message: Message): boolean =>
    message.method === method;

const toolText = (message: Message): string => (message.result as { content: ReadonlyArray<{ text: string }> }).content[0].text;

const BUILT_TIMEOUT_MS = 30_000;

describe.runIf(existsSync(entry))('the built server, over stdio, against the stand-in', () => {
  const initialize = (built: BuiltServer, capabilities: Message): Promise<Message> => {
    built.write({
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities, clientInfo: { name: 'sign-in-test', version: '0' } }
    });
    return built.next(answerTo(1)).then(reply => {
      built.write({ method: 'notifications/initialized' });
      return reply;
    });
  };

  it(
    'gives a client with no elicitation the link, signs in when the code is posted to the page, and signs out when its input closes',
    async () => {
      const api = await certApi();
      const built = startBuilt(api.origin);
      await initialize(built, {});

      built.write({ id: 2, method: 'tools/list', params: {} });
      const listed = (await built.next(answerTo(2))).result as {
        tools: ReadonlyArray<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
      };
      const authorize = listed.tools.find(tool => tool.name === AUTHORIZE_TOOL_NAME);
      expect(Object.keys(authorize?.inputSchema.properties ?? {})).toEqual(expect.arrayContaining([ARG_RESO, ARG_EMAIL]));
      expect(Object.keys(authorize?.inputSchema.properties ?? {})).not.toContain('code');

      built.write({ id: 3, method: 'tools/call', params: { name: AUTHORIZE_TOOL_NAME, arguments: RESO_STATUS_ARGS } });
      expect(toolText(await built.next(answerTo(3)))).toBe(RESO_NOT_SIGNED_IN_MESSAGE);

      built.write({ id: 4, method: 'tools/call', params: { name: AUTHORIZE_TOOL_NAME, arguments: RESO_ARGS } });
      const started = toolText(await built.next(answerTo(4)));
      const link = LINK_PATTERN.exec(started)?.[0] ?? '';
      expect(started).toMatch(/^Open this link in a browser on this computer and type the code from your email there: /);
      expect(api.to('POST', LOGIN)).toHaveLength(1);

      // As a browser would: load the page, then submit its form.
      const page = await send(link);
      const done = await typeCode(link, RIGHT_CODE);
      expect(page.status).toBe(200);
      expect(page.body).toContain(`<form method="post" action="${new URL(link).pathname}"`);
      expect(done.body).toContain(`You are signed in to RESO as ${FULL_NAME} (${EMAIL}).`);
      expect(api.to('POST', VERIFY)[0].body).toEqual({ email: EMAIL, code: RIGHT_CODE, session: OPENED_SIGN_IN, mode: SIGN_IN_MODE });

      built.write({ id: 5, method: 'tools/call', params: { name: AUTHORIZE_TOOL_NAME, arguments: RESO_STATUS_ARGS } });
      expect(toolText(await built.next(answerTo(5)))).toMatch(`Signed in to RESO as ${FULL_NAME} (${EMAIL}).`);

      expect(await built.stop()).toBe(0);
      expect(api.to('DELETE', SESSION_PATH)).toHaveLength(1);
      expect(api.to('DELETE', SESSION_PATH)[0].body).toEqual({ refreshToken: MADE_UP_REFRESH });
      await expect(send(link)).rejects.toThrow();
      for (const secret of SECRETS) expect(`${built.printed()}${page.body}${done.body}`).not.toContain(secret);
    },
    BUILT_TIMEOUT_MS
  );

  it(
    'asks a client that declared URL mode to open the page, reports progress, and sends the completion notice with the result',
    async () => {
      const api = await certApi();
      const built = startBuilt(api.origin);
      await initialize(built, { elicitation: { form: {}, url: {} } });

      built.write({
        id: 2,
        method: 'tools/call',
        params: { name: AUTHORIZE_TOOL_NAME, arguments: RESO_ARGS, _meta: { progressToken: 'made-up-progress' } }
      });
      const asked = await built.next(sentAs('elicitation/create'));
      const params = asked.params as { mode: string; elicitationId: string; url: string; message: string };
      expect(Object.keys(params).sort()).toEqual(['elicitationId', 'message', 'mode', 'url']);
      expect(params.mode).toBe('url');
      expect(params.url).toMatch(new RegExp(`^${LINK_PATTERN.source}$`));
      expect(params.message).toContain('RESO');
      expect(params.message).toContain(EMAIL);

      // The person agrees, the client opens the page, and the code is typed there.
      built.write({ id: asked.id, result: { action: 'accept' } });
      const progress = await built.next(sentAs('notifications/progress'));
      expect((progress.params as { progressToken: string }).progressToken).toBe('made-up-progress');
      const done = await typeCode(params.url, RIGHT_CODE);
      expect(done.body).toContain('You are signed in to RESO');

      const completed = await built.next(sentAs('notifications/elicitation/complete'));
      expect(completed.params).toEqual({ elicitationId: params.elicitationId });
      const result = await built.next(answerTo(2));
      expect(toolText(result)).toMatch(`Signed in to RESO as ${FULL_NAME} (${EMAIL}).`);
      expect(toolText(result)).not.toMatch(LINK_PATTERN);

      expect(await built.stop()).toBe(0);
      expect(api.to('DELETE', SESSION_PATH)).toHaveLength(1);
      for (const secret of SECRETS) expect(`${built.printed()}${done.body}`).not.toContain(secret);
    },
    BUILT_TIMEOUT_MS
  );

  it(
    'exits when its input closes with a page still open, and the page is gone',
    async () => {
      const api = await certApi();
      const built = startBuilt(api.origin);
      await initialize(built, {});
      built.write({ id: 2, method: 'tools/call', params: { name: AUTHORIZE_TOOL_NAME, arguments: RESO_ARGS } });
      const link = LINK_PATTERN.exec(toolText(await built.next(answerTo(2))))?.[0] ?? '';
      expect((await send(link)).status).toBe(200);

      expect(await built.stop()).toBe(0);
      await expect(send(link)).rejects.toThrow();
      expect(api.to('POST', VERIFY)).toHaveLength(0);
    },
    BUILT_TIMEOUT_MS
  );
});
