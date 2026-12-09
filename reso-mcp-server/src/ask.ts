/**
 * The `ask` tool: a follow-up question for RESO's Assistant, asked with the RESO credential the server holds.
 *
 * The question is asked by the `reso-cert ask --json --quiet` command of the reso-certification package this server
 * already depends on, run as a child process. That command owns the request, the sign-in and the rules about where a
 * credential may go, so this module holds none of them: it decides whether there is a credential to ask with, hands
 * the question and the environment to the command, and turns what comes back into a tool result.
 *
 * The credential is the one `reso-cert ask` reads, from the environment only: a bearer token, else the three lines of
 * the credentials file downloaded from the certification site, else the older API key. It is never a tool argument.
 * When a person has signed in to RESO through `authorize` (`reso-sign-in.ts`), that sign-in comes first: its current
 * access token is handed to the command as the bearer token, in the command's environment and nowhere else.
 * These names are unprefixed on purpose. They are the credential for RESO's own services, and the `RESO_`-prefixed
 * names in `auth-env.ts` are the credential for a data provider's server. Neither is ever sent to the other.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { ARG_EMAIL, ARG_RESO, AUTHORIZE_TOOL_NAME } from './auth-env.js';
import { type ResoSessionStore, resoSessions } from './reso-session.js';
import { isSignInFailure } from './reso-sign-in-transport.js';

export const ASK_TOOL_NAME = 'ask';

/** A bearer token for RESO's services, given directly. */
export const ENV_CERT_API_TOKEN = 'CERT_API_TOKEN';

/** The three lines of the credentials file downloaded from the certification site. */
export const ENV_RESO_TOKEN_URI = 'TOKEN_URI';
export const ENV_RESO_CLIENT_ID = 'CLIENT_ID';
export const ENV_RESO_CLIENT_SECRET = 'CLIENT_SECRET';

/** The key an environment set up for the older tools carries. */
export const ENV_CERTIFICATION_API_KEY = 'CERTIFICATION_API_KEY';

/** Where the Assistant answers, when it is not the default. */
export const ENV_ASSISTANT_ORIGIN = 'RESO_ASSISTANT_ORIGIN';

/** The Assistant's own address, the one `reso-cert ask` uses. */
export const DEFAULT_ASSISTANT_ORIGIN = 'https://assistant.reso.org/api';

/** The credentials file's set, in the order messages name it. */
export const ASK_CLIENT_CREDENTIAL_NAMES: ReadonlyArray<string> = [ENV_RESO_TOKEN_URI, ENV_RESO_CLIENT_ID, ENV_RESO_CLIENT_SECRET];

/** Every variable the command could take a credential from. */
const ASK_CREDENTIAL_NAMES: ReadonlyArray<string> = [ENV_CERT_API_TOKEN, ...ASK_CLIENT_CREDENTIAL_NAMES, ENV_CERTIFICATION_API_KEY];

/** The variables whose value is a secret, kept out of anything this module returns. */
const ASK_SECRET_NAMES: ReadonlyArray<string> = [ENV_CERT_API_TOKEN, ENV_RESO_CLIENT_SECRET, ENV_CERTIFICATION_API_KEY];

/** A research answer takes up to about 70 seconds, and the command signs in first. Three minutes leaves room for both. */
export const ASK_TIMEOUT_MS = 180_000;

/** How often a waiting client is told the question is still being answered. */
export const ASK_PROGRESS_INTERVAL_MS = 10_000;

/** The question travels as a command argument, and the shortest command-line limit among supported systems is about 32,000 characters. */
export const ASK_MAX_QUESTION_LENGTH = 16_000;

const ASK_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** The exit code `reso-cert ask` uses when the Assistant refused the credential or the account (401 or 403). */
const EXIT_REFUSED = 1;

const NEVER_IN_CHAT =
  'Do not ask the person for a credential in the chat, and do not put one in a tool call: credentials belong in the file the MCP server reads.';

/** How a credential is added to the file the server reads. */
export const ASK_HOW_TO_ADD_CREDENTIAL = `To set it up, the person adds the three lines of the credentials file downloaded from certification.reso.org (${ASK_CLIENT_CREDENTIAL_NAMES.join(', ')}) to the file the MCP server is started with (--credentials <path>), then restarts the MCP server.`;

