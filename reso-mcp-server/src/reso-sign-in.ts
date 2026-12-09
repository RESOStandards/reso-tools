/**
 * `authorize` with the RESO flag: signs a person in to RESO with the code emailed to them, so `ask` works for someone
 * who has no API credential.
 *
 * The calls are the ones `reso-cert shell` makes, at the same address: a code is asked for, the code is exchanged for
 * tokens, and the session is read to learn whether member services are open to the person.
 *
 * The code never passes through the conversation or the MCP client. The AI gives the address and the flag, and nothing
 * else. The person types the code into a page this server serves on their own computer (`sign-in-page.ts`), and the
 * code goes from that page to the Cert API. A client that declared URL mode elicitation is asked to open the page
 * (`sign-in-link.ts`) and is told when it has finished. Any other client is given the page's address in the result,
 * for the person to open. Either way there is no argument a code could be passed in, and no result asks the AI to
 * collect one.
 *
 * What a result may say: the address, the page's link, whether the sign-in worked, and the Cert API's own words when
 * it did not. Never a token and never the code. The link is not a secret that signs anyone in: it finds the page, and
 * the page still needs the code.
 */
import { randomUUID } from 'node:crypto';
import { ASK_TOOL_NAME } from './ask.js';
import { ARG_EMAIL, ARG_RESO, AUTHORIZE_TOOL_NAME } from './auth-env.js';
import { type ResoSession, type ResoSessionStore, openResoSession, resoSessions } from './reso-session.js';
import {
  type CertApiTransport,
  DEFAULT_CERT_API_ORIGIN,
  type SessionAnswer,
  isSignInFailure,
  requestCode,
  verifyCode
} from './reso-sign-in-transport.js';
import { type CodeVerdict, type PageEnd, type SignInPage, type SignInPages, signInPages } from './sign-in-page.js';

/** What the person did with the request to open the page, as the MCP client reports it. */
export type LinkAnswer = 'accept' | 'decline' | 'cancel';

/** A client's way of opening the page for the person, present only when the client declared URL mode elicitation. */
export interface SignInLink {
  /** Asks the client to open `url`. Resolves with what the person chose, which says nothing about the page itself. */
  readonly open: (request: { readonly elicitationId: string; readonly url: string; readonly message: string }) => Promise<LinkAnswer>;
  /** Tells the client the page opened for `elicitationId` has finished. */
  readonly completed: (elicitationId: string) => Promise<void>;
}

/** What the sign-in may use besides its arguments. */
export interface ResoSignInContext {
  /** Absent when the client cannot be asked to open the page. The link then goes in the result. */
  readonly link?: SignInLink;
  /** Sends the client a progress notice, when it asked for progress on the call. */
  readonly progress?: (progress: number, message: string) => Promise<void>;
  /** The tool call's own signal. A call the client cancels stops waiting; the page stays open. */
  readonly signal?: AbortSignal;
}

/** Codes that may be tried on one page before the person is asked to start again. The shell's number. */
export const MAX_CODE_ATTEMPTS = 3;

/**
 * How long a page, and the id in its address, last after the code is requested.
 *
 * The transport this package copies, and the shell that uses it, do not state how long the Cert API honors an emailed
 * code, so this is this server's own limit and not the code's. A code the Cert API has stopped honoring is refused as
 * a wrong code is.
 */
export const SIGN_IN_PAGE_LIFETIME_MS = 10 * 60_000;

/** How long one `authorize` call waits for the page to finish before it answers that the page is still open. */
export const SIGN_IN_WAIT_MS = 180_000;

/** How often a waiting client is told the page is still open. */
export const SIGN_IN_PROGRESS_INTERVAL_MS = 10_000;

/** How long one request to the Cert API may take, so a sign-out at shutdown cannot hold the server open. */
export const CERT_API_TIMEOUT_MS = 15_000;

/** Where people sign in, when it is not the default. For testing against a Cert API other than RESO's own. */
export const ENV_CERT_API_ORIGIN = 'RESO_CERT_API_ORIGIN';

const fetchWithDeadline: typeof fetch = (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(CERT_API_TIMEOUT_MS) });

export interface ResoSignInDependencies {
  /** The Cert API to sign in at. When absent it is read from `env` on each call. */
  readonly apiOrigin?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly fetch: typeof fetch;
  readonly now: () => number;
  readonly sessions: ResoSessionStore;
  readonly pages: SignInPages;
  readonly maxAttempts: number;
  readonly pageLifetimeMs: number;
  readonly waitMs: number;
  readonly progressIntervalMs: number;
  /** A new id for one request to open the page. */
  readonly newElicitationId: () => string;
}

