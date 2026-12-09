/**
 * The page a person types the emailed sign-in code into, served by this MCP server on the person's own computer.
 *
 * An emailed code grants access, so it is a secret, and the MCP specification keeps secrets out of the MCP client:
 * form mode elicitation must not ask for one, and an interaction that needs one happens at a URL instead. This is that
 * URL. The code goes from the person's browser to this process and on to the Cert API. It is never in a tool argument,
 * a tool result, a log, a redirect or an address.
 *
 * The listener is plain `node:http`, bound to the loopback address only, on a port the operating system picks. It runs
 * only while a page is open and is closed with the last one. A page's address carries a one-time id of 256 random
 * bits. The id only finds the page: it signs nobody in, because the code is still required.
 *
 * What a request must look like to be answered:
 *
 *   Host     `127.0.0.1:<port>` or `localhost:<port>`, so a name an attacker points at this computer (DNS rebinding)
 *            is refused
 *   Origin   on a POST, absent or this page's own origin, so a form on another site cannot submit here
 *   path     the id of a page that is open and has not expired, else 404
 *
 * Every response says not to store it, forbids scripts, frames and outside resources with a Content-Security-Policy,
 * and loads nothing from anywhere.
 */
import { randomBytes } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

/** The only address the listener binds: reachable from this computer and from nowhere else. */
export const SIGN_IN_PAGE_ADDRESS = '127.0.0.1';

/** The other name a browser may use for the same address. */
const LOOPBACK_NAME = 'localhost';

/** Asks the operating system for any free port. */
const ANY_PORT = 0;

/** What a page's path starts with. The id follows. */
export const SIGN_IN_PAGE_PATH = '/sign-in/';

/** Random bytes in a page's id: 256 bits, base64url in the path. */
export const SIGN_IN_ID_BYTES = 32;

/** The form's one field. */
export const SIGN_IN_CODE_FIELD = 'code';

const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded';

/** A form with one short field is far smaller than this. Anything larger is not this page's form. */
const MAX_FORM_BYTES = 4096;

/** Longer than any code, so a paste of something else is not sent on to the Cert API. */
const MAX_CODE_LENGTH = 64;

const ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/** What checking a typed code came to. `message` is shown on the page and must hold no secret. */
export type CodeVerdict =
  /** The sign-in is over, one way or the other. The page shows the message and stops answering. */
  | { readonly kind: 'finished'; readonly signedIn: boolean; readonly message: string }
  /** The code was refused. It counts against the page's attempts. */
  | { readonly kind: 'wrong'; readonly message: string }
  /** The code could not be checked, for a reason that is not the code. It does not count. */
  | { readonly kind: 'not-checked'; readonly message: string };

/** How a page stopped answering. */
export type PageEnd = 'finished' | 'out-of-attempts' | 'expired' | 'closed';

export interface SignInPageInput {
  /** The address the code was sent to, shown on the page. It is not in the page's address. */
  readonly email: string;
  /** When the page stops answering, on the clock given to `createSignInPages`. */
  readonly expiresAt: number;
  /** Refused codes the page allows before it stops answering. */
  readonly maxAttempts: number;
  /** Checks a typed code. Called with one code at a time. */
  readonly check: (code: string) => Promise<CodeVerdict>;
}

export interface SignInPage {
  /** The page's address on this computer. It holds the one-time id and nothing about the person. */
  readonly url: string;
  /** Settles when the page stops answering, with how. */
  readonly ended: Promise<PageEnd>;
  /** Stops the page answering, after any code being checked has been dealt with. */
  readonly close: () => Promise<void>;
}

export interface SignInPages {
  /** Opens a page, starting the listener when it is not running. */
  readonly open: (input: SignInPageInput) => Promise<SignInPage>;
  /** Closes every open page, and with them the listener. */
  readonly close: () => Promise<void>;
  /** The port the listener is on, or undefined when no page is open. */
  readonly port: () => number | undefined;
}

export interface SignInPagesOptions {
  /** The clock, in milliseconds. Default `Date.now`. */
  readonly now?: () => number;
}

// ── What the page says ──

const HTML_ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, character => HTML_ESCAPES[character] ?? character);