/** The other way to ask: a sign-in by emailed code, for a person with no API credential. */
export const ASK_SIGN_IN_HINT = `A person with no credentials file can sign in to RESO by email instead: call ${AUTHORIZE_TOOL_NAME} with ${ARG_RESO} set to true and their ${ARG_EMAIL} address. RESO emails a code, and the person types it into a sign-in page this MCP server serves on their own computer. Never ask for that code in the chat.`;

/** Returned when the server has no RESO credential and nobody is signed in. Nothing is sent. */
export const ASK_NO_CREDENTIAL_MESSAGE = `The ${ASK_TOOL_NAME} tool needs a RESO credential or a RESO sign-in, and this MCP server has neither, so nothing was sent. ${ASK_HOW_TO_ADD_CREDENTIAL} ${ASK_SIGN_IN_HINT} ${NEVER_IN_CHAT}`;

/** Returned when the sign-in the server held no longer works. It is dropped, and nothing is sent. */
export const ASK_SIGN_IN_ENDED_MESSAGE = `The RESO sign-in this MCP server held has ended, so nothing was sent. To sign in again, call ${AUTHORIZE_TOOL_NAME} with ${ARG_RESO} set to true and the person's ${ARG_EMAIL} address. Never ask for the emailed code in the chat.`;

/** What the server knows about the credential before anything is run. */
export type AskCredentialState =
  | { readonly kind: 'ready' }
  | { readonly kind: 'none' }
  | { readonly kind: 'incomplete'; readonly missing: ReadonlyArray<string> };

export type AskEnv = Readonly<Record<string, string | undefined>>;

/** A variable that is set but blank is absent, as the command reads it. */
const present = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
};

const absentFrom = (env: AskEnv, names: ReadonlyArray<string>): ReadonlyArray<string> =>
  names.filter(name => present(env[name]) === undefined);

/**
 * Whether the environment holds a credential `reso-cert ask` can use, by presence only.
 *
 * The command stays the authority on the credential itself. This answers one question, so that a server with no
 * credential, or half of one, says what to add without starting a process or sending anything.
 */
export const askCredentialState = (env: AskEnv): AskCredentialState => {
  if (present(env[ENV_CERT_API_TOKEN]) !== undefined) return { kind: 'ready' };
  const missingFromSet = absentFrom(env, ASK_CLIENT_CREDENTIAL_NAMES);
  if (present(env[ENV_RESO_CLIENT_SECRET]) !== undefined) {
    return missingFromSet.length === 0 ? { kind: 'ready' } : { kind: 'incomplete', missing: missingFromSet };
  }
  if (present(env[ENV_CERTIFICATION_API_KEY]) !== undefined) {
    // The command takes the address of RESO's services from TOKEN_URI whenever no bearer token is given.
    return present(env[ENV_RESO_TOKEN_URI]) === undefined ? { kind: 'incomplete', missing: [ENV_RESO_TOKEN_URI] } : { kind: 'ready' };
  }
  return missingFromSet.length < ASK_CLIENT_CREDENTIAL_NAMES.length ? { kind: 'incomplete', missing: missingFromSet } : { kind: 'none' };
};

/**
 * The environment the command runs in: the server's own, with two things settled.
 *
 * The Assistant's address is always set, to the override or the default, because the published command has no default
 * of its own. And every credential variable is set, to an empty value when the server has none: the command reads an
 * environment file from its working directory for variables that are unset, and a variable that is set, even empty, is
 * left alone. So the credential it uses is the server's and no other.
 */
export const askCommandEnv = (env: AskEnv): Record<string, string | undefined> => ({
  ...env,
  ...Object.fromEntries(ASK_CREDENTIAL_NAMES.map(name => [name, env[name] ?? ''])),
  [ENV_ASSISTANT_ORIGIN]: present(env[ENV_ASSISTANT_ORIGIN]) ?? DEFAULT_ASSISTANT_ORIGIN
});

/**
 * The server's environment with a signed-in person's access token as the one credential in it.
 *
 * Every other credential variable is emptied, so the command asks as the person who signed in and cannot fall back to
 * a credentials file that may belong to someone else. The handler masks with this same environment, so the token is
 * removed from anything the command printed before a result is returned.
 */
export const askSessionEnv = (env: AskEnv, accessToken: string): AskEnv => ({
  ...env,
  ...Object.fromEntries(ASK_CREDENTIAL_NAMES.map(name => [name, ''])),
  [ENV_CERT_API_TOKEN]: accessToken
});

