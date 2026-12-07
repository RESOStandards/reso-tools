/**
 * Signing for EntityEvent subscription deliveries (RCP-49, Section 2.9), following the symmetric scheme of the
 * Standard Webhooks specification, and the challenge response of its endpoint verification extension (Section 2.11).
 *
 * Only `node:crypto` is used. The scheme, from the published text:
 *   signed content = `${webhook-id}.${webhook-timestamp}.${body}`
 *   key            = the base64-decoded part of the secret after `whsec_`
 *   signature      = `v1,` + base64(HMAC-SHA256(key, signed content))
 *   challenge      : verification_key = HMAC-SHA256(key, "wev-v1");
 *                    response = `v1,` + base64(HMAC-SHA256(verification_key, challenge as received))
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/** Prefix of a serialized symmetric signing secret. */
export const SECRET_PREFIX = 'whsec_';

/** Identifier of the symmetric signature scheme. */
export const SIGNATURE_VERSION = 'v1';

/** Label that derives the endpoint verification key from the signing secret. */
const VERIFICATION_LABEL = 'wev-v1';

/** Bytes in a new secret. Standard Webhooks allows 24 to 64. */
const SECRET_BYTES = 32;

/** Bytes in a challenge, per the endpoint verification extension. */
const CHALLENGE_BYTES = 32;

/** The tolerance the Standard Webhooks JavaScript library uses, and RCP-49 recommends: five minutes. */
export const DEFAULT_TOLERANCE_SECONDS = 5 * 60;

/** The three headers every signed delivery carries, plus the two of endpoint verification. */
export const HEADER_ID = 'webhook-id';
export const HEADER_TIMESTAMP = 'webhook-timestamp';
export const HEADER_SIGNATURE = 'webhook-signature';
export const HEADER_CHALLENGE = 'webhook-challenge';
export const HEADER_CHALLENGE_RESPONSE = 'webhook-challenge-response';

/** Creates a new signing secret: 32 random bytes, base64, prefixed with `whsec_`. */
export const generateSecret = (): string => `${SECRET_PREFIX}${randomBytes(SECRET_BYTES).toString('base64')}`;

/** Creates a new challenge: 32 random bytes, base64. */
export const generateChallenge = (): string => randomBytes(CHALLENGE_BYTES).toString('base64');

/** The key bytes of a serialized secret. Throws when the secret is not in the `whsec_` form. */
export const secretKey = (secret: string): Buffer => {
  if (!secret.startsWith(SECRET_PREFIX)) throw new Error(`A signing secret starts with ${SECRET_PREFIX}`);
  return Buffer.from(secret.slice(SECRET_PREFIX.length), 'base64');
};

const toBytes = (body: string | Uint8Array): Uint8Array => (typeof body === 'string' ? Buffer.from(body, 'utf-8') : body);

/** One `v1` signature over the message id, the attempt's Unix timestamp in seconds and the body exactly as sent. */
export const sign = (secret: string, messageId: string, timestampSeconds: number, body: string | Uint8Array): string => {
  const mac = createHmac('sha256', secretKey(secret));
  mac.update(`${messageId}.${timestampSeconds}.`);
  mac.update(toBytes(body));
  return `${SIGNATURE_VERSION},${mac.digest('base64')}`;
};

/** The `webhook-signature` header: one signature per secret, space delimited, the current secret first. */
export const signatureHeader = (
  secrets: ReadonlyArray<string>,
  messageId: string,
  timestampSeconds: number,
  body: string | Uint8Array
): string => secrets.map(secret => sign(secret, messageId, timestampSeconds, body)).join(' ');

/** Constant-time comparison of two header values. */
const safeEquals = (a: string, b: string): boolean => {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
};

/** Why a delivery was not accepted. */
export type VerifyFailure = 'missing-headers' | 'bad-timestamp' | 'timestamp-out-of-tolerance' | 'no-matching-signature';

export type VerifyResult = { readonly ok: true } | { readonly ok: false; readonly reason: VerifyFailure };

export interface VerifyInput {
  /** The secrets the receiver holds; the delivery is accepted when any of them verifies. */
  readonly secrets: ReadonlyArray<string>;
  /** Request headers, with lower-case names. */
  readonly headers: Readonly<Record<string, string | undefined>>;
  /** The raw bytes of the body as received, before any parsing. */
  readonly body: string | Uint8Array;
  /** The receiver's clock, in Unix seconds. */
  readonly nowSeconds: number;
  readonly toleranceSeconds?: number;
}

/**
 * Verifies a delivery as a consumer does: the three headers are present, the timestamp is within the tolerance in
 * either direction, and one of the `v1` signatures in the header equals the signature computed with one of the
 * secrets. Signatures of other schemes in the header are passed over.
 */
export const verify = (input: VerifyInput): VerifyResult => {
  const id = input.headers[HEADER_ID];
  const timestamp = input.headers[HEADER_TIMESTAMP];
  const signatures = input.headers[HEADER_SIGNATURE];
  if (!id || !timestamp || !signatures) return { ok: false, reason: 'missing-headers' };
  if (!/^\d+$/.test(timestamp)) return { ok: false, reason: 'bad-timestamp' };
  const seconds = Number(timestamp);
  const tolerance = input.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
  if (Math.abs(input.nowSeconds - seconds) > tolerance) return { ok: false, reason: 'timestamp-out-of-tolerance' };
  const offered = signatures.split(' ').filter(value => value.startsWith(`${SIGNATURE_VERSION},`));
  const expected = input.secrets.map(secret => sign(secret, id, seconds, input.body));
  const matched = offered.some(value => expected.some(candidate => safeEquals(value, candidate)));
  return matched ? { ok: true } : { ok: false, reason: 'no-matching-signature' };
};

/** The `webhook-challenge-response` value for a challenge, computed from the challenge string exactly as received. */
export const challengeResponse = (secret: string, challenge: string): string => {
  const verificationKey = createHmac('sha256', secretKey(secret)).update(VERIFICATION_LABEL).digest();
  return `${SIGNATURE_VERSION},${createHmac('sha256', verificationKey).update(challenge).digest('base64')}`;
};

/** Whether a challenge response is the one any of the given secrets produces. Compared whole, in constant time. */
export const challengeResponseMatches = (secrets: ReadonlyArray<string>, challenge: string, response: string | undefined): boolean =>
  response !== undefined && secrets.some(secret => safeEquals(response, challengeResponse(secret, challenge)));
