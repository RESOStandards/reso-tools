/**
 * Ending the RESO sign-in when the server stops, as `reso-cert shell` does when it is left.
 *
 * An MCP client stops a stdio server by closing its input, and a person or a supervisor stops it with a signal. Either
 * way the sign-in is revoked at the Cert API first, so the refresh token does not outlive the process that held it.
 *
 * Closing the input does not end the process here: a call still being answered finishes, and Node exits when nothing
 * is left to do. A signal is passed on once the sign-in has ended, by sending it again with this listener gone, so the
 * process ends the way it would have with no listener at all.
 */

/** The signals a person or a supervisor stops a server with. */
export const SHUTDOWN_SIGNALS: ReadonlyArray<NodeJS.Signals> = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** The events that say the client has closed the server's input. */
export const INPUT_CLOSED_EVENTS: ReadonlyArray<string> = ['end', 'close'];

/** The part of the process this needs. A test passes its own. */
export interface ShutdownHost {
  readonly input: { readonly once: (event: string, listener: () => void) => unknown };
  readonly once: (signal: NodeJS.Signals, listener: () => void) => unknown;
  /** Sends the signal to this process again, now that nothing is listening for it. */
  readonly resend: (signal: NodeJS.Signals) => void;
}

const processHost: ShutdownHost = {
  input: process.stdin,
  once: (signal, listener) => process.once(signal, listener),
  resend: signal => {
    process.kill(process.pid, signal);
  }
};

/** Calls `end` when the input closes or a stop signal arrives. `end` must be safe to call more than once. */
export const endSessionOnShutdown = (end: () => Promise<unknown>, host: ShutdownHost = processHost): void => {
  const ended = (): Promise<unknown> => end().catch(() => undefined);
  for (const event of INPUT_CLOSED_EVENTS) {
    host.input.once(event, () => {
      void ended();
    });
  }
  for (const signal of SHUTDOWN_SIGNALS) {
    host.once(signal, () => {
      void ended().then(() => host.resend(signal));
    });
  }
};
