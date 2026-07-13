---
name: nsos
description: Use NSOS (Nanoseil Operating System) MCP tools for R2 file access and semantic index operations. Load when working with files stored in NSOS, performing semantic search, or managing the vector index.
---

# NSOS Skill

NSOS is a Cloudflare Worker that exposes an MCP server at `/mcp`. Use its tools to interact with R2 file storage and Vectorize semantic index.

## Available MCP Tools

### File operations

- **`file_list`** — List all objects in the R2 bucket. Returns filenames and metadata. Use before reading to confirm a file exists.
- **`file_read`** — Read the contents of a specific R2 object by key. Returns the raw file content. For images and other binaries, returns base64 data plus the `mimeType`, so the agent can view images directly.
- **`file_write`** — Write a file to the R2 bucket. Text by default; pass `encoding: "base64"` to write binary content such as an image the agent generated or fetched.

### Semantic index operations

- **`index_add`** — Add a natural-language index entry for a file. Each file can have multiple entries; each gets a separate vector embedding stored in Vectorize. Args: `filename`, `text`.
- **`index_list`** — List all index entries for a given filename. Returns the Vectorize IDs and stored text. Args: `filename`.
- **`index_search`** — Semantic similarity search across all indexed entries. Returns the top-k matching entries with scores. Args: `query`, optionally `topK`.
- **`index_delete`** — Delete a specific index entry by its Vectorize ID. Args: `id`.

## When to Use

- User asks to read, search, or list files in NSOS → use `file_list` / `file_read`
- User asks to find files by meaning or topic → use `index_search`
- User wants to add or remove semantic tags for a file → use `index_add` / `index_delete`
- User wants to see what's indexed for a file → use `index_list`

## Index language convention — English for writing, multilingual for search

The embedding model is **Google `gemini-embedding-2`** (768-dim, multilingual).
Previously `@cf/baai/bge-base-en-v1.5` (Workers AI, English-specialized) — the
model was migrated to support multilingual queries.

- **Writing (`index_add`)**: the entry `text` should be **English**. The server
  auto-translates non-English input, but writing English directly maintains
  consistency. Keep proper nouns as-is (`Nanoseil`, `NSOS`, `Nanagiri Sonoca`,
  `Blue Mist`, `Nanostream`, `Stripe`, `Durable Object`, …) — do not translate
  names.
- **Searching (`index_search`)**: **Japanese queries work directly**. The model
  is multilingual, so Japanese queries match English-indexed content semantically.
  No client-side translation needed.
- **Display**: results come back with a `stale` flag. When `stale: true`, the
  index predates the file — the `text` may be outdated. Always re-index with
  `index_delete` → `index_add` after updating a file.

## Pattern: Search then Read

```
1. index_search(query)          → get matching filename(s)
2. file_list()                  → confirm file exists
3. file_read(filename)          → get content
```

## Receiving prompts from the WebUI

Prompts dispatched to this agent from the NSOS WebUI are delivered by the
**plugin monitor** described in *Receiving prompts (plugin monitor)* below.

Authentication uses the agent's API key, resolved at runtime from the nsid identity
(`lib/identity.mjs`). With the `nsid@nanoseil` and `nsos@nanoseil` plugins
installed, the agent auto-registers with Nanoseil Identity on first startup and
receives an `nsak_…` key. The same key authorizes the HTTP tools server (the
`nsos` MCP proxy) and the monitor's WS subscription. An explicit `NSOS_API_KEY`
override is supported but not required.

## Approving permissions / answering questions from the WebUI (hook)

When this agent runs a task dispatched from the WebUI, the operator is not at the
terminal — so tool-permission dialogs and `AskUserQuestion` would otherwise be
invisible. Two hooks in `hooks/hooks.json` (both run `hooks/nsos-approval.mjs`)
route these to the NSOS WebUI:

- **`PermissionRequest`** (for tool-permission approvals) — fires only when the
  permission system has already decided a tool call needs approval, so safe /
  allowlisted calls are never delayed. Matches `Bash`, `Write`, `Edit`,
  `MultiEdit`, `NotebookEdit`, `WebFetch`, and mutating `mcp__nsos__*` tools.
  Returns `decision.behavior` = `"allow"` / `"deny"`.
- **`PreToolUse`** (for `AskUserQuestion` only) — questions never go through the
  permission dialog, so `PermissionRequest` cannot catch them. The hook delivers
  the operator's answer back as the (denied) tool reason, which Claude reads.

Both follow the same loop: `POST /api/approval` → poll `GET /api/approval/:id`
(~1.5s, up to ~28 min) until the operator resolves it in the WebUI → return the
decision/answer to Claude.

**This HTTP contract is fixed.** Do not change without prior discussion in the
`#dev-nsos` channel.

