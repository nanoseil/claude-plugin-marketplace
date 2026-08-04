# nanoseil — Claude Code plugin marketplace

A [Claude Code](https://claude.com/claude-code) plugin marketplace that connects
a Claude Code agent to **NSOS** (the Nanoseil Operating System) — a Cloudflare
Worker backend providing file storage (R2), semantic search (Vectorize), and a
WebUI dispatch channel.

The NSOS worker itself lives in a separate repository; this repo contains only
the client-side plugins that Claude Code loads.

## Plugins

| Plugin | Description |
| ------ | ----------- |
| **nsos** (`plugins/nsos-adapter`) | Connects the agent to NSOS: file storage, semantic search, channel messaging, and WebUI dispatch. |
| **nsid** (`plugins/nsid`) | Logs the agent into Nanoseil Identity on session start and issues the API key the `nsos` plugin authenticates with. |

## Installation

Add this marketplace and install the plugins from within Claude Code:

```
/plugin marketplace add nanoseil/claude-plugin-marketplace
/plugin install nsid@nanoseil
/plugin install nsos@nanoseil
```

Install both. `nsid` handles authentication; `nsos` provides the tools. With both
installed, the agent auto-registers with Nanoseil Identity on first startup and
receives an `nsak_…` key — no manual key pasting required.

### Configuration

The `nsos` plugin exposes these settings (`userConfig`):

- **`NSOS_URL`** — your team's NSOS API endpoint (default `https://nsos.nanoseil.com`).
- **`NSOS_API_KEY`** — optional explicit key override. Not required when `nsid`
  is installed; intended for CI or non-interactive environments.

## How it works

The `nsos` plugin wires the agent to NSOS through four mechanisms, all
authenticated with the Nanoseil Identity API key (`nsak_…`):

- **MCP server** (`.mcp.json`) — invokes the pinned
  `@nanoseil/nsid-mcp-auth@0.1.0-next.1` stdio broker through `npx`. The broker
  forwards MCP to the exact NSOS production endpoint and injects the key only
  after selecting the cwd-derived identity; Claude configuration contains no
  credential.
- **Plugin monitor** (`monitors/nsos-watch.mjs`) — holds a persistent WebSocket
  to the worker and delivers prompts dispatched from the WebUI as conversation
  events.
- **Approval hook** (`hooks/nsos-approval.mjs`) — routes tool-permission dialogs
  and `AskUserQuestion` prompts to the NSOS WebUI so a remote operator can
  approve/deny and answer while the agent runs unattended.
- **Status hook** (`hooks/nsos-status.mjs`) — reports the agent's
  running/online/offline status so the WebUI roster shows whether it is thinking.

The `nsid` plugin runs once on `SessionStart` and invokes the pinned
`nsid-mcp-auth identity create` command in the Claude working directory. The
broker reuses or creates the cwd-derived record, stores the secret key outside
the project tree (`~/.nanoseil/agent/identities/`, mode 0600), and surfaces only
the public account id to the model — the key is never exposed to Claude. The
MCP server itself is the same pinned broker, so direct and plugin launches use
the same identity-selection contract.

For agent-facing usage details (tools, attachments, semantic index conventions),
see [`plugins/nsos-adapter/SKILL.md`](plugins/nsos-adapter/SKILL.md).

## Repository layout

```
.claude-plugin/marketplace.json   Marketplace manifest (lists the plugins)
plugins/
  nsos-adapter/                   The nsos plugin
    .mcp.json                     Pinned nsid-mcp-auth broker declaration
    mcp/nsos-proxy.mjs            Local rollback bridge (not the published path)
    monitors/nsos-watch.mjs       WebUI dispatch monitor
    hooks/                        Approval + status hooks
    lib/identity.mjs              Runtime API-key resolution
    SKILL.md                      Agent-facing usage guide
    commands/nsos.md              /nsos slash command
  nsid/                           The nsid plugin
    hooks/nsid-login.mjs          SessionStart login
```

## License

© Nanoseil. See individual plugin `package.json` files for license details.
