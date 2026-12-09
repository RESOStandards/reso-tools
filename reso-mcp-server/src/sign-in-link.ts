/**
 * How a client that can is asked to open the sign-in page: an MCP elicitation request in URL mode.
 *
 * The request carries the page's address and a message, and nothing else. The client shows the person the address,
 * asks whether to open it, and opens it in their browser. What the person types there goes to this server's own page
 * (`sign-in-page.ts`) and never through the client. The client's answer says only whether the person agreed to open
 * the page, so the server tells it when the page has finished with `notifications/elicitation/complete`.
 *
 * A client says at initialize whether it can do this. One that did not declare URL mode is sent no request:
 * `signInLinkFor` returns undefined, and the sign-in then gives the address in its result instead.
 */
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { SIGN_IN_WAIT_MS, type SignInLink } from './reso-sign-in.js';

const URL_MODE = 'url';

/** The part of the SDK's server this needs: what the client declared, the request, and the notice that it is done. */
export type LinkingServer = Pick<Server, 'getClientCapabilities' | 'elicitInput' | 'createElicitationCompletionNotifier'>;

/**
 * A way to have the client open the page on this connection, or undefined when the client did not declare URL mode.
 *
 * `signal` is the tool call's own, so a call the client cancels takes its request down with it.
 */
export const signInLinkFor = (server: LinkingServer, signal?: AbortSignal): SignInLink | undefined => {
  if (server.getClientCapabilities()?.elicitation?.url === undefined) return undefined;
  return {
    open: async request => {
      const answer = await server.elicitInput(
        { mode: URL_MODE, ...request },
        // The person may take a while to read the request. A request waits 60 seconds unless told otherwise.
        { timeout: SIGN_IN_WAIT_MS, ...(signal === undefined ? {} : { signal }) }
      );
      return answer.action;
    },
    completed: elicitationId => server.createElicitationCompletionNotifier(elicitationId)()
  };
};
