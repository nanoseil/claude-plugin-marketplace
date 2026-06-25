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

## Receiving prompts from the WebUI

Prompts dispatched to this agent from the NSOS WebUI are delivered by the
**plugin monitor** described in *Receiving prompts (plugin monitor)* below. (The
earlier Claude Code **channel** — the `nsos-channel` MCP server — has been
removed; the monitor replaces it and needs no research-preview flag.)

Authentication uses the agent's API key (`NSOS_API_KEY`), issued in the WebUI
sidebar via "Add Agent", resolved at runtime from the nsid identity
(`lib/identity.mjs`). The same key authorizes the HTTP tools server (the `nsos`
MCP proxy) and the monitor's WS subscription.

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

## Receiving prompts (plugin monitor)

Dispatched prompts are delivered through a **plugin monitor** (requires Claude
Code v2.1.105+), backed by `monitor/nsos-watch.mjs`. It holds a persistent WS to
the worker (`/api/agent/ws`) and, on every (re)connect, drains
`GET /api/dispatch/poll` once to pick up anything queued while offline — then,
instead of a `claude/channel` notification, prints **one JSON line per task to
stdout**, which the monitor mechanism turns into a conversation event. (This
replaces the removed `nsos-channel` channel, which needed Claude Code v2.1.80+
and the research-preview `--dangerously-load-development-channels` flag.)

The monitor is declared in `monitors/monitors.json` (name `nsos-channel`,
`when: "always"`), so Claude Code starts it automatically for the lifetime of
the session whenever the plugin is active — no need to ask the agent to start
watching. It runs unsandboxed at the same trust level as hooks and is skipped on
hosts where the Monitor mechanism is unavailable. The declaration passes
`NSOS_URL` from `user_config`; the API key is resolved at runtime from the nsid
identity (`lib/identity.mjs`).

- Events the watcher emits (each is one stdout line):
  - `{"kind":"online", …}` — once, when the WS connects.
  - `{"kind":"task","task_id":"…","prompt":"…"}` — per dispatched prompt. The
    prompt is JSON-escaped, so a multi-line prompt is still a single event.
  - `{"kind":"error","error":"unauthorized|no_api_key", …}` — actionable; the
    watcher then exits (a silent reconnect loop on a bad key never recovers).

Keepalive pings, ordinary reconnects, and transient drain failures go to stderr
(Monitor records them in the output file but does **not** raise them as events).

On a `task` event, carry it out and send the result back keyed by its `task_id`.

> **Reply path — in transition.** Replies used to go through the `nsos-channel`
> MCP `reply` tool (`POST /api/dispatch/reply`); that server has been removed and
> reply is being folded into the **NSOS MCP** (the `nsos` server). Until that
> tool lands, delivery is effectively read-only — note the `task_id` so a reply
> can be sent once the NSOS-side tool is available.

## Notes

- The NSOS dev server runs on port 32999 (`pnpm dev` in the nsos workspace).
- Production is deployed as a Cloudflare Worker via `pnpm deploy`.
- Embeddings use `@cf/baai/bge-base-en-v1.5` (768-dim vectors).
- KV tracks index IDs per file under the key `index:<filename>`.
- Channels are a research-preview feature requiring Claude Code v2.1.80+ and the
  `--dangerously-load-development-channels` flag during development.
