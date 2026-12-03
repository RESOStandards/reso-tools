/**
 * Signing for EntityEvent subscription deliveries (RCP-49, Sections 2.9 and 2.11), against the values the Standard
 * Webhooks specification and the RCP-49 proposal publish.
 */

import { describe, expect, it } from 'vitest';
import {
  HEADER_ID,
  HEADER_SIGNATURE,
  HEADER_TIMESTAMP,
  challengeResponse,
  challengeResponseMatches,
  generateChallenge,
  generateSecret,
  secretKey,
  sign,
  signatureHeader,
  verify
} from '../src/subscriptions/signing.js';

// The example of the Standard Webhooks endpoint verification extension.
const PUBLISHED_SECRET = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw';
const PUBLISHED_CHALLENGE = '0njH7N3kV5eXPB+/eh+eoA2Ahvz2JgNp0iC/BLOl6yM=';
const PUBLISHED_RESPONSE = 'v1,2WoO4Z1kjgoudcvk4PX/8LDD6FNJDEUHMtYqZpNx/FA=';

// The batch delivery of RCP-49, Section 2.8, and its signature.
const BATCH =
  '{"@reso.context":"urn:reso:metadata:2.0:resource:entityevent","value":[{"EntityEventSequence":104,"ResourceName":"OpenHouse","ResourceRecordKey":"539","EventTypes":["Canceled"]},{"EntityEventSequence":110,"ResourceName":"OpenHouse","ResourceRecordKey":"1239","EventTypes":["Canceled"]}]}';
const BATCH_ID = 'msg_12345_104_110';
const BATCH_TIME = 1796313600;
const BATCH_SIGNATURE = 'v1,fmfrMBUoQVzNeI2BU4apxpp+T9lgnODooj4ntDUJ+s4=';

const headers = (id: string, time: number, signature: string): Record<string, string> => ({
  [HEADER_ID]: id,
  [HEADER_TIMESTAMP]: String(time),
  [HEADER_SIGNATURE]: signature
});

describe('the published Standard Webhooks vector', () => {
  it('answers the published challenge with the published response', () => {
    expect(challengeResponse(PUBLISHED_SECRET, PUBLISHED_CHALLENGE)).toBe(PUBLISHED_RESPONSE);
  });

  it('accepts the published response and no other', () => {
    expect(challengeResponseMatches([PUBLISHED_SECRET], PUBLISHED_CHALLENGE, PUBLISHED_RESPONSE)).toBe(true);
    expect(challengeResponseMatches([generateSecret()], PUBLISHED_CHALLENGE, PUBLISHED_RESPONSE)).toBe(false);
    expect(challengeResponseMatches([PUBLISHED_SECRET], PUBLISHED_CHALLENGE, undefined)).toBe(false);
    // Echoing the challenge is not an answer.
    expect(challengeResponseMatches([PUBLISHED_SECRET], PUBLISHED_CHALLENGE, PUBLISHED_CHALLENGE)).toBe(false);
  });

  it('accepts the response made with a secret that is still in its overlap period', () => {
    const replacement = generateSecret();
    expect(challengeResponseMatches([replacement, PUBLISHED_SECRET], PUBLISHED_CHALLENGE, PUBLISHED_RESPONSE)).toBe(true);
  });
});

describe('signing a delivery', () => {
  it('reproduces the signature printed in RCP-49 for the batch delivery', () => {
    expect(sign(PUBLISHED_SECRET, BATCH_ID, BATCH_TIME, BATCH)).toBe(BATCH_SIGNATURE);
  });

  it('reproduces the retry signature printed in RCP-49: same message, later timestamp', () => {
    expect(sign(PUBLISHED_SECRET, BATCH_ID, 1796313660, BATCH)).toBe('v1,yn5tDL7PK3hds/tshI4Q/08CL7NNOKqZr6R27BUiYHo=');
  });

  it('signs the bytes of the body, so a string and its bytes give the same signature', () => {
    expect(sign(PUBLISHED_SECRET, BATCH_ID, BATCH_TIME, Buffer.from(BATCH, 'utf-8'))).toBe(BATCH_SIGNATURE);
  });

  it('puts one signature per secret in the header, space delimited, the current secret first', () => {
    const replacement = 'whsec_AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=';
    const body =
      '{"@reso.context":"urn:reso:metadata:2.0:resource:entityevent","EntityEventSequence":117,"ResourceName":"OpenHouse","ResourceRecordKey":"2001","EventTypes":["Canceled"]}';
    // The two signatures printed in RCP-49, Section 2.9, for a delivery during the overlap period.
    expect(signatureHeader([replacement, PUBLISHED_SECRET], 'msg_12345_117', 1796400000, body)).toBe(
      'v1,yvOffiM+PIONcxEw+bDNa0pyzRQx7yHj3j7sK+N6890= v1,AqrQV9aOmCp4frgAIzNB9tlLQxEGBx6fPLpsh0c0Aho='
    );
  });
});

