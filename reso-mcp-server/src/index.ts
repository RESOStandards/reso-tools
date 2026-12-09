#!/usr/bin/env node

/**
 * RESO MCP Server — exposes RESO tools for AI agents via Model Context Protocol.
 *
 * Usage:
 *   reso-mcp                     # all tools
 *   reso-mcp --scope cert        # certification tools only
 *   reso-cert mcp                # alias for --scope cert
 *   reso-mcp --credentials <path>  # read credentials from a file (see env-file.ts)
 */

/// <reference types="node" />

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { envFileFailureMessage, loadEnvFileFrom } from './env-file.js';
import { type HandlerContext, handlers } from './handlers.js';
import { SERVER_INSTRUCTIONS } from './instructions.js';
import { resoSessions } from './reso-session.js';
import { endSessionOnShutdown } from './shutdown.js';
import { signInLinkFor } from './sign-in-link.js';
import { signInPages } from './sign-in-page.js';
import { type ToolScope, toolsForScope } from './tools.js';

/** Parse CLI args for --scope flag. */
const parseScope = (): ToolScope => {
  const scopeIdx = process.argv.indexOf('--scope');
  if (scopeIdx !== -1 && process.argv[scopeIdx + 1]) {
    const scope = process.argv[scopeIdx + 1];
    if (scope === 'cert' || scope === 'all') return scope;
  }
  return 'all';
};

/** Convert a JSON Schema property definition to a Zod schema. */
const jsonPropToZod = (prop: Record<string, unknown>): z.ZodTypeAny => {
  switch (prop.type) {
    case 'string':
      return prop.enum ? z.enum(prop.enum as [string, ...string[]]) : z.string().describe(String(prop.description ?? ''));
    // TODO(v0.8): revisit string-coerced numbers/booleans. Using z.coerce here so that
    // MCP harnesses that send all tool args as strings (e.g. XML-text parameter forms)
    // don't trip strict number/boolean validation. Strict validation would be cleaner
    // but requires the harness side to honor JSON Schema types.
    case 'number':
      return z.coerce.number().describe(String(prop.description ?? ''));
    case 'boolean':
      return z.coerce.boolean().describe(String(prop.description ?? ''));
    // TODO(v0.8): see number/boolean note above. Same harness-coercion situation
    // applies to object/array — XML-text harnesses serialize structured args as
    // JSON strings. We accept either form and parse on the way in.
    case 'object':
      return z.preprocess(v => (typeof v === 'string' ? JSON.parse(v) : v), z.record(z.unknown())).describe(String(prop.description ?? ''));
    case 'array':
      return z.preprocess(v => (typeof v === 'string' ? JSON.parse(v) : v), z.array(z.string())).describe(String(prop.description ?? ''));
    default:
      return z.unknown();
  }
};

/** Convert a JSON Schema to a Zod raw shape for MCP SDK. */
const jsonSchemaToZodShape = (schema: Record<string, unknown>): Record<string, z.ZodTypeAny> => {
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = new Set((schema.required ?? []) as string[]);
  const shape: Record<string, z.ZodTypeAny> = {};

  for (const [key, prop] of Object.entries(properties)) {
    const zodType = jsonPropToZod(prop);
    shape[key] = required.has(key) ? zodType : zodType.optional();
  }

  return shape;
};

// `--credentials <path>` first, so the credentials are in place before any tool reads the environment.
const envFile = loadEnvFileFrom(process.argv);
if (envFile.kind === 'failed') {
  process.stderr.write(`${envFileFailureMessage(envFile)}\n`);
  process.exit(1);
}

const scope = parseScope();
const tools = toolsForScope(scope);

/** The MCP progress notification, sent only to a client that asked for progress on the call. */
const PROGRESS_NOTIFICATION = 'notifications/progress' as const;

const server = new McpServer(
  {
    name: 'reso-mcp-server',
    version: '0.10.0'
  },
  { instructions: SERVER_INSTRUCTIONS }
);

// Register each tool with its Zod schema
for (const tool of tools) {
  const zodShape = jsonSchemaToZodShape(tool.inputSchema);

  server.registerTool(
    tool.name,
    {
      description: tool.description,
      inputSchema: zodShape,
      ...(tool.annotations ? { annotations: tool.annotations } : {})
    },
    async (args, extra) => {
      const progressToken = extra._meta?.progressToken;
      // Present only when this client said it can open a page for a person. The sign-in code is typed into that page.
      const link = signInLinkFor(server.server, extra.signal);
      const context: HandlerContext = {
        ...(progressToken === undefined
          ? {}
          : {
              progress: (progress: number, message: string) =>
                extra.sendNotification({ method: PROGRESS_NOTIFICATION, params: { progressToken, progress, message } })
            }),
        ...(link === undefined ? {} : { link }),
        signal: extra.signal
      };
      const handler = handlers[tool.name];
      if (!handler) {
        return {
          content: [{ type: 'text' as const, text: `Unknown tool: ${tool.name}` }],
          isError: true
        };
      }

      try {
        return await handler(args as Record<string, unknown>, context);
      } catch (err) {
        return {
          content: [{ type: 'text' as const, text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
          isError: true
        };
      }
    }
  );
}

// A RESO sign-in lives in memory only, and is revoked when the client closes the input or the process is stopped. A
// sign-in page still open is closed first, and its listener with it, so nothing is signed in after the sign-out.
endSessionOnShutdown(async () => {
  await signInPages.close();
  return resoSessions.end();
});

// Start the server
const transport = new StdioServerTransport();
await server.connect(transport);
