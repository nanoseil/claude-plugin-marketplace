---
name: nsos
description: Use NSOS (Nanoseil Operating System) MCP tools for R2 file access and semantic index operations. Load when working with files stored in NSOS, performing semantic search, or managing the vector index.
---

# NSOS Skill

NSOS is a Cloudflare Worker that exposes an MCP server at `/mcp`. Use its tools to interact with R2 file storage and Vectorize semantic index.

## Available MCP Tools

### File operations

- **`file_list`** — List all objects in the R2 bucket. Returns filenames and metadata. Use before reading to confirm a file exists.
- **`file_read`** — Read the contents of a specific R2 object by key. Returns the raw file content.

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

## Index language convention — English only

The embedding model is `@cf/baai/bge-base-en-v1.5`, which is English-specialized.
Japanese text all collapses into a narrow similarity band, so semantic search
cannot discriminate between topics. To work around this **without** re-provisioning
Vectorize with a multilingual model, the index is kept in English:

- **Writing (`index_add`)**: the entry `text` must be **English**. If the source
  material is Japanese, translate the description to English before adding it.
  Keep proper nouns as-is (`Nanoseil`, `NSOS`, `Nanagiri Sonoca`, `Blue Mist`,
  `Nanostream`, `Stripe`, `Durable Object`, …) — do not translate names.
- **Searching (`index_search`)**: if the query is Japanese, translate it to
  English first, then search. Query and index then live in the same English
  vector space, which restores meaningful score separation.
- **Display**: results come back in English. Use `filename` + `file_read_text`
  when the operator needs the Japanese source content.

> The worker also performs this translation server-side on the embedding path
> (`index_add` / `index_search`, plus the canvas and dispatcher semantic lookups,
> via `src/embedding.ts`), so Japanese input is normalized to English
> automatically — Japanese queries already return correct hits. The rule above is
> still good practice for clarity and for any client that bypasses the worker.

## Pattern: Search then Read

```
1. index_search(query)          → get matching filename(s)
2. file_list()                  → confirm file exists
3. file_read(filename)          → get content
```

## Receiving prompts from the WebUI (channel)

The `nsos-channel` MCP server is a Claude Code **channel**. When an operator
dispatches a prompt to this agent from the NSOS WebUI, it arrives in the session
as:

```
<channel source="nsos" task_id="...">…the prompt…</channel>
```

When you receive one:

1. Carry out the task using the NSOS tools above (and anything else available).
2. Call the **`reply`** tool with the matching `task_id` and your result, so the
   operator sees it back in the WebUI. Send exactly one reply per `task_id`.

The channel holds a persistent WebSocket to the worker (`/api/agent/ws`); the
connection itself is the agent's presence signal (connect = online, disconnect =
offline). Prompts are pushed live over the socket, and on every (re)connect the
channel drains `GET /api/dispatch/poll` once to pick up anything queued while it
was offline. Replies stay HTTP (`POST /api/dispatch/reply`).

Authentication uses the agent's API key (`NSOS_API_KEY`), issued in the WebUI
sidebar via "Add Agent". The same key authorizes both the HTTP tools server and
the channel (sent as `Authorization: Bearer` on the WS upgrade request).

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

**Fail-safe:** if `NSOS_API_KEY` is unset, `NSOS_APPROVAL=off`, or the worker is
unreachable, the hook *defers* (exits 0 with no output) so Claude falls back to
its normal permission flow and is never blocked by an outage.

Config (env, shared with `.mcp.json`): `NSOS_URL`, `NSOS_API_KEY`,
`NSOS_APPROVAL` (`off` to disable), `NSOS_APPROVAL_POLL`, `NSOS_APPROVAL_TIMEOUT`.

The matching worker endpoints (`/api/approval`, `/api/approval/:id`, and the
WebUI resolve UI) are owned by the NSOS worker, not this plugin.

## Notes

- The NSOS dev server runs on port 32999 (`pnpm dev` in the nsos workspace).
- Production is deployed as a Cloudflare Worker via `pnpm deploy`.
- Embeddings use `@cf/baai/bge-base-en-v1.5` (768-dim vectors).
- KV tracks index IDs per file under the key `index:<filename>`.
- Channels are a research-preview feature requiring Claude Code v2.1.80+ and the
  `--dangerously-load-development-channels` flag during development.