export interface ResoSignInResult {
  [key: string]: unknown;
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

const said = (message: string): ResoSignInResult => ({ content: [{ type: 'text', text: message }] });
const failed = (message: string): ResoSignInResult => ({ ...said(message), isError: true });

const NEVER_RELAY_THE_CODE =
  'Do not ask the person to type the code in the chat, and do not pass one in a tool call: the code is typed only into the sign-in page.';

const HOW_TO_START_AGAIN = `To start again with a new code, call ${AUTHORIZE_TOOL_NAME} with ${ARG_RESO} set to true and the ${ARG_EMAIL}.`;

const HOW_TO_CHECK = `To see whether the person is signed in, call ${AUTHORIZE_TOOL_NAME} with ${ARG_RESO} set to true and no ${ARG_EMAIL}.`;

const HOW_TO_SIGN_IN = `To sign a person in, call ${AUTHORIZE_TOOL_NAME} with ${ARG_RESO} set to true and the ${ARG_EMAIL} address they sign in to certification.reso.org with. An email address is not a secret, so the person can say it in the chat.`;

/** Returned when the flag is set with no address, nobody is signed in and no page is open. Nothing is sent. */
export const RESO_NOT_SIGNED_IN_MESSAGE = `Nobody is signed in to RESO on this MCP server. ${HOW_TO_SIGN_IN} ${NEVER_RELAY_THE_CODE}`;

/** True when the flag is set. A client that sends every argument as text sends the word. */
export const wantsResoSignIn = (args: Record<string, unknown>): boolean => args[ARG_RESO] === true || args[ARG_RESO] === 'true';

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

const present = (value: string | undefined): string | undefined => (value === undefined || value.trim() === '' ? undefined : value.trim());

/**
 * The Cert API's origin: `RESO_CERT_API_ORIGIN` when it is set, else RESO's own.
 *
 * The emailed code and the tokens are sent there, so it must be https. Plain http is taken only for this computer's
 * own loopback address, which is what a test stand-in listens on. A value with a path, a query or a fragment is
 * refused and not trimmed, since it is then not clear which address was meant.
 */
export const certApiOriginFrom = (env: Readonly<Record<string, string | undefined>>): string => {
  const given = present(env[ENV_CERT_API_ORIGIN]);
  if (given === undefined) return DEFAULT_CERT_API_ORIGIN;
  const parsed = ((): URL | undefined => {
    try {
      return new URL(given);
    } catch {
      return undefined;
    }
  })();
  const secure = parsed?.protocol === 'https:' || (parsed?.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname));
  if (parsed === undefined || !secure || parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new Error(
      `${ENV_CERT_API_ORIGIN} must be an https origin without a path, such as ${DEFAULT_CERT_API_ORIGIN}. Plain http is taken only for this computer's own loopback address. Nothing was sent.`
    );
  }
  return parsed.origin;
};

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const MASK = '***';

const seconds = (milliseconds: number): number => Math.round(milliseconds / 1000);
const minutes = (milliseconds: number): number => Math.round(milliseconds / 60_000);

const emailFrom = (args: Record<string, unknown>): string | undefined => {
  const value = args[ARG_EMAIL];
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed === '' ? undefined : trimmed;
};

const sameAddress = (one: string, other: string): boolean => one.toLowerCase() === other.toLowerCase();

/** Who is signed in, in a person's words. The Cert API's address and name when it gave them, else the one typed. */
const whoIs = (answer: Extract<SessionAnswer, { kind: 'signed-in' }>, email: string): string => {
  const address = answer.person.email ?? email;
  return answer.person.fullName === undefined ? address : `${answer.person.fullName} (${address})`;
};

const notFinished = (why: string): ResoSignInResult => failed(`${why} No sign-in was kept from this attempt. ${HOW_TO_START_AGAIN}`);

/** Shown by the client with its request to open the page. It names RESO and the address, and holds no secret. */
const openPageMessage = (email: string): string =>
  `If ${email} can sign in to certification.reso.org, RESO has emailed it a code. Open this page, which the RESO MCP server serves on this computer, and type the code there to sign in to RESO.`;

