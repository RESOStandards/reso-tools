/**
 * Commands at the signed-in shell's prompt: which lines are commands, running one exactly as the stateless CLI runs
 * it, and answering its requests for tokens from the person's session.
 *
 * Each command is a child process of the same CLI, so the shell can never offer a different command or option than
 * `reso-cert` itself, and a command's exit code, output and Ctrl-C are its own. The session never leaves the shell: a
 * command asks for a token over the IPC channel when it needs one (signed-in-shell.ts) and the shell answers.
 */
import { fork as nodeFork } from 'node:child_process';
import { readOAuth2ErrorFields } from './auth.js';
import {
  DEFAULT_RESO_SERVICES_URL,
  SHELL_TOKEN_ANSWER,
  SIGNED_IN_SHELL_VARIABLE,
  type ShellTokenAnswer,
  type ShellTokenKind,
  isShellTokenRequest
} from './signed-in-shell.js';

/** The CLI's own name, accepted before a command so a line copied from documentation runs as written. */
export const COMMAND_PREFIX = 'reso-cert';

/** The Cert API's token endpoint, relative to its origin. */
export const TOKEN_PATH = '/api/v1/oauth/token';

/** Renew a services token this long before it lapses, as the session renews its own. */
export const SERVICES_RENEW_BEFORE_MS = 60_000;

/** How long a services token is taken to last when the Cert API does not say: one hour. */
export const DEFAULT_SERVICES_TOKEN_SECONDS = 3_600;

/** The exit code of a command stopped with Ctrl-C, as a POSIX shell reports it. */
export const INTERRUPTED_EXIT = 130;

/** The result of splitting a line into words. */
export type SplitLine = { readonly ok: true; readonly words: ReadonlyArray<string> } | { readonly ok: false; readonly problem: string };

interface SplitState {
  readonly words: ReadonlyArray<string>;
  readonly current: string | undefined;
  readonly quote: "'" | '"' | undefined;
  readonly escaped: boolean;
}

const START: SplitState = { words: [], current: undefined, quote: undefined, escaped: false };

const withChar = (state: SplitState, char: string): SplitState => ({ ...state, current: `${state.current ?? ''}${char}`, escaped: false });

const step = (state: SplitState, char: string): SplitState => {
  if (state.escaped) return withChar(state, char);
  if (state.quote === "'") return char === "'" ? { ...state, quote: undefined } : withChar(state, char);
  if (state.quote === '"') {
    if (char === '"') return { ...state, quote: undefined };
    if (char === '\\') return { ...state, escaped: true };
    return withChar(state, char);
  }
  if (char === "'" || char === '"') return { ...state, quote: char, current: state.current ?? '' };
  if (char === '\\') return { ...state, escaped: true, current: state.current ?? '' };
  if (/\s/.test(char))
    return state.current === undefined ? state : { ...state, words: [...state.words, state.current], current: undefined };
  return withChar(state, char);
};

/**
 * Splits a line into words as a POSIX shell would, without any expansion: whitespace separates words; single quotes
 * keep everything inside; double quotes keep everything, and a backslash in them keeps the next character; a
 * backslash outside quotes keeps the next character. Nothing is expanded: `$HOME`, `~` and `*` stay as typed.
 */
export const splitCommandLine = (line: string): SplitLine => {
  const end = [...line].reduce(step, START);
  if (end.quote !== undefined) return { ok: false, problem: `The ${end.quote === "'" ? 'single' : 'double'} quote is not closed.` };
  if (end.escaped) return { ok: false, problem: 'The line ends with a backslash.' };
  return { ok: true, words: end.current === undefined ? end.words : [...end.words, end.current] };
};

/** What a line typed at the prompt is. */
export type ShellLine =
  | { readonly kind: 'command'; readonly argv: ReadonlyArray<string> }
  | { readonly kind: 'question'; readonly text: string }
  | { readonly kind: 'already-in-shell' }
  | { readonly kind: 'problem'; readonly message: string };

const question = (text: string): ShellLine => ({ kind: 'question', text });

/**
 * Whether a line is a command or a question. It is a command when its first word, after an optional `reso-cert`, is
 * one of the CLI's commands; anything else is a question for the Assistant. A line ending in a question mark is always
 * a question, so "validate this?" is asked rather than run; `/ask` forces one either way (shell-command.ts).
 * `ask` is the shell's own conversation, and `shell` is where the person already is.
 */
export const classifyLine = (text: string, commands: ReadonlySet<string>): ShellLine => {
  if (text.endsWith('?')) return question(text);
  const words = text.split(/\s+/);
  if (words[0] === COMMAND_PREFIX && words.length === 1)
    return { kind: 'problem', message: `Type a command after ${COMMAND_PREFIX}, or /help.` };
  const first = words[0] === COMMAND_PREFIX ? words[1] : words[0];
  if (first === undefined || !commands.has(first)) return question(text);
  const split = splitCommandLine(text);
  if (!split.ok) return { kind: 'problem', message: split.problem };
  const argv = split.words[0] === COMMAND_PREFIX ? split.words.slice(1) : split.words;
  if (argv[0] === 'ask')
    return argv.length > 1 ? question(argv.slice(1).join(' ')) : { kind: 'problem', message: 'Type a question after ask.' };
  if (argv[0] === 'shell') return { kind: 'already-in-shell' };
  return { kind: 'command', argv };
};

