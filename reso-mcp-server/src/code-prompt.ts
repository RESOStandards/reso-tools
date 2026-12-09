/**
 * The prompt for the emailed sign-in code, asked through MCP elicitation.
 *
 * The server sends the client an `elicitation/create` request, the client shows the person a field, and what they type
 * comes back to this server as the answer to that request. It is not a tool argument and not a tool result, so it is
 * not part of the conversation the AI reads.
 *
 * A client says at initialize whether it can do this. One that did not declare form elicitation gets no prompt at
 * all: `codePromptFor` returns undefined, and the sign-in then requests nothing and says why.
 */
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { CodePrompt } from './reso-sign-in.js';

/** How long the person has to find the email and type the code. A request waits 60 seconds unless told otherwise. */
export const CODE_PROMPT_TIMEOUT_MS = 5 * 60_000;

/** The one field the prompt asks for. */
export const CODE_FIELD = 'code';

const ACTION_ACCEPT = 'accept';
const ACTION_DECLINE = 'decline';

/** The part of the SDK's server this needs: what the client declared, and the request itself. */
export type ElicitingServer = Pick<Server, 'getClientCapabilities' | 'elicitInput'>;

/**
 * A prompt for the code on this connection, or undefined when the client did not declare form elicitation.
 *
 * `signal` is the tool call's own, so a call the client cancels takes its prompt down with it.
 */
export const codePromptFor = (server: ElicitingServer, signal?: AbortSignal): CodePrompt | undefined => {
  if (server.getClientCapabilities()?.elicitation?.form === undefined) return undefined;
  return async message => {
    const result = await server.elicitInput(
      {
        mode: 'form',
        message,
        requestedSchema: {
          type: 'object',
          properties: { [CODE_FIELD]: { type: 'string', title: 'Code', description: 'The code RESO emailed to you' } },
          required: [CODE_FIELD]
        }
      },
      { timeout: CODE_PROMPT_TIMEOUT_MS, ...(signal === undefined ? {} : { signal }) }
    );
    if (result.action === ACTION_DECLINE) return { kind: 'declined' };
    if (result.action !== ACTION_ACCEPT) return { kind: 'canceled' };
    const code = result.content?.[CODE_FIELD];
    return typeof code === 'string' && code.trim() !== '' ? { kind: 'code', code: code.trim() } : { kind: 'canceled' };
  };
};
