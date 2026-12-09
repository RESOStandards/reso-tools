/**
 * The `ask` tool puts a question to RESO's Assistant with the RESO credential the server holds.
 *
 * Three things are worth holding still. A server with no credential must say how to add one and send nothing, because
 * the other way to get a credential is to ask the person for it in the chat. A credential must reach the command
 * through the environment and nowhere else. And every way the question can fail must come back as a sentence a person
 * can act on, not as a stack trace or a page of HTML.
 *
 * The first group passes a runner of its own, so no process starts. The second runs the real `reso-cert ask` of the
 * reso-certification dependency against a server on the loopback address, with a made-up token, so the contract the
 * first group assumes (the arguments, the JSON it prints, its exit codes) is checked against the command itself.
 * Nothing here contacts RESO's Assistant.
 */

import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ASK_MAX_QUESTION_LENGTH,
  ASK_NO_CREDENTIAL_MESSAGE,
  ASK_TOOL_NAME,
  type AskRunInput,
  type AskRunResult,
  DEFAULT_ASSISTANT_ORIGIN,
  ENV_ASSISTANT_ORIGIN,
  ENV_CERTIFICATION_API_KEY,
  ENV_CERT_API_TOKEN,
  ENV_RESO_CLIENT_ID,
  ENV_RESO_CLIENT_SECRET,
  ENV_RESO_TOKEN_URI,
  askCommandArgs,
  askCommandPath,
  askCredentialState,
  createAskHandler
} from '../src/ask.js';
import { handlers } from '../src/handlers.js';
import { allTools, toolsForScope } from '../src/tools.js';

const QUESTION = 'What does StandardStatus mean, and which of its values are most used?';
const MADE_UP_TOKEN = 'made-up-token-for-tests';
const CLI_ANSWER = {
  answer: 'StandardStatus is the status of a listing.',
  citations: [
    { id: 'dd-standard-status', title: 'StandardStatus', ref: 'https://dd.reso.org/DD2.0/Property/StandardStatus/', registry: 'r' }
  ],
  sectionReviews: [{ heading: 'Usage', status: 'not-confirmed', statements: ['Most listings are Active.'] }]
};

/** A runner that records what it was given and answers as told, so no process starts. */
const recordingRunner = (
  result: Partial<AskRunResult> = {}
): { readonly calls: ReadonlyArray<AskRunInput>; readonly run: (input: AskRunInput) => Promise<AskRunResult> } => {
  const calls: AskRunInput[] = [];
  return {
    calls,
    run: async input => {
      calls.push(input);
      return { exitCode: 0, stdout: JSON.stringify(CLI_ANSWER), stderr: '', timedOut: false, ...result };
    }
  };
};

