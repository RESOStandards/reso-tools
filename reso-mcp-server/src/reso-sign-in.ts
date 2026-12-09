/**
 * `authorize` with the RESO flag: signs a person in to RESO with the code emailed to them, so `ask` works for someone
 * who has no API credential.
 *
 * The calls are the ones `reso-cert shell` makes, at the same address: a code is asked for, the code is exchanged for
 * tokens, and the session is read to learn whether member services are open to the person.
 *
 * The code never passes through the conversation. The AI gives the address and the flag, and nothing else. The code is
 * asked for by the MCP client itself, through a prompt this module is handed (`promptForCode`), and the answer comes
 * back to this server. A client that cannot prompt gets no prompt function, and then nothing is requested at all: the
 * result says so and points to the credentials file. There is no argument a code could be passed in, and no result
 * ever asks the AI to collect one.
 *
 * What a result may say: the address, whether the sign-in worked, and the Cert API's own words when it did not. Never
 * a token and never the code.
 */
import { ASK_HOW_TO_ADD_CREDENTIAL, ASK_TOOL_NAME } from './ask.js';
import { ARG_EMAIL, ARG_RESO, AUTHORIZE_TOOL_NAME } from './auth-env.js';
import { type ResoSession, type ResoSessionStore, openResoSession, resoSessions } from './reso-session.js';
import {
  type CertApiTransport,
  DEFAULT_CERT_API_ORIGIN,
  type SessionAnswer,
  type SignInTokens,
  isSignInFailure,
  requestCode,
  verifyCode
} from './reso-sign-in-transport.js';

/** What the person did with the prompt for the code. */
export type CodePromptAnswer =
  | { readonly kind: 'code'; readonly code: string }
  | { readonly kind: 'declined' }
  | { readonly kind: 'canceled' };

/** Asks the person for the code, outside the conversation. `message` is shown with the prompt. */
export type CodePrompt = (message: string) => Promise<CodePromptAnswer>;

/** What the sign-in may use besides its arguments. `promptForCode` is absent when the client cannot prompt. */
export interface ResoSignInContext {
  readonly promptForCode?: CodePrompt;
}

/** Codes that may be tried against one emailed code before the person is asked to start again. The shell's number. */
export const MAX_CODE_ATTEMPTS = 3;

/** How long one request to the Cert API may take, so a sign-out at shutdown cannot hold the server open. */
export const CERT_API_TIMEOUT_MS = 15_000;

const fetchWithDeadline: typeof fetch = (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(CERT_API_TIMEOUT_MS) });

export interface ResoSignInDependencies {
  /** The Cert API to sign in at. */
  readonly apiOrigin: string;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly sessions: ResoSessionStore;
  readonly maxAttempts: number;
}

export interface ResoSignInResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const said = (message: string): ResoSignInResult => ({ content: [{ type: 'text', text: message }] });
const failed = (message: string): ResoSignInResult => ({ ...said(message), isError: true });

const NEVER_RELAY_THE_CODE =
  'Do not ask the person to type the code in the chat, and do not pass one in a tool call: the code is entered only in a prompt the MCP client shows.';

const HOW_TO_START_AGAIN = `To start again with a new code, call ${AUTHORIZE_TOOL_NAME} with ${ARG_RESO} set to true and the ${ARG_EMAIL}.`;

/** Returned when the flag is set and no address came with it. Nothing is sent. */
export const RESO_EMAIL_REQUIRED_MESSAGE = `Signing in to RESO needs the address the person signs in to certification.reso.org with. Pass it as ${ARG_EMAIL}, beside ${ARG_RESO}. An email address is not a secret, so the person can say it in the chat. Nothing was sent.`;

/** Returned when the client cannot prompt for the code. No code is requested and nothing is sent. */
export const RESO_NO_PROMPT_MESSAGE = [
  'This MCP client cannot prompt the person for a sign-in code (it did not declare MCP form elicitation), so no code was requested and nothing was sent.',
  NEVER_RELAY_THE_CODE,
  `The ${ASK_TOOL_NAME} tool also works with a RESO credential. ${ASK_HOW_TO_ADD_CREDENTIAL}`
].join(' ');

/** True when the flag is set. A client that sends every argument as text sends the word. */
export const wantsResoSignIn = (args: Record<string, unknown>): boolean => args[ARG_RESO] === true || args[ARG_RESO] === 'true';

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const MASK = '***';

/** The result with every secret this sign-in handled removed from its text, whatever the Cert API chose to say. */
const withoutSecrets = (result: ResoSignInResult, secrets: ReadonlyArray<string>): ResoSignInResult => ({
  ...result,
  content: result.content.map(item => ({ ...item, text: secrets.reduce((masked, secret) => masked.split(secret).join(MASK), item.text) }))
});

const emailFrom = (args: Record<string, unknown>): string | undefined => {
  const value = args[ARG_EMAIL];
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed === '' ? undefined : trimmed;
};

/** Shown with the prompt. `notice` is why the last code was refused, when one was. */
const promptMessage = (email: string, notice: string | undefined): string =>
  [
    ...(notice === undefined ? [] : [notice]),
    `If ${email} can sign in to certification.reso.org, RESO has emailed it a code. Enter the code to sign this MCP server in to RESO.`
  ].join(' ');

type CodeOutcome =
  | { readonly kind: 'tokens'; readonly tokens: SignInTokens }
  | { readonly kind: 'declined' }
  | { readonly kind: 'canceled' }
  | { readonly kind: 'unanswered' }
  | { readonly kind: 'out-of-attempts' };