/** One request for a code, and the page its code is typed into. */
interface OpenedSignIn {
  readonly email: string;
  readonly page: SignInPage;
  /** What the sign-in came to, once a code has been accepted or the sign-in has failed for good. */
  readonly result: () => ResoSignInResult | undefined;
  /** How the page stopped answering, once it has. */
  readonly ended: () => PageEnd | undefined;
}

/** A sign-in under way: who for, and the page, once the code has been requested. */
interface Attempt {
  readonly email: string;
  readonly opened: Promise<OpenedSignIn>;
}

const STILL_OPEN = 'still-open';
const UNANSWERED = 'unanswered';

/**
 * Builds the handler. The defaults sign in for real; a test passes an address, a `fetch`, a store and pages of its own.
 *
 * The state below is shared between calls on purpose, and lives in this closure only: the sign-in under way, so a
 * second call for the same address finds the page already open and no second code is emailed; who is signed in, in
 * the words to report it with; and how the last attempt ended when it signed nobody in.
 */
export const createResoSignInHandler = (
  overrides: Partial<ResoSignInDependencies> = {}
): ((args: Record<string, unknown>, context?: ResoSignInContext) => Promise<ResoSignInResult>) => {
  const deps: ResoSignInDependencies = {
    env: process.env,
    fetch: fetchWithDeadline,
    now: Date.now,
    sessions: resoSessions,
    pages: signInPages,
    maxAttempts: MAX_CODE_ATTEMPTS,
    pageLifetimeMs: SIGN_IN_PAGE_LIFETIME_MS,
    waitMs: SIGN_IN_WAIT_MS,
    progressIntervalMs: SIGN_IN_PROGRESS_INTERVAL_MS,
    newElicitationId: randomUUID,
    ...overrides
  };
  const state: {
    attempt?: Attempt;
    held?: { readonly session: ResoSession; readonly who: string };
    lastUnfinished?: string;
  } = {};

  /** Asks for the code and opens the page it is typed into. */
  const begin = async (email: string, apiOrigin: string): Promise<OpenedSignIn> => {
    const transport: CertApiTransport = { apiOrigin, fetch: deps.fetch };
    const requested = await requestCode({ ...transport, email });
    // Every code typed and every token issued in this sign-in, so none of them can come back in the Cert API's words.
    // It is filled as they come into existence and dies with the sign-in.
    const secrets: string[] = requested.session === undefined ? [] : [requested.session];
    const masked = (text: string): string => secrets.reduce((clean, secret) => clean.split(secret).join(MASK), text);
    const outcome: { result?: ResoSignInResult; ended?: PageEnd } = {};
    const finish = (result: ResoSignInResult, onPage: string): CodeVerdict => {
      outcome.result = result;
      return { kind: 'finished', signedIn: result.isError !== true, message: onPage };
    };

    const check = async (code: string): Promise<CodeVerdict> => {
      secrets.push(code);
      const verified = await verifyCode({
        ...transport,
        email,
        code,
        ...(requested.session === undefined ? {} : { session: requested.session })
      }).then(
        tokens => ({ tokens }),
        (error: unknown) => ({ error })
      );
      if ('error' in verified) {
        const refused = isSignInFailure(verified.error) && (verified.error.status === 400 || verified.error.status === 401);
        // Only the transport's own words are passed on.
        const why = isSignInFailure(verified.error) ? masked(verified.error.message) : 'The code could not be checked. Try again.';
        return { kind: refused ? 'wrong' : 'not-checked', message: why };
      }
      const { tokens } = verified;
      secrets.push(tokens.accessToken, tokens.refreshToken);
      try {
        // One sign-in at a time: an earlier one is ended before the new one is looked at.
        await deps.sessions.end();
        state.held = undefined;
        const session = openResoSession({ ...transport, email, tokens, now: deps.now });
        // The new session is kept only when the Cert API says who the person is. A refusal of member services, or no
        // answer, ends the sign-in at the Cert API and keeps nothing.
        const answer = await session.check().catch(async (error: unknown) => {
          await session.end();
          throw error;
        });
        if (answer.kind === 'refused') {
          await session.end();
          const reason = masked(answer.message);
          return finish(
            failed(
              `The code was accepted, but RESO member services are not open to ${email}, so the ${ASK_TOOL_NAME} tool cannot ask with this sign-in. RESO's reason: ${reason} The sign-in was ended and nothing was kept.`
            ),
            `The code was accepted, but RESO member services are not open to ${email}. RESO's reason: ${reason} The sign-in was ended and nothing was kept.`
          );
        }
        deps.sessions.hold(session);
        const who = masked(whoIs(answer, email));
        state.held = { session, who };
        return finish(
          said(
            `Signed in to RESO as ${who}. The ${ASK_TOOL_NAME} tool now asks with this sign-in. It is held in this MCP server's memory only, and it is ended when the server stops. RESO's Assistant still decides on each question whether the account may ask.`
          ),
          `You are signed in to RESO as ${who}. The sign-in is kept in the RESO MCP server's memory only, and it ends when that server stops.`
        );
      } catch (error) {
        const why = isSignInFailure(error) ? ` ${masked(messageOf(error))}` : '';
        return finish(
          notFinished(`The sign-in to RESO did not finish.${why}`),
          `The sign-in to RESO did not finish.${why} Nobody was signed in. To start again, ask your AI client to sign you in to RESO again.`
        );
      }
    };

    const page = await deps.pages.open({ email, expiresAt: deps.now() + deps.pageLifetimeMs, maxAttempts: deps.maxAttempts, check });
    void page.ended.then(how => {
      outcome.ended = how;
    });
    return { email, page, result: () => outcome.result, ended: () => outcome.ended };
  };

  /** What a sign-in whose page has stopped answering came to. */
  const resultOf = (opened: OpenedSignIn, how: PageEnd): ResoSignInResult =>
    opened.result() ??
    (how === 'out-of-attempts'
      ? notFinished(`${deps.maxAttempts} codes did not work, so the sign-in page was closed.`)
      : how === 'expired'
        ? notFinished(`The sign-in page expired after ${minutes(deps.pageLifetimeMs)} minutes without a code that worked.`)
        : notFinished('The sign-in page was closed before a code that worked was typed.'));

  /** Starts a sign-in and remembers it until its page stops answering. */
  const start = (email: string, apiOrigin: string): Attempt => {
    const attempt: Attempt = { email, opened: begin(email, apiOrigin) };
    const forget = (): void => {
      if (state.attempt === attempt) state.attempt = undefined;
    };
    state.attempt = attempt;
    state.lastUnfinished = undefined;
    void attempt.opened.then(async opened => {
      const result = resultOf(opened, await opened.page.ended);
      if (result.isError === true && state.attempt === attempt) state.lastUnfinished = result.content[0]?.text;
      forget();
    }, forget);
    return attempt;
  };

  /** For a client that cannot be asked to open the page. The first sentence is the one for the person. */
  const linkInResult = (opened: OpenedSignIn): ResoSignInResult =>
    said(
      [
        `Open this link in a browser on this computer and type the code from your email there: ${opened.page.url}`,
        `If ${opened.email} can sign in to certification.reso.org, RESO has emailed it the code. Show the person the link as it is. The page is served by this MCP server on the person's own computer and stops working after ${minutes(deps.pageLifetimeMs)} minutes or ${deps.maxAttempts} wrong codes.`,
        NEVER_RELAY_THE_CODE,
        `The sign-in finishes in the background once the code is typed on the page. ${HOW_TO_CHECK}`
      ].join(' ')
    );

  /**
   * Waits for the page, for no longer than one call should be held, telling a client that asked how long it has been.
   *
   * The interval is not a delay and orders nothing: it exists so a client that extends its own time limit on progress
   * keeps waiting while the person finds the email. The limit is how long this call is held, not how long the page
   * lasts: the page goes on without the call.
   */
  const waitForPage = async (ended: Promise<PageEnd>, context: ResoSignInContext): Promise<PageEnd | typeof STILL_OPEN> => {
    const started = deps.now();
    const tell = (message: string): void => {
      context.progress?.(seconds(deps.now() - started), message).catch(() => undefined);
    };
    tell('The sign-in page is open. Waiting for the code to be typed there.');
    const beat = setInterval(
      () => tell(`Still waiting for the code to be typed on the sign-in page (${seconds(deps.now() - started)} seconds so far).`),
      deps.progressIntervalMs
    );
    const limit = AbortSignal.any([AbortSignal.timeout(deps.waitMs), ...(context.signal === undefined ? [] : [context.signal])]);
    const heldLongEnough = new Promise<typeof STILL_OPEN>(resolve => {
      if (limit.aborted) resolve(STILL_OPEN);
      else limit.addEventListener('abort', () => resolve(STILL_OPEN), { once: true });
    });
    return Promise.race([ended, heldLongEnough]).finally(() => clearInterval(beat));
  };

  /** Gets the person to the page: through the client when it can open it, else with the link in the result. */
  const reach = async (opened: OpenedSignIn, context: ResoSignInContext): Promise<ResoSignInResult> => {
    const link = context.link;
    if (link === undefined) return linkInResult(opened);
    const elicitationId = deps.newElicitationId();
    // A request that fails is not quoted: what a client sends back with a failed request is not this module's to repeat.
    const answer = await link
      .open({ elicitationId, url: opened.page.url, message: openPageMessage(opened.email) })
      .catch((): typeof UNANSWERED => UNANSWERED);
    if (answer === 'accept') {
      void opened.page.ended.then(() => link.completed(elicitationId)).catch(() => undefined);
    }
    const already = opened.ended();
    if (already !== undefined) return resultOf(opened, already);
    if (answer === 'decline') {
      await opened.page.close();
      return opened.result() ?? notFinished('The person declined to open the sign-in page, so the page was closed.');
    }
    if (answer === 'cancel') {
      return said(
        `The request to open the sign-in page was dismissed without a choice. The page is still open for ${opened.email}, and no new code is needed: call ${AUTHORIZE_TOOL_NAME} with ${ARG_RESO} set to true and the same ${ARG_EMAIL} to ask again. ${NEVER_RELAY_THE_CODE}`
      );
    }
    // The client said it could open a page and then did not answer, so the person is given the link instead.
    if (answer === UNANSWERED) return linkInResult(opened);
    const how = await waitForPage(opened.page.ended, context);
    if (how !== STILL_OPEN) return resultOf(opened, how);
    return said(
      `The sign-in page was opened for ${opened.email}, and no code that worked has been typed there yet. The sign-in finishes in the background once one is. ${HOW_TO_CHECK} ${NEVER_RELAY_THE_CODE}`
    );
  };

  /** The flag with no address: who is signed in, or that nobody is. Nothing is sent, and no token is in the answer. */
  const status = (): ResoSignInResult => {
    const session = deps.sessions.current();
    if (session !== undefined) {
      const who = state.held?.session === session ? state.held.who : session.email;
      return said(
        `Signed in to RESO as ${who}. The ${ASK_TOOL_NAME} tool asks with this sign-in. It is held in this MCP server's memory only, and it is ended when the server stops.`
      );
    }
    if (state.attempt !== undefined) {
      return said(
        `Nobody is signed in to RESO yet. A sign-in page is open for ${state.attempt.email}, waiting for the code to be typed there. For its link again, call ${AUTHORIZE_TOOL_NAME} with ${ARG_RESO} set to true and that ${ARG_EMAIL}: no new code is emailed. ${NEVER_RELAY_THE_CODE}`
      );
    }
    if (state.lastUnfinished !== undefined)
      return said(`Nobody is signed in to RESO on this MCP server. The last attempt: ${state.lastUnfinished}`);
    return said(RESO_NOT_SIGNED_IN_MESSAGE);
  };

  /** Where to sign in, or why the configured address cannot be used. Read on each call, so a test may set it late. */
  const whereToSignIn = (): { readonly apiOrigin: string } | { readonly problem: string } => {
    if (deps.apiOrigin !== undefined) return { apiOrigin: deps.apiOrigin };
    try {
      return { apiOrigin: certApiOriginFrom(deps.env) };
    } catch (error) {
      return { problem: messageOf(error) };
    }
  };

  return async (args, context = {}) => {
    const email = emailFrom(args);
    if (email === undefined) return status();
    try {
      const pending = state.attempt;
      // A page already open for this address is used again, so a second call emails no second code.
      if (pending !== undefined && sameAddress(pending.email, email)) return await reach(await pending.opened, context);
      const where = whereToSignIn();
      if ('problem' in where) return failed(where.problem);
      // A sign-in for another address replaces the one under way: its page stops answering first.
      if (pending !== undefined) await pending.opened.then(opened => opened.page.close()).catch(() => undefined);
      return await reach(await start(email, where.apiOrigin).opened, context);
    } catch (error) {
      // Only the transport's own words are passed on.
      return notFinished(
        isSignInFailure(error) ? `The sign-in to RESO did not start: ${messageOf(error)}` : 'The sign-in to RESO did not start.'
      );
    }
  };
};

export const handleResoSignIn = createResoSignInHandler();
