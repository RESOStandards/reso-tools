/**
 * A command the signed-in shell started, asking it for tokens over the IPC channel. The channel here is a stand-in; the
 * contract: a request names its kind and an id, only the answer with that id is taken, the token is registered for
 * masking, a refusal or the shell's end rejects, and nothing is left listening afterwards. Tokens are synthetic.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { __clearSecretsForTest, maskSecrets } from '../../src/cli/secrets.js';
import {
  NOT_IN_SHELL,
  SHELL_ENDED,
  SHELL_TOKEN_ANSWER,
  SHELL_TOKEN_REQUEST,
  SIGNED_IN_SHELL_VARIABLE,
  type ShellChannel,
  isShellTokenAnswer,
  isShellTokenRequest,
  requestShellToken,
  shellAuthorization,
  signedInShellOrigin
} from '../../src/cli/signed-in-shell.js';

const API = 'https://cert-api.example.org';
const TOKEN = 'SENTINEL-shell-token-0001';

const fakeChannel = () => {
  const emitter = new EventEmitter();
  const sent: unknown[] = [];
  const channel: ShellChannel = {
    send: message => {
      sent.push(message);
    },
    on: (event, listener) => {
      emitter.on(event, listener);
    },
    off: (event, listener) => {
      emitter.off(event, listener);
    }
  };
  const lastId = (): string => (sent.at(-1) as { id: string }).id;
  return {
    channel,
    sent,
    lastId,
    answer: (message: unknown) => emitter.emit('message', message),
    disconnect: () => emitter.emit('disconnect'),
    listening: () => emitter.listenerCount('message') + emitter.listenerCount('disconnect')
  };
};

afterEach(() => {
  __clearSecretsForTest();
});

describe('whether the signed-in shell started this command', () => {
  const send = () => undefined;

  it('needs both the variable and an IPC channel', () => {
    expect(signedInShellOrigin({ [SIGNED_IN_SHELL_VARIABLE]: API }, { send })).toBe(API);
    expect(signedInShellOrigin({ [SIGNED_IN_SHELL_VARIABLE]: API }, { send: undefined })).toBeUndefined();
    expect(signedInShellOrigin({}, { send })).toBeUndefined();
  });

  it('treats a blank variable as absent and trims a set one', () => {
    expect(signedInShellOrigin({ [SIGNED_IN_SHELL_VARIABLE]: '  ' }, { send })).toBeUndefined();
    expect(signedInShellOrigin({ [SIGNED_IN_SHELL_VARIABLE]: ` ${API}\n` }, { send })).toBe(API);
  });
});

describe('asking the shell for a token', () => {
  it('sends the kind with an id, takes only the answer with that id, and masks the token', async () => {
    const fake = fakeChannel();
    const pending = requestShellToken('services', fake.channel);
    expect(fake.sent).toHaveLength(1);
    expect(isShellTokenRequest(fake.sent[0])).toBe(true);
    expect(fake.sent[0]).toMatchObject({ type: SHELL_TOKEN_REQUEST, kind: 'services' });

    fake.answer({ type: SHELL_TOKEN_ANSWER, id: 'some-other-request', ok: true, token: 'not-this-one' });
    fake.answer('unrelated message');
    fake.answer({ type: SHELL_TOKEN_ANSWER, id: fake.lastId(), ok: true, token: TOKEN });

    await expect(pending).resolves.toBe(TOKEN);
    expect(maskSecrets(`Authorization: Bearer ${TOKEN}`)).not.toContain(TOKEN);
    expect(fake.listening()).toBe(0);
  });

  it("rejects with the shell's reason when it could not give one", async () => {
    const fake = fakeChannel();
    const pending = requestShellToken('cert-api', fake.channel);
    fake.answer({ type: SHELL_TOKEN_ANSWER, id: fake.lastId(), ok: false, message: 'Your sign-in has ended. Sign in again.' });
    await expect(pending).rejects.toThrow('Your sign-in has ended. Sign in again.');
    expect(fake.listening()).toBe(0);
  });

  it('rejects when the shell ends before it answers', async () => {
    const fake = fakeChannel();
    const pending = requestShellToken('cert-api', fake.channel);
    fake.disconnect();
    await expect(pending).rejects.toThrow(SHELL_ENDED);
    expect(fake.listening()).toBe(0);
  });

  it('refuses without sending when no shell started the command', async () => {
    const fake = fakeChannel();
    await expect(requestShellToken('services', { ...fake.channel, send: undefined })).rejects.toThrow(NOT_IN_SHELL);
    expect(fake.sent).toEqual([]);
  });

  it('gives an Authorization value', async () => {
    const fake = fakeChannel();
    const pending = shellAuthorization('cert-api', fake.channel);
    fake.answer({ type: SHELL_TOKEN_ANSWER, id: fake.lastId(), ok: true, token: TOKEN });
    await expect(pending).resolves.toBe(`Bearer ${TOKEN}`);
  });
});

describe('the messages', () => {
  it('accepts only well-formed requests and answers', () => {
    expect(isShellTokenRequest({ type: SHELL_TOKEN_REQUEST, id: 'a', kind: 'services' })).toBe(true);
    expect(isShellTokenRequest({ type: SHELL_TOKEN_REQUEST, id: 'a', kind: 'anything' })).toBe(false);
    expect(isShellTokenRequest({ type: SHELL_TOKEN_REQUEST, kind: 'services' })).toBe(false);
    expect(isShellTokenAnswer({ type: SHELL_TOKEN_ANSWER, id: 'a', ok: true, token: '' })).toBe(false);
    expect(isShellTokenAnswer({ type: SHELL_TOKEN_ANSWER, id: 'a', ok: false })).toBe(false);
    expect(isShellTokenAnswer({ type: SHELL_TOKEN_ANSWER, id: 'a', ok: false, message: 'No.' })).toBe(true);
  });
});