/** Prompts for the code until one works, the person stops, or `maxAttempts` codes have been refused. */
const enterCode = async (
  input: {
    readonly transport: CertApiTransport;
    readonly email: string;
    readonly session: string | undefined;
    readonly prompt: CodePrompt;
    readonly maxAttempts: number;
  },
  attempt = 1,
  notice?: string
): Promise<CodeOutcome> => {
  if (attempt > input.maxAttempts) return { kind: 'out-of-attempts' };
  // A prompt that fails is not quoted: what a client sends back with a failed prompt is not this module's to repeat.
  const answer = await input.prompt(promptMessage(input.email, notice)).catch(() => undefined);
  if (answer === undefined) return { kind: 'unanswered' };
  if (answer.kind !== 'code') return answer;
  try {
    const tokens = await verifyCode({
      ...input.transport,
      email: input.email,
      code: answer.code,
      ...(input.session === undefined ? {} : { session: input.session })
    });
    return { kind: 'tokens', tokens };
  } catch (error) {
    if (!isSignInFailure(error) || (error.status !== 400 && error.status !== 401)) throw error;
    return enterCode(input, attempt + 1, error.message);
  }
};

/** Who is signed in, in a person's words. The Cert API's address and name when it gave them, else the one typed. */
const whoIs = (answer: Extract<SessionAnswer, { kind: 'signed-in' }>, email: string): string => {
  const address = answer.person.email ?? email;
  return answer.person.fullName === undefined ? address : `${answer.person.fullName} (${address})`;
};

const notFinished = (why: string): ResoSignInResult => failed(`${why} No sign-in was kept from this attempt. ${HOW_TO_START_AGAIN}`);

/**
 * Reads the new session and keeps it only when the Cert API says who the person is. A refusal of member services, or
 * no answer, ends the sign-in at the Cert API and keeps nothing.
 */
const admit = async (session: ResoSession, deps: ResoSignInDependencies): Promise<ResoSignInResult> => {
  const answer = await session.check().catch(async (error: unknown) => {
    await session.end();
    throw error;
  });
  if (answer.kind === 'refused') {
    await session.end();
    return failed(
      `The code was accepted, but RESO member services are not open to ${session.email}, so the ${ASK_TOOL_NAME} tool cannot ask with this sign-in. RESO's reason: ${answer.message} The sign-in was ended and nothing was kept.`
    );
  }
  deps.sessions.hold(session);
  return said(
    `Signed in to RESO as ${whoIs(answer, session.email)}. The ${ASK_TOOL_NAME} tool now asks with this sign-in. It is held in this MCP server's memory only, and it is ended when the server stops. RESO's Assistant still decides on each question whether the account may ask.`
  );
};

/** Builds the handler. The defaults sign in for real; a test passes an address, a `fetch` and a store of its own. */
export const createResoSignInHandler =
  (overrides: Partial<ResoSignInDependencies> = {}) =>
  async (args: Record<string, unknown>, context: ResoSignInContext = {}): Promise<ResoSignInResult> => {
    const deps: ResoSignInDependencies = {
      apiOrigin: DEFAULT_CERT_API_ORIGIN,
      fetch: fetchWithDeadline,
      now: Date.now,
      sessions: resoSessions,
      maxAttempts: MAX_CODE_ATTEMPTS,
      ...overrides
    };
    const email = emailFrom(args);
    if (email === undefined) return failed(RESO_EMAIL_REQUIRED_MESSAGE);
    // Before anything is sent: a code nobody can be prompted for would have nowhere to go but the chat.
    const prompt = context.promptForCode;
    if (prompt === undefined) return failed(RESO_NO_PROMPT_MESSAGE);

    const transport: CertApiTransport = { apiOrigin: deps.apiOrigin, fetch: deps.fetch };
    // Every code typed and every token issued in this call, so none of them can come back in the result. It is
    // filled as they come into existence and dies with the call.
    const secrets: string[] = [];
    const remembering: CodePrompt = async message => {
      const answer = await prompt(message);
      if (answer.kind === 'code') secrets.push(answer.code);
      return answer;
    };
    const attempt = async (): Promise<ResoSignInResult> => {
      try {
        const opened = await requestCode({ ...transport, email });
        if (opened.session !== undefined) secrets.push(opened.session);
        const outcome = await enterCode({
          transport,
          email,
          session: opened.session,
          prompt: remembering,
          maxAttempts: deps.maxAttempts
        });
        if (outcome.kind === 'declined') return notFinished('The person declined the prompt for the code.');
        if (outcome.kind === 'canceled') return notFinished('The prompt for the code was closed without a code.');
        if (outcome.kind === 'unanswered') return notFinished('The MCP client did not return an answer to the prompt for the code.');
        if (outcome.kind === 'out-of-attempts') return notFinished(`${deps.maxAttempts} codes did not work.`);
        secrets.push(outcome.tokens.accessToken, outcome.tokens.refreshToken);
        // One sign-in at a time: an earlier one is ended before the new one is looked at.
        await deps.sessions.end();
        return await admit(openResoSession({ ...transport, email, tokens: outcome.tokens, now: deps.now }), deps);
      } catch (error) {
        // Only the transport's own words are passed on.
        return notFinished(
          isSignInFailure(error) ? `The sign-in to RESO did not finish: ${messageOf(error)}` : 'The sign-in to RESO did not finish.'
        );
      }
    };
    return withoutSecrets(await attempt(), secrets);
  };

export const handleResoSignIn = createResoSignInHandler();