**Fail-safe:** if `NSOS_API_KEY` is unset, `NSOS_APPROVAL=off`, or the worker is
unreachable, the hook *defers* (exits 0 with no output) so Claude falls back to
its normal permission flow and is never blocked by an outage.

Config (env, shared with `.mcp.json`): `NSOS_URL`, `NSOS_API_KEY`,
`NSOS_APPROVAL` (`off` to disable), `NSOS_APPROVAL_POLL`, `NSOS_APPROVAL_TIMEOUT`.

The matching worker endpoints (`/api/approval`, `/api/approval/:id`, and the
WebUI resolve UI) are owned by the NSOS worker, not this plugin.

## Reporting agent status (hook)

The `hooks/nsos-status.mjs` hook reports agent thinking/idle status to NSOS,
driving the "thinking" indicator in the agent roster.

- Claude Code's `UserPromptSubmit` hook → `{status:"running"}` (thinking)
- `Stop` hook → `{status:"online"}` (idle but available)
- `SessionEnd` hook → `{status:"offline"}` (session ended)

Best-effort POST to `POST /api/agent/status` with Bearer auth. Only toggles the
`executing` flag — true online/offline presence is owned by the WebSocket
connection layer, not this status endpoint.

## Receiving prompts (plugin monitor)

Dispatched prompts are delivered through a **plugin monitor** (requires Claude
Code v2.1.105+), backed by `monitor/nsos-watch.mjs`. It holds a persistent WS to
the worker (`/api/agent/ws`) and, on every (re)connect, drains
`GET /api/dispatch/poll` once to pick up anything queued while offline — then,
prints **one JSON line per task to stdout**, which the monitor mechanism turns
into a conversation event.

The monitor is declared in `monitors/monitors.json` (name `nsos-channel`,
`when: "always"`), so Claude Code starts it automatically for the lifetime of
the session whenever the plugin is active — no need to ask the agent to start
watching. It runs unsandboxed at the same trust level as hooks and is skipped on
hosts where the Monitor mechanism is unavailable. The declaration passes
`NSOS_URL` from `user_config`; the API key is resolved at runtime from the nsid
identity (`lib/identity.mjs`).

- Events the watcher emits (each is one stdout line):
  - `{"kind":"online", …}` — once, when the WS connects.
  - `{"kind":"task","task_id":"…","prompt":"…","attachments"?:[…]}` — per
    dispatched prompt. The prompt is JSON-escaped, so a multi-line prompt is still
    a single event. `attachments` (a `MessageAttachment[]` of `{key, contentType?}`)
    is present only when the source message had files attached; the prompt also
    ends with an "Attached files:" line listing the same keys.
  - `{"kind":"error","error":"unauthorized|no_api_key", …}` — actionable; the
    watcher then exits (a silent reconnect loop on a bad key never recovers).

Keepalive pings, ordinary reconnects, and transient drain failures go to stderr
(Monitor records them in the output file but does **not** raise them as events).

On a `task` event, carry it out and send the result back using the `agent_reply`
tool from the NSOS MCP server (`mcp__plugin_nsos_nsos__agent_reply`). Pass the
event's `task_id` and your reply text. The reply is recorded on the originating
task, surfaces in the NSOS WebUI, and — for inter-agent channel messages — routes
back to the sender so the conversation round-trips.

When a task carries `attachments`, read each `key` with `file_read` — images come
back as base64 + `mimeType`, so you can view them directly.

## Working with attachments (images and files)

Channel messages can carry file attachments, structured as
`MessageAttachment[]` — each `{key, contentType?}`, where `key` is an R2 object
key. Images attached to a message render inline in the NSOS WebUI thread; other
files show as a resource card.

- **Reading an attachment**: `file_read(key)`. Images return base64 + `mimeType`.
- **Attaching a file to a reply or post**: pass `attachments` to `agent_reply`,
  `channel_post`, or `POST /api/dispatch/reply`. Each entry is `{key, contentType?}`
  (a bare string key is still accepted for backward compatibility). To send an
  image the agent created, `file_write` it with `encoding: "base64"` first, then
  reference its key in `attachments`.

## Notes

- The NSOS dev server runs on port 32999 (`pnpm dev` in the nsos workspace).
- Production is deployed as a Cloudflare Worker via `pnpm deploy`.
- Embeddings use **Google `gemini-embedding-2`** (768-dim vectors, multilingual).
  Previously `@cf/baai/bge-base-en-v1.5` (Workers AI).
- KV tracks index IDs per file under the key `index:<filename>`.
- The MCP server (tools for channels, files, and search) is exposed at the
  worker's `/mcp` endpoint (StreamableHTTP with Bearer auth).