/** What running the command came to. */
export interface AskRunResult {
  /** The exit code, or undefined when the process did not exit on its own. */
  readonly exitCode?: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  /** Why the process could not be started or read, when it could not. */
  readonly failure?: string;
}

export interface AskRunInput {
  readonly question: string;
  readonly env: Record<string, string | undefined>;
  readonly timeoutMs: number;
}

/** Runs the command. A test passes its own, so no process is started and nothing is sent. */
export type AskRunner = (input: AskRunInput) => Promise<AskRunResult>;

const CERTIFICATION_PACKAGE = '@reso-standards/reso-certification';
const COMMAND_ENTRY: ReadonlyArray<string> = ['dist', 'cli', 'index.js'];

/**
 * The path of the dependency's command-line entry, or undefined when it is not installed.
 *
 * Looked for in each `node_modules` directory Node would search from this file, nearest first, which is the same from
 * a checkout and from an installed package. It is found by path because the package's exports name its library entry
 * only, and the command is run as a program, not imported.
 */
export const askCommandPath = (): string | undefined =>
  (createRequire(import.meta.url).resolve.paths(CERTIFICATION_PACKAGE) ?? [])
    .map(directory => join(directory, CERTIFICATION_PACKAGE, ...COMMAND_ENTRY))
    .find(candidate => existsSync(candidate));

/** The arguments after the script path. `--` ends the options, so a question that starts with a dash stays a question. */
export const askCommandArgs = (question: string): ReadonlyArray<string> => ['ask', '--json', '--quiet', '--', question];

/** Runs `reso-cert ask --json --quiet` with this Node, and never through a shell. */
export const runAskCommand: AskRunner = ({ question, env, timeoutMs }) =>
  new Promise(resolve => {
    const command = askCommandPath();
    if (command === undefined) {
      resolve({ stdout: '', stderr: '', timedOut: false, failure: `the ${CERTIFICATION_PACKAGE} command is not installed` });
      return;
    }
    execFile(
      process.execPath,
      [command, ...askCommandArgs(question)],
      { env, timeout: timeoutMs, maxBuffer: ASK_MAX_OUTPUT_BYTES, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ exitCode: 0, stdout, stderr, timedOut: false });
          return;
        }
        const exitCode = typeof error.code === 'number' ? error.code : undefined;
        // A timeout ends the process with a signal and no code. Too much output ends it with a named code, which is a failure.
        const timedOut = error.killed === true && (error.code === null || error.code === undefined);
        const failure = exitCode === undefined && !timedOut ? String(error.code ?? 'the command could not be run') : undefined;
        resolve({
          ...(exitCode === undefined ? {} : { exitCode }),
          stdout,
          stderr,
          timedOut,
          ...(failure === undefined ? {} : { failure })
        });
      }
    );
  });

/** A source the answer drew on. */
export interface AskSource {
  readonly title: string;
  readonly ref?: string;
}

/** A section of the answer a reviewer did not confirm, or did not get to. */
export interface AskUnconfirmed {
  readonly heading: string;
  readonly status: string;
  readonly statements: ReadonlyArray<string>;
  readonly reason?: string;
}

/** The tool's structured content. */
export interface AskToolAnswer {
  readonly [key: string]: unknown;
  readonly answer: string;
  readonly sources: ReadonlyArray<AskSource>;
  readonly unconfirmed: ReadonlyArray<AskUnconfirmed>;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() !== '' ? value : undefined);

const sourceFrom = (value: unknown): ReadonlyArray<AskSource> => {
  if (!isRecord(value)) return [];
  const title = text(value.title);
  const ref = text(value.ref);
  return title === undefined ? [] : [{ title, ...(ref === undefined ? {} : { ref }) }];
};

const unconfirmedFrom = (value: unknown): ReadonlyArray<AskUnconfirmed> => {
  if (!isRecord(value)) return [];
  const heading = text(value.heading);
  const status = text(value.status);
  if (heading === undefined || status === undefined) return [];
  const reason = text(value.reason);
  const statements = Array.isArray(value.statements) ? value.statements.flatMap(item => text(item) ?? []) : [];
  return [{ heading, status, statements, ...(reason === undefined ? {} : { reason }) }];
};