/** Where the shell gets a token for a command: the person's session. */
export interface ShellCredentials {
  readonly token: (kind: ShellTokenKind) => Promise<string>;
}

const BEARER = /^Bearer\s+/i;

/**
 * The tokens a signed-in session can give a command: the session's own access token for the Cert API, which accepts
 * it, and a RESO Services token the Cert API grants on that session. The services token is asked for as the desktop
 * asks for it: the client-credentials grant with the session as the bearer, so no client secret is involved. It is
 * kept until shortly before it lapses. A redirect from the token endpoint is never followed.
 */
export const sessionCredentials = (input: {
  readonly authorization: () => Promise<string>;
  readonly apiOrigin: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly onSecret?: (value: string) => void;
}): ShellCredentials => {
  const now = input.now ?? Date.now;
  const request = input.fetch ?? fetch;
  // The services token in hand, replaced when it is about to lapse. Held in this closure only.
  const held: { token: string | undefined; renewAt: number } = { token: undefined, renewAt: 0 };

  const servicesToken = async (): Promise<string> => {
    if (held.token !== undefined && now() < held.renewAt) return held.token;
    const response = await request(`${input.apiOrigin}${TOKEN_PATH}`, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: await input.authorization()
      },
      body: 'grant_type=client_credentials'
    });
    const body: unknown = await response.json().catch(() => undefined);
    const token = typeof body === 'object' && body !== null && 'access_token' in body ? body.access_token : undefined;
    if (!response.ok || typeof token !== 'string' || token === '') {
      const fields = readOAuth2ErrorFields(body);
      const reason = fields === undefined ? '' : `: ${fields.error}${fields.description === undefined ? '' : `, ${fields.description}`}`;
      throw new Error(`The Cert API did not grant a RESO Services token for this sign-in (HTTP ${response.status}${reason}).`);
    }
    input.onSecret?.(token);
    const seconds =
      typeof body === 'object' && body !== null && 'expires_in' in body && typeof body.expires_in === 'number' && body.expires_in > 0
        ? body.expires_in
        : DEFAULT_SERVICES_TOKEN_SECONDS;
    held.token = token;
    held.renewAt = now() + seconds * 1000 - SERVICES_RENEW_BEFORE_MS;
    return token;
  };

  return {
    token: async kind => (kind === 'services' ? servicesToken() : (await input.authorization()).replace(BEARER, ''))
  };
};

/** A started command, as much of a child process as the shell uses. */
export interface ForkedCommand {
  readonly connected: boolean;
  readonly send: (message: ShellTokenAnswer, callback: (error: Error | null) => void) => unknown;
  readonly on: {
    (event: 'message', listener: (message: unknown) => void): unknown;
    (event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
    (event: 'error', listener: (error: Error) => void): unknown;
  };
}

export type ForkCommand = (
  entry: string,
  argv: ReadonlyArray<string>,
  options: { readonly env: NodeJS.ProcessEnv; readonly stdio: ['ignore', 'inherit', 'inherit', 'ipc'] }
) => ForkedCommand;

const defaultFork: ForkCommand = (entry, argv, options) => nodeFork(entry, [...argv], { env: options.env, stdio: [...options.stdio] });

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * The environment a command starts with: the shell's own, plus where the person signed in and, when the shell has
 * none, RESO's services address. No token is ever put here.
 */
export const commandEnvironment = (env: NodeJS.ProcessEnv, apiOrigin: string): NodeJS.ProcessEnv => ({
  ...env,
  [SIGNED_IN_SHELL_VARIABLE]: apiOrigin,
  RESO_SERVICES_URL: env.RESO_SERVICES_URL?.trim() ? env.RESO_SERVICES_URL : DEFAULT_RESO_SERVICES_URL
});

/**
 * Runs one command as the stateless CLI would, answering its token requests from `credentials`, and resolves its exit
 * code. The command reads no input: the terminal stays with the shell, and a command that would read standard input
 * takes a file instead. Ctrl-C reaches the command, which stops with 130.
 */
export const runCliCommand = (input: {
  readonly argv: ReadonlyArray<string>;
  readonly entry: string;
  readonly apiOrigin: string;
  readonly credentials: ShellCredentials;
  readonly env?: NodeJS.ProcessEnv;
  readonly fork?: ForkCommand;
}): Promise<number> =>
  new Promise<number>((resolve, reject) => {
    const child = (input.fork ?? defaultFork)(input.entry, input.argv, {
      env: commandEnvironment(input.env ?? process.env, input.apiOrigin),
      stdio: ['ignore', 'inherit', 'inherit', 'ipc']
    });
    const answer = (message: ShellTokenAnswer): void => {
      // A command that has already ended cannot be answered; the callback keeps that from being an error.
      if (child.connected) child.send(message, () => undefined);
    };
    child.on('message', message => {
      if (!isShellTokenRequest(message)) return;
      input.credentials.token(message.kind).then(
        token => answer({ type: SHELL_TOKEN_ANSWER, id: message.id, ok: true, token }),
        (error: unknown) => answer({ type: SHELL_TOKEN_ANSWER, id: message.id, ok: false, message: messageOf(error) })
      );
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? INTERRUPTED_EXIT : 1)));
  });