describe('the ask tool is listed', () => {
  const tool = allTools.find(candidate => candidate.name === ASK_TOOL_NAME);

  it('is among the tools, in the default scope and not the certification scope', () => {
    expect(tool).toBeDefined();
    expect(toolsForScope('all').some(candidate => candidate.name === ASK_TOOL_NAME)).toBe(true);
    expect(toolsForScope('cert').some(candidate => candidate.name === ASK_TOOL_NAME)).toBe(false);
    expect(typeof handlers[ASK_TOOL_NAME]).toBe('function');
  });

  it('takes a question and nothing that could carry a credential', () => {
    expect(Object.keys((tool?.inputSchema.properties ?? {}) as Record<string, unknown>)).toEqual(['question']);
    expect(tool?.inputSchema.required).toEqual(['question']);
  });

  it('says when to use it, how long it takes and where the question goes', () => {
    expect(tool?.description).toMatch(/after getting data back/i);
    expect(tool?.description).toMatch(/Data Dictionary/);
    expect(tool?.description).toMatch(/workgroups/i);
    expect(tool?.description).toMatch(/up to a minute/i);
    expect(tool?.description).toMatch(/sent to RESO's Assistant/);
    expect(tool?.description).toMatch(/only what the question needs/i);
    expect(tool?.description).toMatch(/data license terms/i);
    expect(tool?.description).toMatch(/never ask the person for a credential/i);
  });
});

describe('which credential is enough to ask with', () => {
  it('is ready with a bearer token, a complete credentials file or the older key beside its address', () => {
    expect(askCredentialState({ [ENV_CERT_API_TOKEN]: MADE_UP_TOKEN })).toEqual({ kind: 'ready' });
    expect(
      askCredentialState({
        [ENV_RESO_TOKEN_URI]: 'https://api.example.com/api/v1/oauth/token',
        [ENV_RESO_CLIENT_ID]: 'id',
        [ENV_RESO_CLIENT_SECRET]: 's'
      })
    ).toEqual({ kind: 'ready' });
    expect(
      askCredentialState({ [ENV_CERTIFICATION_API_KEY]: 'k', [ENV_RESO_TOKEN_URI]: 'https://api.example.com/api/v1/oauth/token' })
    ).toEqual({
      kind: 'ready'
    });
  });

  it('has none when nothing is set, and treats a blank value as unset', () => {
    expect(askCredentialState({})).toEqual({ kind: 'none' });
    expect(askCredentialState({ [ENV_CERT_API_TOKEN]: '  ', [ENV_RESO_CLIENT_SECRET]: '' })).toEqual({ kind: 'none' });
  });

  it('names what a partial credentials file is missing', () => {
    expect(askCredentialState({ [ENV_RESO_CLIENT_SECRET]: 's' })).toEqual({
      kind: 'incomplete',
      missing: [ENV_RESO_TOKEN_URI, ENV_RESO_CLIENT_ID]
    });
    expect(askCredentialState({ [ENV_RESO_CLIENT_ID]: 'id' })).toEqual({
      kind: 'incomplete',
      missing: [ENV_RESO_TOKEN_URI, ENV_RESO_CLIENT_SECRET]
    });
    expect(askCredentialState({ [ENV_CERTIFICATION_API_KEY]: 'k' })).toEqual({ kind: 'incomplete', missing: [ENV_RESO_TOKEN_URI] });
  });

  it('does not count the data provider credential, which is for another server', () => {
    expect(askCredentialState({ RESO_AUTH_TOKEN: 't', RESO_CLIENT_SECRET: 's', RESO_BASE_URL: 'https://api.example.com' })).toEqual({
      kind: 'none'
    });
  });
});

describe('asking with no credential', () => {
  it('returns how to add one, tells the AI not to ask for it in the chat, and runs nothing', async () => {
    const runner = recordingRunner();
    const result = await createAskHandler({ env: {}, run: runner.run })({ question: QUESTION });

    expect(runner.calls).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(ASK_NO_CREDENTIAL_MESSAGE);
    expect(ASK_NO_CREDENTIAL_MESSAGE).toMatch(/nothing was sent/i);
    expect(ASK_NO_CREDENTIAL_MESSAGE).toMatch(/--credentials/);
    expect(ASK_NO_CREDENTIAL_MESSAGE).toMatch(/TOKEN_URI, CLIENT_ID, CLIENT_SECRET/);
    expect(ASK_NO_CREDENTIAL_MESSAGE).toMatch(/do not ask the person for a credential in the chat/i);
  });

  it('names what a partial credential is missing and runs nothing', async () => {
    const runner = recordingRunner();
    const result = await createAskHandler({ env: { [ENV_RESO_CLIENT_SECRET]: 'made-up-secret' }, run: runner.run })({ question: QUESTION });

    expect(runner.calls).toHaveLength(0);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/TOKEN_URI, CLIENT_ID are missing/);
    expect(result.content[0].text).not.toContain('made-up-secret');
  });

  it('refuses an empty question and one too long to send, and runs nothing', async () => {
    const runner = recordingRunner();
    const ask = createAskHandler({ env: { [ENV_CERT_API_TOKEN]: MADE_UP_TOKEN }, run: runner.run });

    expect((await ask({ question: '   ' })).content[0].text).toMatch(/a question is required/i);
    expect((await ask({})).isError).toBe(true);
    expect((await ask({ question: 'x'.repeat(ASK_MAX_QUESTION_LENGTH + 1) })).content[0].text).toMatch(/only what the question needs/i);
    expect(runner.calls).toHaveLength(0);
  });
});