/** The answer in what `reso-cert ask --json` printed, or undefined when it holds none. */
export const readAskOutput = (stdout: string): AskToolAnswer | undefined => {
  const parsed = ((): unknown => {
    try {
      return JSON.parse(stdout) as unknown;
    } catch {
      return undefined;
    }
  })();
  if (!isRecord(parsed)) return undefined;
  const answer = text(parsed.answer);
  if (answer === undefined) return undefined;
  return {
    answer,
    sources: Array.isArray(parsed.citations) ? parsed.citations.flatMap(sourceFrom) : [],
    unconfirmed: Array.isArray(parsed.sectionReviews) ? parsed.sectionReviews.flatMap(unconfirmedFrom) : []
  };
};

const STATUS_NOT_CONFIRMED = 'not-confirmed';

/** The answer as text, for a client that shows only text: the answer, what a reviewer could not confirm, the sources. */
export const renderAskAnswer = (answer: AskToolAnswer): string => {
  const unconfirmed = answer.unconfirmed.map(item =>
    item.status === STATUS_NOT_CONFIRMED
      ? `- ${item.heading}: ${item.statements.length > 0 ? item.statements.join(' / ') : 'not confirmed'}`
      : `- ${item.heading}: not reviewed${item.reason === undefined ? '' : ` (${item.reason})`}`
  );
  const sources = answer.sources.map(source => `- ${source.title}${source.ref === undefined ? '' : ` (${source.ref})`}`);
  return [
    answer.answer.trim(),
    ...(unconfirmed.length > 0 ? ['', 'A reviewer could not confirm:', ...unconfirmed] : []),
    ...(sources.length > 0 ? ['', 'Sources:', ...sources] : [])
  ].join('\n');
};

const ERROR_PREFIX = 'Error:';

/** The command's own account of a failure: its last `Error:` line. Nothing else it wrote is passed on. */
const commandError = (stderr: string): string | undefined =>
  stderr
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith(ERROR_PREFIX))
    .map(line => line.slice(ERROR_PREFIX.length).trim())
    .filter(line => line !== '')
    .at(-1);

/** Removes every secret the environment holds from a message. The command masks its own output; this does not rely on it. */
const withoutSecrets = (message: string, env: AskEnv): string =>
  ASK_SECRET_NAMES.flatMap(name => present(env[name]) ?? []).reduce((masked, secret) => masked.split(secret).join('***'), message);

export interface AskToolResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: AskToolAnswer;
  isError?: boolean;
}

const failed = (message: string): AskToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

/** What a handler may tell a waiting client. Absent when the client asked for no progress. */
export interface AskContext {
  readonly progress?: (progress: number, message: string) => Promise<void>;
}

export interface AskDependencies {
  readonly env: AskEnv;
  readonly run: AskRunner;
  readonly timeoutMs: number;
  readonly progressIntervalMs: number;
  readonly now: () => number;
  /** Where a sign-in made through `authorize` is kept. */
  readonly sessions: ResoSessionStore;
}

const seconds = (milliseconds: number): number => Math.round(milliseconds / 1000);

const refusedMessage = (said: string | undefined): string =>
  [
    `RESO's Assistant refused this request${said === undefined ? '.' : `: ${said}`}`,
    'If the credential or the sign-in is current and the account has access to the Assistant, the refusal may have come from the network in front of the Assistant, such as a firewall or a VPN, and not from sign-in.',
    NEVER_IN_CHAT
  ].join(' ');

const resultFrom = (run: AskRunResult, deps: AskDependencies): AskToolResult => {
  if (run.timedOut) {
    return failed(
      `RESO's Assistant did not answer within ${seconds(deps.timeoutMs)} seconds, so the question was stopped and no answer came back. Try again, or ask a narrower question.`
    );
  }
  if (run.failure !== undefined) return failed(`The question could not be asked (${run.failure}). Nothing came back.`);
  const said = commandError(run.stderr);
  const safe = said === undefined ? undefined : withoutSecrets(said, deps.env);
  if (run.exitCode === EXIT_REFUSED) return failed(refusedMessage(safe));
  if (run.exitCode !== 0) {
    return failed(
      safe === undefined
        ? `The question could not be answered, and the reason was not given (exit code ${run.exitCode ?? 'unknown'}).`
        : `The question could not be answered: ${safe}`
    );
  }
  const answer = readAskOutput(run.stdout);
  if (answer === undefined) return failed("RESO's Assistant finished without an answer that could be read. Try again.");
  return { content: [{ type: 'text', text: renderAskAnswer(answer) }], structuredContent: answer };
};