const PAGE_TITLE = 'Sign In to RESO';

const PAGE_STYLE = [
  'body{font-family:system-ui,sans-serif;margin:0;background:#f5f6f8;color:#1c2430}',
  'main{max-width:30rem;margin:4rem auto;padding:2rem;background:#fff;border:1px solid #d5d9e0;border-radius:8px}',
  'h1{font-size:1.4rem;margin-top:0}',
  'label{display:block;font-weight:600;margin:1.5rem 0 .5rem}',
  'input{font-size:1.4rem;letter-spacing:.2em;padding:.5rem;width:100%;box-sizing:border-box}',
  'button{font-size:1rem;margin-top:1rem;padding:.6rem 1.4rem;cursor:pointer}',
  '.notice{border-left:4px solid #b3261e;padding:.5rem .8rem;background:#fdf1f0}',
  '.small{color:#5a6472;font-size:.85rem;margin-top:2rem}'
].join('');

/** One whole document. `body` is already HTML; everything a caller passes into it is escaped first. */
const pageDocument = (body: string): string =>
  [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${PAGE_TITLE}</title>`,
    `<style>${PAGE_STYLE}</style>`,
    '</head>',
    `<body><main><h1>${PAGE_TITLE}</h1>${body}</main></body>`,
    '</html>'
  ].join('\n');

const SERVED_HERE = 'This page is served by the RESO MCP server running on this computer. It is not on the internet.';

/** The form. The field is never filled in for the person: a typed code is not sent back to the browser. */
const formDocument = (input: { readonly path: string; readonly email: string; readonly notice?: string }): string =>
  pageDocument(
    [
      ...(input.notice === undefined ? [] : [`<p class="notice">${escapeHtml(input.notice)}</p>`]),
      `<p>If ${escapeHtml(input.email)} can sign in to certification.reso.org, RESO has emailed it a code. Type the code here to sign the RESO MCP server in to RESO.</p>`,
      `<form method="post" action="${escapeHtml(input.path)}" autocomplete="off">`,
      `<label for="${SIGN_IN_CODE_FIELD}">Code</label>`,
      `<input id="${SIGN_IN_CODE_FIELD}" name="${SIGN_IN_CODE_FIELD}" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="${MAX_CODE_LENGTH}" required autofocus>`,
      '<button type="submit">Sign In</button>',
      '</form>',
      `<p class="small">${SERVED_HERE} The code goes from here to RESO and is not shown to the AI.</p>`
    ].join('\n')
  );

const messageDocument = (message: string): string =>
  pageDocument([`<p>${escapeHtml(message)}</p>`, '<p>You can close this page and go back to your AI client.</p>'].join('\n'));

const NOT_FOUND_MESSAGE = 'There is no sign-in page at this address. It may have been used already, or it may have expired.';
const REFUSED_MESSAGE = 'This request was refused.';
const BUSY_MESSAGE = 'A code is being checked for this page. Wait for it to finish, then go back and try again.';
const EMPTY_CODE_NOTICE = 'Type the code from the email.';
const TOO_LONG_NOTICE = 'That is too long to be a code. Type the code from the email.';
const NOT_CHECKED_FALLBACK = 'The code could not be checked. Try again.';

const outOfAttemptsMessage = (attempts: number): string =>
  `${attempts} codes did not work, so this page is closed and nobody was signed in. To start again with a new code, ask your AI client to sign you in to RESO again.`;

const triesLeft = (left: number): string => (left === 1 ? 'One try is left.' : `${left} tries are left.`);

// ── The response ──

/**
 * Sent with every response. Nothing may be stored, scripts and outside resources are forbidden (the style is the one
 * inline block above), the form may post only to this origin, and the page may not be framed.
 */
export const SIGN_IN_PAGE_HEADERS: Readonly<Record<string, string>> = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  // Not `no-referrer`: with that policy a browser sends `Origin: null` on this page's own form, and the check below
  // could not tell it from a form on another site. The page links nowhere, so there is no other site to tell.
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  Connection: 'close'
};

const STATUS = {
  ok: 200,
  refused: 403,
  notFound: 404,
  wrongMethod: 405,
  busy: 409,
  tooLarge: 413,
  wrongType: 415
} as const;

const respond = (response: ServerResponse, status: number, body: string, extra: Readonly<Record<string, string>> = {}): void => {
  response.writeHead(status, { ...SIGN_IN_PAGE_HEADERS, ...extra }).end(body);
};

/** The form's fields, or undefined when the body is larger than this page's form could be. */
const readForm = async (request: IncomingMessage): Promise<URLSearchParams | undefined> => {
  if (Number(request.headers['content-length'] ?? 0) > MAX_FORM_BYTES) return undefined;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
    if (chunks.reduce((bytes, held) => bytes + held.length, 0) > MAX_FORM_BYTES) return undefined;
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
};

/** The id in a request's path, or undefined when the path is not a page's. A query string is never read. */
const idFrom = (target: string | undefined): string | undefined => {
  const path = (target ?? '').split('?')[0] ?? '';
  if (!path.startsWith(SIGN_IN_PAGE_PATH)) return undefined;
  const id = path.slice(SIGN_IN_PAGE_PATH.length);
  return ID_PATTERN.test(id) ? id : undefined;
};

interface OpenPage {
  readonly input: SignInPageInput;
  readonly path: string;
  readonly end: (how: PageEnd) => void;
  readonly expiry: NodeJS.Timeout;
  attempts: number;
  /** Settles when the code now being checked has been dealt with. Absent when none is. */
  checking?: Promise<void>;
}

/**
 * The pages and their listener.
 *
 * The state below is shared on purpose and lives in this closure only: the open pages, and the listener they are
 * served from. The listener is started by the first page and closed when the last one stops answering, so the port is
 * open only while a sign-in is pending.
 */
export const createSignInPages = (options: SignInPagesOptions = {}): SignInPages => {
  const now = options.now ?? Date.now;
  const pages = new Map<string, OpenPage>();
  const listener: { started?: Promise<{ readonly server: Server; readonly port: number }>; port?: number } = {};

  const stopListening = (): void => {
    const started = listener.started;
    listener.started = undefined;
    listener.port = undefined;
    // A response still being written is let finish, and every response closes its connection. A connection a browser
    // opened and sent nothing on is dropped, so it cannot hold the listener, and the process, open.
    void started?.then(({ server }) => {
      server.close();
      server.closeIdleConnections();
    });
  };

  /** The port of the running listener, started first when there is none. */
  const listening = async (): Promise<number> => {
    const started =
      listener.started ??
      listen().catch((error: unknown) => {
        listener.started = undefined;
        throw error;
      });
    listener.started = started;
    const { port } = await started;
    // Closed while this was waiting, by the last page stopping: start again.
    return listener.started === started ? port : listening();
  };

  const retire = (id: string, how: PageEnd): void => {
    const page = pages.get(id);
    if (page === undefined) return;
    pages.delete(id);
    clearTimeout(page.expiry);
    page.end(how);
    if (pages.size === 0) stopListening();
  };

  /** Stops a page answering once the code it may be checking has been dealt with. */
  const retireWhenIdle = async (id: string, how: PageEnd): Promise<void> => {
    await pages.get(id)?.checking;
    retire(id, how);
  };

  const submit = async (id: string, page: OpenPage, request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (!(request.headers['content-type'] ?? '').toLowerCase().startsWith(FORM_CONTENT_TYPE)) {
      return respond(response, STATUS.wrongType, messageDocument(REFUSED_MESSAGE));
    }
    const form = await readForm(request);
    if (form === undefined) return respond(response, STATUS.tooLarge, messageDocument(REFUSED_MESSAGE));
    const code = (form.get(SIGN_IN_CODE_FIELD) ?? '').trim();
    const again = (notice: string): void =>
      respond(response, STATUS.ok, formDocument({ path: page.path, email: page.input.email, notice }));
    if (code === '') return again(EMPTY_CODE_NOTICE);
    if (code.length > MAX_CODE_LENGTH) return again(TOO_LONG_NOTICE);
    // One code at a time, so the number of attempts cannot be passed by sending several at once.
    if (page.checking !== undefined) return respond(response, STATUS.busy, messageDocument(BUSY_MESSAGE));

    const checked = page.input.check(code).catch((): CodeVerdict => ({ kind: 'not-checked', message: NOT_CHECKED_FALLBACK }));
    page.checking = checked.then(() => undefined);
    const verdict = await checked;
    page.checking = undefined;

    if (verdict.kind === 'finished') {
      retire(id, 'finished');
      return respond(response, STATUS.ok, messageDocument(verdict.message));
    }
    if (verdict.kind === 'not-checked') return again(verdict.message);
    page.attempts += 1;
    if (page.attempts >= page.input.maxAttempts) {
      retire(id, 'out-of-attempts');
      return respond(response, STATUS.ok, messageDocument(outOfAttemptsMessage(page.attempts)));
    }
    return again(`${verdict.message} ${triesLeft(page.input.maxAttempts - page.attempts)}`);
  };

  const answer = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const port = listener.port;
    const host = request.headers.host ?? '';
    // Only the two names this listener has. Any other name reached this computer by a route it should not have.
    if (port === undefined || (host !== `${SIGN_IN_PAGE_ADDRESS}:${port}` && host !== `${LOOPBACK_NAME}:${port}`)) {
      return respond(response, STATUS.refused, messageDocument(REFUSED_MESSAGE));
    }
    const posting = request.method === 'POST';
    const origin = request.headers.origin;
    if (posting && origin !== undefined && origin !== `http://${host}`) {
      return respond(response, STATUS.refused, messageDocument(REFUSED_MESSAGE));
    }
    const id = idFrom(request.url);
    const page = id === undefined ? undefined : pages.get(id);
    if (id === undefined || page === undefined) return respond(response, STATUS.notFound, messageDocument(NOT_FOUND_MESSAGE));
    if (now() >= page.input.expiresAt && page.checking === undefined) {
      retire(id, 'expired');
      return respond(response, STATUS.notFound, messageDocument(NOT_FOUND_MESSAGE));
    }
    if (posting) return submit(id, page, request, response);
    if (request.method === 'GET') return respond(response, STATUS.ok, formDocument({ path: page.path, email: page.input.email }));
    return respond(response, STATUS.wrongMethod, messageDocument(REFUSED_MESSAGE), { Allow: 'GET, POST' });
  };

  const listen = (): Promise<{ readonly server: Server; readonly port: number }> =>
    new Promise((resolve, reject) => {
      const server = createServer((request, response) => {
        // Nothing about a failed request is written anywhere: the request may have carried the code.
        answer(request, response).catch(() => {
          if (!response.headersSent) respond(response, STATUS.refused, messageDocument(REFUSED_MESSAGE));
          else response.end();
        });
      });
      server.once('error', reject);
      server.listen(ANY_PORT, SIGN_IN_PAGE_ADDRESS, () => {
        const port = (server.address() as AddressInfo).port;
        listener.port = port;
        resolve({ server, port });
      });
    });

  const open = async (input: SignInPageInput): Promise<SignInPage> => {
    const port = await listening();
    const id = randomBytes(SIGN_IN_ID_BYTES).toString('base64url');
    const path = `${SIGN_IN_PAGE_PATH}${id}`;
    const ending: { resolve: (how: PageEnd) => void } = { resolve: () => undefined };
    const ended = new Promise<PageEnd>(resolve => {
      ending.resolve = resolve;
    });
    // The page's lifetime, not a wait for anything: it is what lets the listener close when nobody ever opens the page.
    const expiry = setTimeout(
      () => {
        void retireWhenIdle(id, 'expired');
      },
      Math.max(0, input.expiresAt - now())
    );
    expiry.unref();
    pages.set(id, { input, path, end: how => ending.resolve(how), expiry, attempts: 0 });
    return {
      url: `http://${SIGN_IN_PAGE_ADDRESS}:${port}${path}`,
      ended,
      close: () => retireWhenIdle(id, 'closed')
    };
  };

  return {
    open,
    close: async () => {
      await Promise.all([...pages.keys()].map(id => retireWhenIdle(id, 'closed')));
    },
    port: () => listener.port
  };
};

/** The running server's pages. */
export const signInPages: SignInPages = createSignInPages();
