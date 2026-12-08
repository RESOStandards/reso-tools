/**
 * `reso-cert ask`: ask RESO's Assistant a question from the command line.
 *
 * A passthrough. The question goes to the Assistant with the same credential the downloaded credentials file
 * carries, and the Assistant decides what this person may see from the identity behind it. The command adds nothing
 * of its own to the answer: it prints the Assistant's progress while it works, then the answer, the sections a
 * reviewer could not confirm, and the sources.
 *
 * The Assistant is in a closed beta, and its address comes with access: `--origin`, or `RESO_ASSISTANT_ORIGIN` in
 * the environment or the `.env`. Nothing is sent without one.
 */

import { type AskAnswer, type AskTurn, askAssistant, isSignInRefusal } from '../assistant/ask.js';
import { ensureHttps } from '../sdk/common.js';
import {
  CERT_API_TOKEN_VARIABLE,
  registerCertApiSecrets,
  resolveCertApiAuthorization,
  resolveCertApiOrigin
} from './cert-api-credential.js';
import { type TerminalOptions, renderMarkdownForTerminal } from './terminal-markdown.js';

export const ASSISTANT_ORIGIN_VARIABLE = 'RESO_ASSISTANT_ORIGIN';

/** Where RESO's Assistant answers: its stable name, the one the website and the desktop use too. `--origin` or
 *  RESO_ASSISTANT_ORIGIN points the command line elsewhere, such as a local Assistant. */
export const DEFAULT_ASSISTANT_ORIGIN = 'https://assistant.reso.org/api';

export interface AskCommandOptions {
  readonly question: string;
  /** `--origin`: where the Assistant answers. Without it, `RESO_ASSISTANT_ORIGIN`. */
  readonly origin?: string;
  /** `--url`: the Cert API origin, which mints the token. Without it, the origin of `TOKEN_URI`. */
  readonly url?: string;
  readonly history?: ReadonlyArray<AskTurn>;
  /** `--trail` or `--no-trail`: ask for the trail, or for none, on this question (honored only where the account may). */
  readonly trail?: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly fetch?: typeof fetch;
  readonly onStatus?: (text: string) => void;
}

const present = (value: string | undefined): string | undefined => (value === undefined || value.trim() === '' ? undefined : value.trim());

/** The Assistant's address: an origin, with any path prefix it is served under, never a query or a fragment. */
export const resolveAssistantOrigin = (input: { readonly origin?: string; readonly env: NodeJS.ProcessEnv }): string => {
  const given = present(input.origin);
  const raw = given ?? present(input.env[ASSISTANT_ORIGIN_VARIABLE]) ?? DEFAULT_ASSISTANT_ORIGIN;
  const parsed = new URL(ensureHttps(raw, given === undefined ? ASSISTANT_ORIGIN_VARIABLE : '--origin'));
  if (parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`The Assistant's address is an origin with an optional path, such as ${parsed.origin}. Nothing was sent.`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
};

/**
 * The credential, as the other commands that call RESO's services find it: `CERT_API_TOKEN`, else a token minted
 * from the credentials file, else the older API key. The Cert API's address is needed only to mint a token.
 */
const authorizationFor = async (options: AskCommandOptions, env: NodeJS.ProcessEnv): Promise<string> => {
  const needsCertApi = present(env[CERT_API_TOKEN_VARIABLE]) === undefined;
  const origin = needsCertApi ? resolveCertApiOrigin({ ...(options.url === undefined ? {} : { url: options.url }), env }) : '';
  return resolveCertApiAuthorization({ env, origin });
};

/** Asks the Assistant. The address is checked before any credential is read or minted. */
export const runAsk = async (options: AskCommandOptions): Promise<AskAnswer> => {
  const env = options.env ?? process.env;
  registerCertApiSecrets(env);
  const origin = resolveAssistantOrigin({ ...(options.origin === undefined ? {} : { origin: options.origin }), env });
  const authorization = await authorizationFor(options, env);
  return askAssistant({
    origin,
    authorization,
    question: options.question,
    ...(options.history === undefined ? {} : { history: options.history }),
    ...(options.trail === undefined ? {} : { trail: options.trail }),
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.onStatus === undefined ? {} : { onStatus: options.onStatus })
  });
};

/** True when two names read the same: compared trimmed, with case ignored. */
const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase();

/** How an answer is printed: as the Markdown the Assistant wrote, or drawn for a terminal. */
export interface AnswerFormat {
  readonly terminal?: TerminalOptions;
}

/**
 * The answer for a person: the answer, then what a reviewer could not confirm, then the sources. A source whose
 * reference is its title is named once. As written by default; with `terminal`, drawn for it: tables as aligned columns, lists bulleted, emphasis as styles, links with
 * their addresses (terminal-markdown.ts).
 */
export const renderAnswer = (answer: AskAnswer, format: AnswerFormat = {}): string => {
  const unconfirmed = answer.sectionReviews.flatMap(review =>
    review.status === 'not-confirmed'
      ? [`- ${review.heading}: ${review.statements.length > 0 ? review.statements.join(' / ') : 'not confirmed'}`]
      : [`- ${review.heading}: not reviewed${review.reason === undefined ? '' : ` (${review.reason})`}`]
  );
  const sources = answer.citations.map(
    citation => `- ${citation.title}${citation.ref === undefined || sameName(citation.ref, citation.title) ? '' : ` (${citation.ref})`}`
  );
  if (format.terminal === undefined) {
    return [
      answer.answer.trim(),
      ...(unconfirmed.length > 0 ? ['', 'A reviewer could not confirm:', ...unconfirmed] : []),
      ...(sources.length > 0 ? ['', 'Sources:', ...sources] : [])
    ].join('\n');
  }
  const markdown = [
    answer.answer.trim(),
    ...(unconfirmed.length > 0 ? ['', '**A reviewer could not confirm:**', ...unconfirmed] : []),
    ...(sources.length > 0 ? ['', '**Sources:**', ...sources] : [])
  ].join('\n');
  return renderMarkdownForTerminal(markdown, format.terminal);
};

/** Passes each progress line on once: the Assistant repeats a line while one stage runs long, and a person needs it once. */
export const withoutRepeats = (onStatus: (text: string) => void): ((text: string) => void) => {
  const last: { text?: string } = {};
  return text => {
    if (text === last.text) return;
    last.text = text;
    onStatus(text);
  };
};

/**
 * 0 answered; 1 the Assistant refused this credential or account; 2 anything else. A question stopped before it
 * reached the Assistant is 2: nothing was decided about the credential, so a script that signs in again on 1 must not.
 */
export const askExitCode = (error?: unknown): number => {
  if (error === undefined) return 0;
  return isSignInRefusal(error) ? 1 : 2;
};