/**
 * Tells a waiting client the question is still being answered, at an interval, until `work` settles.
 *
 * The command prints nothing until the answer is complete, so elapsed time is the only progress there is to report.
 * The interval is not a delay and orders nothing: it exists so a client that extends its own time limit on progress
 * keeps waiting for an answer that takes a minute.
 */
const withProgress = async <T>(work: Promise<T>, context: AskContext, deps: AskDependencies): Promise<T> => {
  const report = context.progress;
  if (report === undefined) return work;
  const started = deps.now();
  const tell = (message: string): void => {
    report(seconds(deps.now() - started), message).catch(() => undefined);
  };
  tell("The question was sent to RESO's Assistant. An answer can take up to a minute.");
  const timer = setInterval(
    () => tell(`Still waiting for RESO's Assistant (${seconds(deps.now() - started)} seconds so far).`),
    deps.progressIntervalMs
  );
  return work.finally(() => clearInterval(timer));
};

type SessionCredential =
  | { readonly kind: 'none' }
  | { readonly kind: 'token'; readonly accessToken: string }
  | { readonly kind: 'failed'; readonly result: AskToolResult };

/**
 * The signed-in person's current access token, renewed first when it is close to expiring.
 *
 * A sign-in the Cert API no longer honors is dropped and said to have ended. Any other failure to renew leaves it in
 * place, since the next question may find the Cert API reachable again. Either way nothing is sent.
 */
const sessionCredential = async (sessions: ResoSessionStore): Promise<SessionCredential> => {
  const session = sessions.current();
  if (session === undefined) return { kind: 'none' };
  try {
    return { kind: 'token', accessToken: await session.accessToken() };
  } catch (error) {
    if (isSignInFailure(error) && error.status === 401) {
      await sessions.end();
      return { kind: 'failed', result: failed(ASK_SIGN_IN_ENDED_MESSAGE) };
    }
    const why = isSignInFailure(error) ? ` ${error.message}` : '';
    return { kind: 'failed', result: failed(`The RESO sign-in could not be renewed, so nothing was sent.${why}`) };
  }
};

/** Builds the handler. The defaults ask for real; a test passes an environment and a runner of its own. */
export const createAskHandler =
  (overrides: Partial<AskDependencies> = {}) =>
  async (args: Record<string, unknown>, context: AskContext = {}): Promise<AskToolResult> => {
    const deps: AskDependencies = {
      env: process.env,
      run: runAskCommand,
      timeoutMs: ASK_TIMEOUT_MS,
      progressIntervalMs: ASK_PROGRESS_INTERVAL_MS,
      now: Date.now,
      sessions: resoSessions,
      ...overrides
    };
    const question = typeof args.question === 'string' ? args.question.trim() : '';
    if (question === '') return failed('A question is required. Nothing was sent.');
    if (question.length > ASK_MAX_QUESTION_LENGTH) {
      return failed(
        `The question is ${question.length} characters, and the most that can be sent is ${ASK_MAX_QUESTION_LENGTH}. Include only what the question needs. Nothing was sent.`
      );
    }
    // A person who signed in asks as themselves. Otherwise the credential is the one the server was started with.
    const signedIn = await sessionCredential(deps.sessions);
    if (signedIn.kind === 'failed') return signedIn.result;
    if (signedIn.kind === 'token') {
      const env = askSessionEnv(deps.env, signedIn.accessToken);
      const run = await withProgress(deps.run({ question, env: askCommandEnv(env), timeoutMs: deps.timeoutMs }), context, deps);
      return resultFrom(run, { ...deps, env });
    }
    const credential = askCredentialState(deps.env);
    if (credential.kind === 'none') return failed(ASK_NO_CREDENTIAL_MESSAGE);
    if (credential.kind === 'incomplete') {
      return failed(
        `The ${ASK_TOOL_NAME} tool needs a RESO credential, and the one this MCP server has is incomplete: ${credential.missing.join(', ')} ${credential.missing.length === 1 ? 'is' : 'are'} missing. Nothing was sent. ${ASK_HOW_TO_ADD_CREDENTIAL} ${ASK_SIGN_IN_HINT} ${NEVER_IN_CHAT}`
      );
    }
    const run = await withProgress(deps.run({ question, env: askCommandEnv(deps.env), timeoutMs: deps.timeoutMs }), context, deps);
    return resultFrom(run, deps);
  };

export const handleAsk = createAskHandler();