describe('asking with a credential', () => {
  it('runs the command once, with the question and the credential in its environment', async () => {
    const runner = recordingRunner();
    await createAskHandler({ env: { [ENV_CERT_API_TOKEN]: MADE_UP_TOKEN, PATH: '/usr/bin' }, run: runner.run })({ question: QUESTION });

    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0].question).toBe(QUESTION);
    expect(runner.calls[0].env[ENV_CERT_API_TOKEN]).toBe(MADE_UP_TOKEN);
    expect(runner.calls[0].env.PATH).toBe('/usr/bin');
  });

  it("sends it to the Assistant's own address unless RESO_ASSISTANT_ORIGIN names another", async () => {
    const byDefault = recordingRunner();
    await createAskHandler({ env: { [ENV_CERT_API_TOKEN]: MADE_UP_TOKEN }, run: byDefault.run })({ question: QUESTION });
    expect(DEFAULT_ASSISTANT_ORIGIN).toBe('https://assistant.reso.org/api');
    expect(byDefault.calls[0].env[ENV_ASSISTANT_ORIGIN]).toBe(DEFAULT_ASSISTANT_ORIGIN);

    const overridden = recordingRunner();
    const env = { [ENV_CERT_API_TOKEN]: MADE_UP_TOKEN, [ENV_ASSISTANT_ORIGIN]: 'http://127.0.0.1:9' };
    await createAskHandler({ env, run: overridden.run })({ question: QUESTION });
    expect(overridden.calls[0].env[ENV_ASSISTANT_ORIGIN]).toBe('http://127.0.0.1:9');
  });

  it('sets every credential variable the server lacks to empty, so the command takes none from a file of its own', async () => {
    // The command reads an environment file from its working directory for variables that are unset.
    const runner = recordingRunner();
    await createAskHandler({ env: { [ENV_CERT_API_TOKEN]: MADE_UP_TOKEN }, run: runner.run })({ question: QUESTION });

    for (const name of [ENV_RESO_TOKEN_URI, ENV_RESO_CLIENT_ID, ENV_RESO_CLIENT_SECRET, ENV_CERTIFICATION_API_KEY]) {
      expect(runner.calls[0].env[name]).toBe('');
    }
  });

  it('passes the question as one argument after the options end, and no credential as an argument', () => {
    expect(askCommandArgs('--json is a flag?')).toEqual(['ask', '--json', '--quiet', '--', '--json is a flag?']);
  });

  it('returns the answer, its sources and what a reviewer could not confirm, as structured content and as text', async () => {
    const result = await createAskHandler({ env: { [ENV_CERT_API_TOKEN]: MADE_UP_TOKEN }, run: recordingRunner().run })({
      question: QUESTION
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      answer: CLI_ANSWER.answer,
      sources: [{ title: 'StandardStatus', ref: 'https://dd.reso.org/DD2.0/Property/StandardStatus/' }],
      unconfirmed: [{ heading: 'Usage', status: 'not-confirmed', statements: ['Most listings are Active.'] }]
    });
    expect(result.content[0].text).toBe(
      [
        CLI_ANSWER.answer,
        '',
        'A reviewer could not confirm:',
        '- Usage: Most listings are Active.',
        '',
        'Sources:',
        '- StandardStatus (https://dd.reso.org/DD2.0/Property/StandardStatus/)'
      ].join('\n')
    );
  });

  it('reports progress to a client that asked for it', async () => {
    const reported: string[] = [];
    const progress = async (_progress: number, message: string): Promise<void> => {
      reported.push(message);
    };
    await createAskHandler({ env: { [ENV_CERT_API_TOKEN]: MADE_UP_TOKEN }, run: recordingRunner().run })(
      { question: QUESTION },
      { progress }
    );

    expect(reported[0]).toMatch(/sent to RESO's Assistant/);
  });
});

