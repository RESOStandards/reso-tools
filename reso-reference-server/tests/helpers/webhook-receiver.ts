/**
 * A consumer's endpoint for tests: a real HTTP server on this machine that does what RCP-49 asks of a consumer. It
 * answers the endpoint verification challenge, verifies the signature of every delivery over the raw bytes it
 * received, rejects what does not verify with 401 and accepts the rest with 200.
 */

import { type IncomingMessage, type Server, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HEADER_CHALLENGE, HEADER_CHALLENGE_RESPONSE, challengeResponse, verify } from '../../src/subscriptions/signing.js';

export interface ReceivedRequest {
  readonly path: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** The body exactly as it arrived. */
  readonly raw: string;
  readonly challenge: boolean;
  /** What the signature check found. */
  readonly verified: boolean;
  /** The status the receiver answered with. */
  readonly status: number;
}

export interface WebhookReceiver {
  /** `http://127.0.0.1:<port>`: what the server has to be told to allow, as a test-only origin. */
  readonly origin: string;
  readonly url: string;
  /** The secrets the endpoint holds. A test adds the secret a subscription returned. */
  readonly secrets: string[];
  readonly requests: ReadonlyArray<ReceivedRequest>;
  /** The status a verified delivery is answered with, and headers to send with it. Defaults to 200. */
  readonly respondWith: (status: number, headers?: Readonly<Record<string, string>>) => void;
  readonly close: () => Promise<void>;
}

const readBody = async (req: IncomingMessage): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
};

export const startReceiver = async (): Promise<WebhookReceiver> => {
  const secrets: string[] = [];
  const requests: ReceivedRequest[] = [];
  // The scripted answer is the receiver's own state, changed only through respondWith.
  let answer: { readonly status: number; readonly headers: Readonly<Record<string, string>> } = { status: 200, headers: {} };

  const server: Server = createServer(async (req, res) => {
    const raw = await readBody(req);
    const headers = Object.fromEntries(
      Object.entries(req.headers).map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value])
    );
    const verified = verify({ secrets, headers, body: raw, nowSeconds: Math.floor(Date.now() / 1000) }).ok;
    const challenge = headers[HEADER_CHALLENGE];
    const record = (status: number): void => {
      requests.push({ path: req.url ?? '', headers, raw: raw.toString('utf-8'), challenge: challenge !== undefined, verified, status });
    };

    // A request with a challenge is not a delivery: answer it and process nothing.
    if (challenge !== undefined) {
      record(204);
      res.writeHead(204, secrets.length > 0 ? { [HEADER_CHALLENGE_RESPONSE]: challengeResponse(secrets[0], challenge) } : {}).end();
      return;
    }
    if (!verified) {
      record(401);
      res.writeHead(401).end();
      return;
    }
    record(answer.status);
    res.writeHead(answer.status, answer.headers).end();
  });

  await new Promise<void>(done => server.listen(0, '127.0.0.1', () => done()));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    origin,
    url: `${origin}/feeds`,
    secrets,
    requests,
    respondWith: (status, headers = {}) => {
      answer = { status, headers };
    },
    close: () =>
      new Promise<void>(done => {
        server.closeAllConnections();
        server.close(() => done());
      })
  };
};
