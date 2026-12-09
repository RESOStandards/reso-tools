/**
 * A person's sign-in to RESO, held in this server's memory for as long as the server runs.
 *
 * It follows the session `reso-cert shell` keeps: the tokens live in one closure, the access token is renewed on demand
 * when a request finds it within a minute of expiring, and ending the session revokes the refresh token at the Cert
 * API. Nothing here writes a token anywhere. The access token leaves only through `accessToken`, for the one request
 * that needs it, and the refresh token never leaves at all.
 *
 * The store holds at most one session, because one MCP server runs for one person. `authorize` puts a session in it,
 * `ask` reads it, and the server ends it when it shuts down.
 */
import {
  type CertApiTransport,
  SIGN_IN_ENDED,
  type SessionAnswer,
  type SignInTokens,
  readSession,
  renewAccess,
  revoke,
  signInFailure,
  subjectOf
} from './reso-sign-in-transport.js';

export interface ResoSession {
  /** The address the person signed in with. Not a secret. */
  readonly email: string;
  /** The current access token, renewed first when it is close to expiring. Throws once the sign-in has ended. */
  readonly accessToken: () => Promise<string>;
  /** What the Cert API says about this person now: who they are, or why member services are refused. */
  readonly check: () => Promise<SessionAnswer>;
  /**
   * Signs out: the refresh token is revoked at the Cert API and both tokens are forgotten. Resolves true when the Cert
   * API confirmed the revocation. Calling it again does nothing and resolves false.
   */
  readonly end: () => Promise<boolean>;
}

/** Renew this long before the access token expires, so a question never sets out with a token about to lapse. */
export const RENEW_BEFORE_MS = 60_000;

export interface OpenResoSessionInput extends CertApiTransport {
  readonly email: string;
  readonly tokens: SignInTokens;
  /** The clock, in milliseconds. Default `Date.now`. */
  readonly now?: () => number;
}

/**
 * Holds the tokens a verified code returned.
 *
 * The state below is the one mutable thing here, and it is shared on purpose: every question needs the token the last
 * renewal produced. It lives in this closure only. A renewal already under way is shared too, so two questions that
 * find the token stale at once renew it once.
 */
export const openResoSession = (input: OpenResoSessionInput): ResoSession => {
  const now = input.now ?? Date.now;
  const transport: CertApiTransport = { apiOrigin: input.apiOrigin, ...(input.fetch === undefined ? {} : { fetch: input.fetch }) };
  const sub = subjectOf(input.tokens.accessToken);
  const state: {
    accessToken?: string;
    refreshToken?: string;
    expiresAt: number;
    renewing?: Promise<string>;
  } = {
    accessToken: input.tokens.accessToken,
    refreshToken: input.tokens.refreshToken,
    expiresAt: now() + input.tokens.expiresIn * 1000
  };

  const renew = async (): Promise<string> => {
    const refreshToken = state.refreshToken;
    if (refreshToken === undefined || sub === undefined) throw signInFailure(401, SIGN_IN_ENDED);
    const renewed = await renewAccess({ ...transport, refreshToken, sub });
    // Signed out while the renewal was under way: the new token is not kept.
    if (state.refreshToken === undefined) throw signInFailure(401, SIGN_IN_ENDED);
    state.accessToken = renewed.accessToken;
    state.expiresAt = now() + renewed.expiresIn * 1000;
    return renewed.accessToken;
  };

  const accessToken = async (): Promise<string> => {
    const token = state.accessToken;
    if (token === undefined) throw signInFailure(401, SIGN_IN_ENDED);
    if (now() < state.expiresAt - RENEW_BEFORE_MS) return token;
    state.renewing ??= renew().finally(() => {
      state.renewing = undefined;
    });
    return state.renewing;
  };

  return {
    email: input.email,
    accessToken,
    check: async () => readSession({ ...transport, accessToken: await accessToken() }),
    end: async () => {
      const refreshToken = state.refreshToken;
      state.accessToken = undefined;
      state.refreshToken = undefined;
      if (refreshToken === undefined) return false;
      return revoke({ ...transport, refreshToken }).catch(() => false);
    }
  };
};

/** Where the one session is kept between tool calls. */
export interface ResoSessionStore {
  /** The session `ask` should use, or undefined when nobody is signed in. */
  readonly current: () => ResoSession | undefined;
  /** Keeps `session` as the one in use. Any earlier one should be ended first, with `end`. */
  readonly hold: (session: ResoSession) => void;
  /** Ends the session in use and forgets it. True when the Cert API confirmed the revocation; false when there was none. */
  readonly end: () => Promise<boolean>;
}

/** A store of its own. The server uses `resoSessions`; a test makes one per case. */
export const createResoSessionStore = (): ResoSessionStore => {
  const held: { session?: ResoSession } = {};
  return {
    current: () => held.session,
    hold: session => {
      held.session = session;
    },
    end: async () => {
      const session = held.session;
      held.session = undefined;
      return session === undefined ? false : session.end();
    }
  };
};

/** The running server's session. In memory only: it is gone when the process is. */
export const resoSessions: ResoSessionStore = createResoSessionStore();