describe('when the question fails', () => {
  const env = { [ENV_CERT_API_TOKEN]: MADE_UP_TOKEN };
  const askWith = (result: Partial<AskRunResult>) =>
    createAskHandler({ env, run: recordingRunner(result).run, timeoutMs: 180_000 })({ question: QUESTION });

  it("gives the Assistant's own words for a refusal, and still asks for no credential in the chat", async () => {
    const result = await askWith({ exitCode: 1, stdout: '', stderr: 'Error: The token has expired.\n' });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/refused this request: The token has expired\./);
    expect(result.content[0].text).toMatch(/do not ask the person for a credential in the chat/i);
    expect(result.structuredContent).toBeUndefined();
  });

  it('says a refusal can come from the network in front of the Assistant and not from sign-in', async () => {
    const result = await askWith({ exitCode: 1, stdout: '', stderr: 'Error: This account is not admitted to the Assistant.\n' });

    expect(result.content[0].text).toMatch(/network in front of the Assistant/);
    expect(result.content[0].text).toMatch(/not from sign-in/);
  });

  it('says how long it waited when no answer came in time', async () => {
    const result = await askWith({ exitCode: undefined, stdout: '', stderr: '', timedOut: true });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/did not answer within 180 seconds/);
    expect(result.content[0].text).toMatch(/no answer came back/i);
  });

  it('passes on the reason for any other failure, and only the reason', async () => {
    const stderr =
      'Read /somewhere/credentials.env (nothing new)\nError: Could not reach the Assistant at https://assistant.reso.org/api: fetch failed.\n';
    const result = await askWith({ exitCode: 2, stdout: '', stderr });

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe(
      'The question could not be answered: Could not reach the Assistant at https://assistant.reso.org/api: fetch failed.'
    );
  });

  it('never returns the credential, even if the command were to print it', async () => {
    const result = await askWith({ exitCode: 2, stdout: '', stderr: `Error: rejected ${MADE_UP_TOKEN}\n` });

    expect(result.content[0].text).not.toContain(MADE_UP_TOKEN);
  });

  it('says so when the command could not be started or printed no answer', async () => {
    expect((await askWith({ exitCode: undefined, failure: 'ENOENT' })).content[0].text).toMatch(/could not be asked \(ENOENT\)/);
    expect((await askWith({ exitCode: 0, stdout: '<html>' })).content[0].text).toMatch(/without an answer that could be read/);
  });
});

// ── The real command, against a server on the loopback address ──

interface SeenRequest {
  readonly method: string;
  readonly path: string;
  readonly authorization: string;
  readonly body: string;
}

type Responder = (response: ServerResponse) => void;

/** A stand-in for the Assistant on 127.0.0.1 that records each request and answers as told. */
const startAssistant = async (
  respond: Responder
): Promise<{ readonly origin: string; readonly seen: ReadonlyArray<SeenRequest>; readonly server: Server }> => {
  const seen: SeenRequest[] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      seen.push({
        method: request.method ?? '',
        path: request.url ?? '',
        authorization: request.headers.authorization ?? '',
        body: Buffer.concat(chunks).toString('utf8')
      });
      respond(response);
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, server };
};

const commandBuilt = askCommandPath() !== undefined;

