/**
 * The HTTP client the OData walks use: one GET at a time, a bearer token, a page size preference, waits the server
 * asks for (429 and Retry-After), a bounded retry for a failure that may pass, and a timing record of every request.
 */

import { setTimeout as wait } from 'node:timers/promises';

export interface HttpOptions {
  readonly fetch?: typeof fetch;
  /** The bearer token, read before each request so a refreshed token is used. */
  readonly token?: () => Promise<string | undefined>;
  readonly headers?: Readonly<Record<string, string>>;
  /** A pause between requests, to keep load on a server even. Default 0. */
  readonly delayMs?: number;
  /** How long to wait after a 429 without a Retry-After. Default 15 minutes, as before. */
  readonly rateLimitWaitMs?: number;
  /** Retries for a network error or a 502, 503 or 504. Default 2. */
  readonly maxRetries?: number;
  /** How many 429 answers in a row to wait out before giving up. Default 10. */
  readonly maxRateLimitWaits?: number;
  readonly timeoutMs?: number;
  /** For tests: how to wait. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

/** One request, as it went. */
export interface RequestRecord {
  readonly url: string;
  readonly status: number;
  readonly ms: number;
  readonly bytes: number;
  readonly attempt: number;
}

export interface JsonResponse {
  readonly url: string;
  readonly status: number;
  readonly body: unknown;
  readonly bytes: number;
  readonly ms: number;
}

export interface HttpClient {
  readonly getJson: (url: string, headers?: Readonly<Record<string, string>>) => Promise<JsonResponse>;
}

export interface TextResponse {
  readonly url: string;
  readonly status: number;
  readonly text: string;
  readonly bytes: number;
  readonly ms: number;
}

/** The client `createHttpClient` makes: JSON for the walks, and text for a document such as `$metadata`. */
export interface HttpTextClient extends HttpClient {
  readonly getText: (url: string, headers?: Readonly<Record<string, string>>) => Promise<TextResponse>;
}

/** A response that was not a success, with what the server said. */
export const HTTP_ERROR = 'HttpError';

const httpError = (url: string, status: number, detail: string): Error =>
  Object.assign(new Error(`GET ${url} answered ${status}: ${detail}`), { name: HTTP_ERROR, status, url });

const RETRYABLE = new Set([502, 503, 504]);

const retryAfterMs = (header: string | null, now: number): number | undefined => {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
};

export const createHttpClient = (options: HttpOptions = {}, record?: (request: RequestRecord) => void): HttpTextClient => {
  const fetchImpl = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => wait(ms));
  const now = options.now ?? Date.now;
  const maxRetries = options.maxRetries ?? 2;
  const rateLimitWaitMs = options.rateLimitWaitMs ?? 15 * 60 * 1000;
  const maxRateLimitWaits = options.maxRateLimitWaits ?? 10;
  const pacing = { last: Number.NEGATIVE_INFINITY };

  const attempt = async (
    url: string,
    headers: Readonly<Record<string, string>>,
    number: number,
    rateLimited = 0
  ): Promise<TextResponse> => {
    const since = now() - pacing.last;
    if (options.delayMs && since < options.delayMs) await sleep(options.delayMs - since);
    const token = await options.token?.();
    const started = now();
    pacing.last = started;
    const response = await fetchImpl(url, {
      headers: { Accept: 'application/json', ...options.headers, ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      signal: options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined
    }).catch((error: unknown) => error);
    if (!(response instanceof Response)) {
      record?.({ url, status: 0, ms: now() - started, bytes: 0, attempt: number });
      if (number <= maxRetries) return attempt(url, headers, number + 1);
      throw response instanceof Error ? response : new Error(String(response));
    }
    const text = await response.text();
    const ms = now() - started;
    const bytes = Buffer.byteLength(text, 'utf8');
    record?.({ url, status: response.status, ms, bytes, attempt: number });
    if (response.status === 429 && rateLimited < maxRateLimitWaits) {
      await sleep(retryAfterMs(response.headers.get('retry-after'), now()) ?? rateLimitWaitMs);
      return attempt(url, headers, number + 1, rateLimited + 1);
    }
    if (RETRYABLE.has(response.status) && number <= maxRetries) return attempt(url, headers, number + 1);
    if (!response.ok) throw httpError(url, response.status, text.slice(0, 500));
    return { url, status: response.status, text, bytes, ms };
  };

  const getText = (url: string, headers: Readonly<Record<string, string>> = {}): Promise<TextResponse> => attempt(url, headers, 1);
  const getJson = async (url: string, headers: Readonly<Record<string, string>> = {}): Promise<JsonResponse> => {
    const response = await getText(url, headers);
    try {
      return { url: response.url, status: response.status, body: JSON.parse(response.text), bytes: response.bytes, ms: response.ms };
    } catch {
      throw httpError(url, response.status, `the body is not JSON: ${response.text.slice(0, 200)}`);
    }
  };
  return { getJson, getText };
};
