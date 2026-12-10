/**
 * Inside the signed-in shell: a command that `reso-cert shell` started for a line typed at its prompt.
 *
 * The shell runs each command as a child process of the same CLI, so it offers exactly what the stateless CLI offers.
 * The person's sign-in stays in the shell. A command asks the shell for a token over the IPC channel each time it needs
 * one, so a token is never in the environment, the arguments or a file, and the shell renews it as the session does.
 *
 * In a command the shell started, the person who signed in is the only RESO credential: the credentials file,
 * `CERT_API_TOKEN` and the `CERT_AUTH_API_*` set are not read, so a command never acts as two people at once.
 */
import { registerSecret } from './secrets.js';

/** Set by the shell on each command it starts: the Cert API origin the person signed in at. Not a secret. */
export const SIGNED_IN_SHELL_VARIABLE = 'RESO_SIGNED_IN_SHELL';

/** RESO's services when `RESO_SERVICES_URL` is not set. The same address for every environment. */
export const DEFAULT_RESO_SERVICES_URL = 'https://services.reso.org';

/** The message a command sends to ask for a token, and the shell's answer. */
export const SHELL_TOKEN_REQUEST = 'reso-shell/token-request';
export const SHELL_TOKEN_ANSWER = 'reso-shell/token';

/** The two credentials a command can ask for: the Cert API's, and RESO Services'. */
export const SHELL_TOKEN_KINDS = ['cert-api', 'services'] as const;
export type ShellTokenKind = (typeof SHELL_TOKEN_KINDS)[number];

export interface ShellTokenRequest {
  readonly type: typeof SHELL_TOKEN_REQUEST;
  readonly id: string;
  readonly kind: ShellTokenKind;
}

export type ShellTokenAnswer =
  | { readonly type: typeof SHELL_TOKEN_ANSWER; readonly id: string; readonly ok: true; readonly token: string }
  | { readonly type: typeof SHELL_TOKEN_ANSWER; readonly id: string; readonly ok: false; readonly message: string };

/** Said when a command asks for a token but no shell started it. */
export const NOT_IN_SHELL = 'This command was not started by the signed-in shell, so there is no sign-in to ask for a token.';

/** Said when the shell went away while a command was waiting for a token. */
export const SHELL_ENDED = 'The signed-in shell that started this command has ended. Nothing was sent.';

/** The IPC channel to the shell, as much of it as a command uses. `process` is one when the shell started it. */
export interface ShellChannel {
  readonly send: ((message: ShellTokenRequest) => void) | undefined;
  readonly on: (event: 'message' | 'disconnect', listener: (message?: unknown) => void) => void;
  readonly off: (event: 'message' | 'disconnect', listener: (message?: unknown) => void) => void;
}

/** This process's own IPC channel. `send` is undefined when no parent opened one. */
export const processChannel = (): ShellChannel => ({
  send:
    process.send === undefined
      ? undefined
      : message => {
          process.send?.(message);
        },
  on: (event, listener) => {
    process.on(event, listener);
  },
  off: (event, listener) => {
    process.off(event, listener);
  }
});

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

export const isShellTokenKind = (value: unknown): value is ShellTokenKind =>
  typeof value === 'string' && (SHELL_TOKEN_KINDS as ReadonlyArray<string>).includes(value);

export const isShellTokenRequest = (value: unknown): value is ShellTokenRequest =>
  isRecord(value) && value.type === SHELL_TOKEN_REQUEST && typeof value.id === 'string' && isShellTokenKind(value.kind);

export const isShellTokenAnswer = (value: unknown): value is ShellTokenAnswer =>
  isRecord(value) &&
  value.type === SHELL_TOKEN_ANSWER &&
  typeof value.id === 'string' &&
  ((value.ok === true && typeof value.token === 'string' && value.token !== '') ||
    (value.ok === false && typeof value.message === 'string'));

/**
 * The Cert API origin of the signed-in shell that started this command, or undefined when no shell did.
 *
 * Both are needed: the variable says which origin, and the IPC channel is how a token can be asked for. The variable
 * alone is only a claim anyone can set, and without the channel nothing could answer it.
 */
export const signedInShellOrigin = (
  env: Readonly<Record<string, string | undefined>> = process.env,
  channel: Pick<ShellChannel, 'send'> = processChannel()
): string | undefined => {
  const origin = env[SIGNED_IN_SHELL_VARIABLE]?.trim();
  return origin === undefined || origin === '' || channel.send === undefined ? undefined : origin;
};

/**
 * Asks the shell for a token and waits for its answer. The token is registered for masking before it is returned, so
 * nothing this command prints can show it. Rejects with the shell's reason when it could not give one, and when the
 * shell ends first.
 */
export const requestShellToken = (kind: ShellTokenKind, channel: ShellChannel = processChannel()): Promise<string> =>
  new Promise<string>((resolve, reject) => {
    const send = channel.send;
    if (send === undefined) {
      reject(new Error(NOT_IN_SHELL));
      return;
    }
    const id = globalThis.crypto.randomUUID();
    const stopListening = (): void => {
      channel.off('message', onMessage);
      channel.off('disconnect', onDisconnect);
    };
    const onMessage = (message?: unknown): void => {
      if (!isShellTokenAnswer(message) || message.id !== id) return;
      stopListening();
      if (message.ok) {
        registerSecret(message.token);
        resolve(message.token);
      } else {
        reject(new Error(message.message));
      }
    };
    const onDisconnect = (): void => {
      stopListening();
      reject(new Error(SHELL_ENDED));
    };
    channel.on('message', onMessage);
    channel.on('disconnect', onDisconnect);
    send({ type: SHELL_TOKEN_REQUEST, id, kind });
  });

/** The `Authorization` value for the kind asked for, from the shell. */
export const shellAuthorization = async (kind: ShellTokenKind, channel?: ShellChannel): Promise<string> =>
  `Bearer ${await requestShellToken(kind, channel)}`;
