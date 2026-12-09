# RESO MCP Server

MCP server that exposes RESO tools for AI agents. Query and edit records on OData servers, parse metadata, run compliance tests – all through the [Model Context Protocol](https://modelcontextprotocol.io/).

Works with any MCP client: Claude, Cursor, Windsurf, VS Code or your own application.

> **New here?** The [User Guide](doc/GUIDE.md) walks through using the server from an AI assistant: setting up credentials, searching listings and the data attached to them, adding and editing records, and keeping another system in sync. Every number in it came from a real query against a seeded reference server, and each exchange carries the tool call and response in a collapsible block. The tool-call blocks elide the `url` argument, which every data tool requires, to keep the dialogue readable.

## Quick Start

One command, no clone and no build. It needs Node.js 22 or later:

```bash
npx -y @reso-standards/reso-mcp-server --credentials ~/.config/reso/mcp.env
```

An MCP client starts the server for you, so the next step is to add it to one. `--credentials` names the file that
holds the Web API server's address and credential; see [Credentials](#credentials).

### Claude Code

```bash
claude mcp add reso -- npx -y @reso-standards/reso-mcp-server --credentials ~/.config/reso/mcp.env
```

### Claude Desktop and Other MCP Clients

Every client takes the same `command` and `args`. Use the file's absolute path, because a client does not expand `~`:

```json
{
  "mcpServers": {
    "reso": {
      "command": "npx",
      "args": ["-y", "@reso-standards/reso-mcp-server", "--credentials", "/Users/you/.config/reso/mcp.env"]
    }
  }
}
```

Certification tools only: add `"--scope", "cert"` to `args`.

- [Cursor](https://docs.cursor.com/context/model-context-protocol) – Settings > MCP Servers
- [VS Code](https://code.visualstudio.com/docs/copilot/chat/mcp-servers) – `.vscode/mcp.json`
- [Windsurf](https://docs.windsurf.com/windsurf/mcp) – MCP settings
- [JetBrains](https://www.jetbrains.com/help/idea/mcp-servers.html) – Settings > AI Assistant > MCP
- [Zed](https://zed.dev/docs/assistant/model-context-protocol) – Settings
- [Continue](https://docs.continue.dev/customize/model-providers/mcp), [Cline](https://github.com/cline/cline), [Amazon Q](https://docs.aws.amazon.com/amazonq/latest/qdeveloper-ug/mcp.html), [Sourcegraph Cody](https://sourcegraph.com/docs/cody/clients/mcp)

### Credentials

Keep the credentials in one file outside any project and out of version control, readable only by you, and point
every client at it:

```bash
mkdir -p ~/.config/reso && touch ~/.config/reso/mcp.env && chmod 600 ~/.config/reso/mcp.env
```

A bearer token:

```
RESO_BASE_URL=https://your-server.example.com
RESO_AUTH_TOKEN=your-token
```

Or OAuth2 client credentials:

```
RESO_BASE_URL=https://your-server.example.com
RESO_CLIENT_ID=your-client-id
RESO_CLIENT_SECRET=your-client-secret
RESO_TOKEN_URI=https://your-server.example.com/oauth/token
```

The server reads the file when it starts. A variable already set in its environment wins, so the file only fills in
what is missing. A file it cannot read stops it with a message that names the path and never the contents. The flag
is `--credentials` rather than `--env-file` because Node claims `--env-file` anywhere on the command line. See
[Authentication](#authentication) for the rules the server applies to the credential.

## Other Ways to Run

### Docker

```bash
# From the repo root. The Dockerfile copies the root lockfile and every sibling it needs,
# so the build context has to be the repo rather than this directory.
docker build -t reso-mcp-server -f reso-mcp-server/Dockerfile .

docker run -i --rm --env-file ./reso-mcp-server/.env \
  --add-host=host.docker.internal:host-gateway reso-mcp-server
```

The `--env-file` is not optional. The image sets no credential defaults, so without it every data
call refuses with the authentication message above.

### Cloud

RESO also hosts the MCP server at `services.reso.org/mcp`, with nothing to install. It is in beta for members:
contact **dev@reso.org** for a key.

### From Source

For working on the server itself, build it from the [`reso-tools`](https://github.com/RESOStandards/reso-tools)
monorepo:

```bash
git clone https://github.com/RESOStandards/reso-tools.git
cd reso-tools
npm install      # the whole workspace
npm run build    # every package in dependency order
```

Build from the repo root rather than from this directory. Each package resolves its siblings through the `dist`
their `package.json` points at, and a workspace symlink alone does not create that `dist`, so a sibling has to be
built before anything that imports it. Then point a client at the build:

```json
{
  "mcpServers": {
    "reso": {
      "command": "node",
      "args": ["/absolute/path/to/reso-tools/reso-mcp-server/dist/index.js", "--credentials", "/Users/you/.config/reso/mcp.env"]
    }
  }
}
```

## Tools

### authorize

Check that the configured credentials work. Takes no arguments: it reads the server environment, and
for client credentials it performs the token exchange and then **discards the token**. Nothing is
returned to the caller and nothing is checked against a data server.

```
authorize()
→ { mode, channel, tokenEndpoint }
```

It is a diagnostic rather than a prerequisite. Every other tool obtains its own token from the same
credentials on each call, so there is no need to call this first.

With `reso` set to true and an email address it does a second job: it signs the person in to RESO, so the
[`ask`](#ask) tool works for someone who has no credentials file.

```
authorize({ reso: true, email })
→ who is signed in, why not, or the link to the sign-in page
```

RESO emails a code to the address, as it does for `reso-cert shell`. The person types the code into a sign-in page
the MCP server serves on their own computer, at `http://127.0.0.1:<port>/sign-in/<one-time id>`, and the code goes
from that page to the server. It is not a tool argument, it is not in a result, and the AI is never asked to collect
it. A client that declared MCP elicitation in URL mode is asked to open the page and is told when it has finished;
any other client gets the link in the result, for the person to open in a browser on the same computer. A second
call with the same address while the page is open gives the same page and emails no second code.

```
authorize({ reso: true })
→ who is signed in to RESO, or that nobody is
```

The page allows three wrong codes and lasts 10 minutes. It is served only on the loopback address, answers only
requests addressed to `127.0.0.1` or `localhost` at its own port, refuses a form posted from another origin, and
runs no script. The listener is open only while a sign-in is pending. The sign-in is held in the server's memory,
its access token is renewed while the server runs, and it is revoked when the server's input closes or the process
is stopped. No token is written to disk or returned. A person the Cert API refuses member services to is told so,
and no sign-in is kept. `RESO_CERT_API_ORIGIN` replaces the Cert API's address, `https://cert-api.reso.org`, for
testing.

### query

Query a RESO OData server. Supports `$filter`, `$select`, `$orderby`, `$top`, `$skip`, `$count` and `$expand`.

```
query({ url, resource, filter?, select?, orderby?, top?, skip?, count?, expand? })
→ { value: [...records] }
```

**No tool requires a credential, and nothing in this documentation passes one.** The server reads one
from its own environment instead, so nothing sensitive travels inside a tool call. That matters because
an argument passed to a tool becomes part of the agent's conversation history and of every transcript
of it, while a credential the server holds never appears in a message.

Eight of the eleven tools do still *accept* four optional credential properties, for a multi-tenant host
that has no single environment to read. Each one is documented in the schema as optional, with the
reason to omit it, and the schema tells a model not to ask anyone to paste a secret into the
conversation. No flow here uses them.

Put it in a `.env` beside the server and point Node at the file:

```jsonc
{
  "mcpServers": {
    "reso": {
      "command": "node",
      "args": ["--env-file=/absolute/path/to/reso-tools/reso-mcp-server/.env",
               "/absolute/path/to/reso-tools/reso-mcp-server/dist/index.js"]
    }
  }
}
```

```bash
# .env - gitignored, never committed
RESO_BASE_URL=https://api.example.com
RESO_AUTH_TOKEN=...
# or, for OAuth2 client credentials instead of a bearer token:
# RESO_CLIENT_ID=...
# RESO_CLIENT_SECRET=...
# RESO_TOKEN_URI=https://auth.example.com/oauth2/token
```

`RESO_BASE_URL` is **required** and is not a convenience. It names the one server the credential may be sent to, and a call targeting any other origin is refused. See [Architecture](doc/ARCHITECTURE.md) for why, and for what a mismatch reports.

### metadata

Fetch and parse OData `$metadata`. Returns entity types, fields, key properties and type information.

```
metadata({ url, resource? })
→ { namespace, entityTypes: [...] }
```

### validate

**Currently a stub.** It counts the fields it was given and returns a message saying so. It does not
compare anything against the Data Dictionary, and it never returns failures, so an empty result does
not mean a record is valid. Wiring it to `@reso-standards/reso-validation` is a follow-up.

```
validate({ record, resource })
→ { resource, fieldsProvided, checked: false, message: "Not validated. …" }
```

### parse-filter

Parse an OData `$filter` expression into an AST. Useful for understanding, validating or transforming filter expressions.

```
parse-filter({ filter })
→ { type: "logical", operator: "and", left: {...}, right: {...} }
```

### run-compliance

Run RESO Certification compliance tests. Supports Add/Edit (RCP-010), EntityEvent (RCP-027) and Web API Core. Web API Core defaults to 2.1.0, the CLI's current version.

For Add/Edit, `actions` and `formats` choose what to test (default: everything), and `payloads` gives the records to write, the two for each action tested. `autoPayloads` has the tool write them instead, for Property, as on the reference server.

The answer carries `certification` beside `status`, because a run can pass and still certify nothing: an EntityEvent run in observe mode exercises no writes. Reports go in a directory of their own under the system temp directory (`<tmpdir>/reso-mcp-server-XXXXXX/`), made once per server process and readable only by its user, never the server's working directory, which the MCP host chooses and is often not writable. `reports` names the run's folder.

```
run-compliance({ endorsement, url, resource?, version?, mode?, resources?, actions?, formats?, payloads?, autoPayloads? })
→ { status: "passed", certification: { valid: true }, reports: "<tmpdir>/reso-mcp-server-XXXXXX/…/current", steps: [...], duration: 450 }
```

### metadata-report

Convert a server's `$metadata` into a RESO metadata report: its resources, fields, lookups and annotations, in the shape the certification tools read. It describes the server and compares nothing with the Data Dictionary. `version` labels the report and defaults to 2.1, the CLI's current DD version.

```
metadata-report({ url, version? })
→ { description, version, generatedOn, resources, fields, lookups, actions, functions }
```

### ask

Put a follow-up question to RESO's Assistant: how the industry uses a field or its values, what a Data Dictionary
element means and the rules for it, or what RESO workgroups have discussed and decided. An answer can take up to a
minute, sometimes a little longer, and the call is stopped after three minutes.

```
ask({ question })
→ { answer, sources: [{ title, ref? }], unconfirmed: [{ heading, status, statements, reason? }] }
```

The same result comes back as text, for a client that shows only text. `unconfirmed` lists the sections a reviewer
could not confirm or did not review.

The question is asked by the `reso-cert ask` command of `@reso-standards/reso-certification`. When a person has
signed in with `authorize({ reso: true, email })`, the command is given that sign-in's current access token as
`CERT_API_TOKEN`, in its environment, and no other credential. Otherwise it uses the credential that command reads,
taken from the server's environment or its `--credentials` file and never from an argument:

| Credential | Variables |
|---|---|
| Bearer token for RESO's services | `CERT_API_TOKEN` |
| The credentials file downloaded from the certification site | `TOKEN_URI`, `CLIENT_ID`, `CLIENT_SECRET` |
| The key from a setup made for the older tools | `CERTIFICATION_API_KEY`, with `TOKEN_URI` |

They are tried in that order. These names have no `RESO_` prefix: they are the credential for RESO's own services,
and the `RESO_` names are the credential for a data provider's server. `RESO_ASSISTANT_ORIGIN` replaces the
Assistant's address, `https://assistant.reso.org/api`.

With no credential the tool stays listed, sends nothing and returns how to add one. The question, and anything
included in it, is sent to RESO's Assistant, so include only what the question needs. The person's data license
terms apply to any data in it.

## Scope

The `--scope` flag limits which tools are available:

| Scope | Tools |
|-------|-------|
| `all` (default) | All tools |
| `cert` | `run-compliance`, `metadata-report` |

## Authentication

The server reads its credential from its own environment. Two modes, and a complete set of client
credentials wins over a bearer token:

| Mode | Variables |
|---|---|
| Bearer token | `RESO_AUTH_TOKEN` |
| OAuth2 client credentials | `RESO_CLIENT_ID`, `RESO_CLIENT_SECRET`, `RESO_TOKEN_URI`, optional `RESO_SCOPE` |

`RESO_BASE_URL` is required alongside either, and binds the credential to one server. See
[Credentials](#credentials) for giving the server the file and [Architecture](doc/ARCHITECTURE.md)
in the User Guide for the full rules.

Two behaviors worth knowing before you debug something:

- **A partial set is refused, never completed.** Supplying a client id and a token URI without a
  secret fails by name instead of quietly falling back to a bearer token or borrowing the missing
  field from somewhere else.
- **An environment credential is never sent to an unbound host.** A call targeting an origin other
  than `RESO_BASE_URL` is refused, and the refusal names both origins and no value.

## Development

From the [`reso-tools`](https://github.com/RESOStandards/reso-tools) monorepo:

```bash
cd reso-tools/reso-mcp-server
npm install    # preinstall builds sibling deps if their dist/ is missing
npm run build
npm run dev    # Watch mode
```

### Testing Locally

```bash
# Start the reference server
cd ../reso-reference-server && docker compose up -d

# Test the MCP server
# The reference server's mock IdP accepts any client id and secret.
cat > .env <<'ENV'
RESO_BASE_URL=http://localhost:8080
RESO_CLIENT_ID=test
RESO_CLIENT_SECRET=test
RESO_TOKEN_URI=http://localhost:8080/oauth/token
ENV

echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"query","arguments":{"url":"http://localhost:8080","resource":"Property","top":3}}}' | node --env-file=.env dist/index.js
```

## Related

- [User Guide](doc/GUIDE.md) – dialogue-format walk-through with live examples
- [Architecture](doc/ARCHITECTURE.md) – how this server works, where the SDK boundary is, and why it is only 1,002 lines. Read this before building your own.
- [`reso-certification/`](../reso-certification/) – CLI and SDK for compliance testing
- [`reso-client/`](../reso-client/) – OData client SDK
- [RESO Tools MCP Server ticket](https://github.com/RESOStandards/reso-tools/issues/91)

## License

See [LICENSE](https://github.com/RESOStandards/reso-tools/blob/main/LICENSE) in the repository root.