describe('a new secret and a new challenge', () => {
  it('creates a whsec_ secret of 32 random bytes, different each time', () => {
    const first = generateSecret();
    const second = generateSecret();
    expect(first.startsWith('whsec_')).toBe(true);
    expect(secretKey(first)).toHaveLength(32);
    expect(first).not.toBe(second);
  });

  it('creates a challenge of 32 random bytes, base64, different each time', () => {
    const challenge = generateChallenge();
    expect(Buffer.from(challenge, 'base64')).toHaveLength(32);
    expect(challenge).not.toBe(generateChallenge());
  });

  it('refuses a secret that is not in the whsec_ form', () => {
    expect(() => secretKey('MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw')).toThrow();
  });
});

describe('verifying a delivery, as a consumer does', () => {
  const good = headers(BATCH_ID, BATCH_TIME, BATCH_SIGNATURE);
  const at = (nowSeconds: number, overrides: Partial<Parameters<typeof verify>[0]> = {}): ReturnType<typeof verify> =>
    verify({ secrets: [PUBLISHED_SECRET], headers: good, body: BATCH, nowSeconds, ...overrides });

  it('accepts a correctly signed delivery', () => {
    expect(at(BATCH_TIME)).toEqual({ ok: true });
  });

  it('rejects a body that was changed after signing, even by one space', () => {
    expect(at(BATCH_TIME, { body: `${BATCH} ` })).toEqual({ ok: false, reason: 'no-matching-signature' });
  });

  it('rejects a delivery signed with a different secret', () => {
    expect(at(BATCH_TIME, { secrets: [generateSecret()] })).toEqual({ ok: false, reason: 'no-matching-signature' });
  });

  it('rejects a delivery with no signature header', () => {
    expect(at(BATCH_TIME, { headers: { [HEADER_ID]: BATCH_ID, [HEADER_TIMESTAMP]: String(BATCH_TIME) } })).toEqual({
      ok: false,
      reason: 'missing-headers'
    });
  });

  it('rejects a timestamp that is not an integer', () => {
    expect(at(BATCH_TIME, { headers: headers(BATCH_ID, Number.NaN, BATCH_SIGNATURE) })).toEqual({ ok: false, reason: 'bad-timestamp' });
  });

  it('accepts a timestamp five minutes old and rejects one a second older', () => {
    expect(at(BATCH_TIME + 300)).toEqual({ ok: true });
    expect(at(BATCH_TIME + 301)).toEqual({ ok: false, reason: 'timestamp-out-of-tolerance' });
  });

  it('rejects a correctly signed delivery that is an hour old', () => {
    expect(at(BATCH_TIME + 3600)).toEqual({ ok: false, reason: 'timestamp-out-of-tolerance' });
  });

  it('rejects a timestamp too far in the future', () => {
    expect(at(BATCH_TIME - 301)).toEqual({ ok: false, reason: 'timestamp-out-of-tolerance' });
  });

  it('accepts a delivery with two v1 signatures of which only the second is correct', () => {
    const wrong = sign(generateSecret(), BATCH_ID, BATCH_TIME, BATCH);
    expect(at(BATCH_TIME, { headers: headers(BATCH_ID, BATCH_TIME, `${wrong} ${BATCH_SIGNATURE}`) })).toEqual({ ok: true });
  });

  it('passes over a signature of another scheme in the header', () => {
    expect(at(BATCH_TIME, { headers: headers(BATCH_ID, BATCH_TIME, `v2a,AAAA ${BATCH_SIGNATURE}`) })).toEqual({ ok: true });
    expect(at(BATCH_TIME, { headers: headers(BATCH_ID, BATCH_TIME, `v2a,${BATCH_SIGNATURE.slice(3)}`) })).toEqual({
      ok: false,
      reason: 'no-matching-signature'
    });
  });

  it('accepts when any of the secrets the consumer holds verifies', () => {
    expect(at(BATCH_TIME, { secrets: [generateSecret(), PUBLISHED_SECRET] })).toEqual({ ok: true });
  });

  it('ties the signature to the message id and to the timestamp', () => {
    expect(at(BATCH_TIME, { headers: headers('msg_other', BATCH_TIME, BATCH_SIGNATURE) }).ok).toBe(false);
    expect(at(BATCH_TIME, { headers: headers(BATCH_ID, BATCH_TIME + 1, BATCH_SIGNATURE) }).ok).toBe(false);
  });
});