describe.runIf(commandBuilt)('the real reso-cert ask, against a local stand-in for the Assistant', () => {
  const servers: Server[] = [];
  const LIMIT = 60_000;

  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      server.close();
    }
  });

  const askReal = async (respond: Responder, question: string, timeoutMs = 45_000) => {
    const assistant = await startAssistant(respond);
    servers.push(assistant.server);
    const env = { PATH: process.env.PATH, [ENV_CERT_API_TOKEN]: MADE_UP_TOKEN, [ENV_ASSISTANT_ORIGIN]: assistant.origin };
    const result = await createAskHandler({ env, timeoutMs })({ question });
    return { result, seen: assistant.seen };
  };

  it(
    'sends the question with the credential as the bearer and returns the streamed answer',
    async () => {
      const question = '--what does StandardStatus mean?';
      const { result, seen } = await askReal(response => {
        response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        response.write(`${JSON.stringify({ type: 'status', text: 'Reading the Data Dictionary' })}\n`);
        response.end(`${JSON.stringify({ type: 'result', status: 200, body: CLI_ANSWER })}\n`);
      }, question);

      expect(seen).toHaveLength(1);
      expect(seen[0].method).toBe('POST');
      expect(seen[0].path).toBe('/ask');
      expect(seen[0].authorization).toBe(`Bearer ${MADE_UP_TOKEN}`);
      expect(JSON.parse(seen[0].body)).toEqual({ question });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent?.answer).toBe(CLI_ANSWER.answer);
      expect(result.structuredContent?.sources).toHaveLength(1);
      expect(result.structuredContent?.unconfirmed).toHaveLength(1);
    },
    LIMIT
  );

  it(
    "gives the Assistant's words for a JSON 401",
    async () => {
      const { result } = await askReal(response => {
        response.writeHead(401, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'The token has expired.' }));
      }, QUESTION);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/refused this request: The token has expired\./);
      expect(result.content[0].text).not.toContain(MADE_UP_TOKEN);
    },
    LIMIT
  );

  it(
    'gives a refusal for a JSON 403',
    async () => {
      const { result } = await askReal(response => {
        response.writeHead(403, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: 'This account does not have access yet.' }));
      }, QUESTION);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/refused this request: This account does not have access yet\./);
    },
    LIMIT
  );

  it(
    'gives a sentence, and no HTML, for a 403 page from the network in front of the Assistant',
    async () => {
      const { result } = await askReal(response => {
        response.writeHead(403, { 'Content-Type': 'text/html' });
        response.end('<html><body><h1>403 Forbidden</h1>Request blocked.</body></html>');
      }, QUESTION);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/refused this request/);
      expect(result.content[0].text).toMatch(/network in front of the Assistant, such as a firewall or a VPN, and not from sign-in/);
      expect(result.content[0].text).not.toMatch(/<html|<h1|Request blocked/);
    },
    LIMIT
  );

  it(
    'stops and says so when the Assistant does not answer in time',
    async () => {
      const { result } = await askReal(() => undefined, QUESTION, 4_000);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/did not answer within 4 seconds/);
    },
    LIMIT
  );
});

// ── Over stdio, as a client meets it ──

const require = createRequire(import.meta.url);
const entry = join(dirname(require.resolve('../package.json')), 'dist', 'index.js');

describe.runIf(existsSync(entry))('the built server, over stdio', () => {
  const message = (id: number, method: string, params: Record<string, unknown>): string =>
    `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;

  const exchange = (input: string): ReadonlyArray<Record<string, unknown>> =>
    execFileSync('node', [entry], {
      input,
      encoding: 'utf8',
      timeout: 20_000,
      stdio: ['pipe', 'pipe', 'ignore'],
      // No credential of any kind: only what Node needs to start.
      env: { PATH: process.env.PATH }
    })
      .split('\n')
      .filter(line => line.trim().length > 0)
      .map(line => JSON.parse(line) as Record<string, unknown>);

  const initialize = message(1, 'initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'ask-test', version: '0' }
  });
  const initialized = `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`;

  it('lists ask with no credential in the environment, and answers a call with the guidance', () => {
    const replies = exchange(
      initialize +
        initialized +
        message(2, 'tools/list', {}) +
        message(3, 'tools/call', { name: ASK_TOOL_NAME, arguments: { question: QUESTION } })
    );

    const listed = replies.find(reply => reply.id === 2)?.result as { tools: ReadonlyArray<{ name: string }> };
    expect(listed.tools.map(tool => tool.name)).toContain(ASK_TOOL_NAME);

    const called = replies.find(reply => reply.id === 3)?.result as { isError?: boolean; content: ReadonlyArray<{ text: string }> };
    expect(called.isError).toBe(true);
    expect(called.content[0].text).toBe(ASK_NO_CREDENTIAL_MESSAGE);
  });
});
