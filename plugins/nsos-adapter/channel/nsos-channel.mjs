#!/usr/bin/env node
// NSOS Channel — a Claude Code channel that pushes prompts dispatched from the
// NSOS WebUI into this Claude Code session, and exposes a `reply` tool so Claude
// can send results back.
//
// Transport: a persistent WebSocket to the NSOS worker (Durable Object + WS
// Hibernation on the server). The connection itself is the agent's presence
// signal — connect = online, disconnect = offline (the server re-stamps presence
// on an alarm and flips us offline when the socket drops).
//
// Flow:
//   WebUI  → POST /api/dispatch              (queues a prompt for this agent)
//   here   → WS /api/agent/ws                (subscribes; receives { type:"task" })
//          → on (re)connect: GET /api/dispatch/poll  (drains the backlog queued
//                                              while we were disconnected)
//          → notifications/claude/channel    (pushes prompt into the session)
//   Claude → reply tool → POST /api/dispatch/reply    (result back to the WebUI)
//
// Why a one-shot /poll on connect: WS only pushes tasks that occur *while
// connected*. Anything queued during a disconnect is drained once on (re)connect
// before we rely on the live subscription (same idea as the WebUI's epoch
// catch-up). Reads move to WS; writes (reply) stay HTTP. Tasks are de-duplicated
// by id so a task seen via both the drain and a WS push is delivered once.
//
// Keepalive: we send a "ping" text frame every ~30s; the server answers "pong"
// without waking its handler — we ignore it.
//
// Auth: the NSOS credential is the Nanoseil Identity key issued by the nsid
// plugin (resolved at runtime via lib/identity.mjs from the shared identity
// store), or an explicit NSOS_API_KEY / user_config override.
//
// Config (env, set via the plugin's .mcp.json):
//   NSOS_URL            base URL of the NSOS worker (default http://localhost:32999)
//   NSOS_API_KEY        optional explicit key; otherwise the nsid identity is used
//   NSOS_WS_PING        keepalive ping interval in ms (default 30000)

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	CallToolRequestSchema,
	ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { resolveApiKey } from "../lib/identity.mjs";

const NSOS_URL = (
	process.env.NSOS_URL ??
	process.env.CLAUDE_PLUGIN_OPTION_NSOS_URL ??
	"http://localhost:32999"
).replace(/\/$/, "");
// The agent's NSOS credential: the Nanoseil Identity key issued by the nsid
// plugin (or an explicit NSOS_API_KEY override). Resolved at runtime so the key
// never has to be wired through static config.
const NSOS_API_KEY = resolveApiKey();
const PING_INTERVAL = Number(process.env.NSOS_WS_PING ?? "30000");
// http(s)://host → ws(s)://host/api/agent/ws
const WS_URL = `${NSOS_URL.replace(/^http/, "ws")}/api/agent/ws`;

const authHeaders = {
	Authorization: `Bearer ${NSOS_API_KEY}`,
};

const mcp = new Server(
	{ name: "nsos", version: "0.1.0" },
	{
		capabilities: {
			// Registers the channel notification listener in Claude Code.
			experimental: { "claude/channel": {} },
			// Enables the reply tool below.
			tools: {},
		},
		instructions:
			'Prompts dispatched from the NSOS WebUI arrive as <channel source="nsos" task_id="...">. ' +
			"Each is a task for you to carry out using the NSOS tools (file_list, file_read, index_search, etc.) and anything else available. " +
			"When you finish a task, call the `reply` tool with the matching task_id and your result so the WebUI operator sees it. " +
			"Send exactly one reply per task_id.",
	},
);

// ─── Reply tool ───────────────────────────────────────────────────────────────

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
	tools: [
		{
			name: "reply",
			description:
				"Send a result back to the NSOS WebUI for a dispatched prompt. " +
				"Pass the task_id from the <channel> tag that delivered the prompt.",
			inputSchema: {
				type: "object",
				properties: {
					task_id: {
						type: "string",
						description: "The task_id attribute from the <channel> tag",
					},
					text: {
						type: "string",
						description: "The reply / result to show the operator",
					},
				},
				required: ["task_id", "text"],
			},
		},
	],
}));

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
	if (req.params.name !== "reply") {
		throw new Error(`unknown tool: ${req.params.name}`);
	}
	const { task_id, text } = req.params.arguments ?? {};
	const res = await fetch(`${NSOS_URL}/api/dispatch/reply`, {
		method: "POST",
		headers: { ...authHeaders, "Content-Type": "application/json" },
		body: JSON.stringify({ taskId: task_id, text }),
	});
	if (!res.ok) {
		const body = await res.text().catch(() => "");
		return {
			content: [
				{ type: "text", text: `Failed to send reply (${res.status}): ${body}` },
			],
			isError: true,
		};
	}
	return { content: [{ type: "text", text: "Reply sent to NSOS." }] };
});

// ─── Connect over stdio (Claude Code spawns this process) ─────────────────────

await mcp.connect(new StdioServerTransport());

if (!NSOS_API_KEY) {
	process.stderr.write(
		"[nsos-channel] NSOS_API_KEY is not set — cannot subscribe for prompts.\n",
	);
}

// ─── Task delivery ────────────────────────────────────────────────────────────

// De-dupe across the connect-time /poll drain and live WS pushes: a task that
// lands in the backlog *and* is pushed over WS must reach the session once.
//
// Bounded recent-id window so a long-lived connection's memory stays flat. The
// only collision we guard against is a drain overlapping near-simultaneous live
// pushes, so a window far larger than that overlap is ample; once the cap is hit
// the oldest id is evicted (a Set preserves insertion order).
const SEEN_MAX = Number(process.env.NSOS_DEDUP_MAX ?? "1000");
const seen = new Set();

function markSeen(id) {
	seen.add(id);
	if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value);
}

async function deliver(task) {
	if (!task || !task.id || seen.has(task.id)) return;
	markSeen(task.id);
	await mcp.notification({
		method: "notifications/claude/channel",
		params: {
			content: task.prompt,
			meta: { task_id: task.id },
		},
	});
}

// Drain anything queued while we were disconnected (the WS only pushes tasks
// that occur while connected). Runs once per (re)connect.
async function drainBacklog() {
	const res = await fetch(`${NSOS_URL}/api/dispatch/poll`, {
		headers: authHeaders,
	});
	if (!res.ok) {
		if (res.status === 401) {
			process.stderr.write("[nsos-channel] unauthorized — check NSOS_API_KEY.\n");
		}
		return;
	}
	const tasks = await res.json();
	for (const task of tasks) await deliver(task);
}

// ─── WebSocket subscription ───────────────────────────────────────────────────

let reconnectDelay = 1000; // exponential backoff, reset on a clean open
const MAX_RECONNECT_DELAY = 30000;

function connect() {
	if (!NSOS_API_KEY) return;

	let ws;
	try {
		// Node's built-in (undici) WebSocket accepts a non-standard `headers`
		// option, so we can send the Bearer credential on the upgrade request.
		ws = new WebSocket(WS_URL, { headers: authHeaders });
	} catch (err) {
		process.stderr.write(`[nsos-channel] ws construct error: ${String(err)}\n`);
		scheduleReconnect();
		return;
	}

	let pingTimer = null;

	ws.addEventListener("open", () => {
		reconnectDelay = 1000;
		// Catch up on the backlog before relying on live pushes.
		drainBacklog().catch((err) =>
			process.stderr.write(`[nsos-channel] drain error: ${String(err)}\n`),
		);
		pingTimer = setInterval(() => {
			try {
				ws.send("ping");
			} catch {
				/* socket closing — the close handler will reconnect */
			}
		}, PING_INTERVAL);
	});

	ws.addEventListener("message", (ev) => {
		const data = typeof ev.data === "string" ? ev.data : "";
		if (data === "pong") return; // keepalive ack — ignore
		let msg;
		try {
			msg = JSON.parse(data);
		} catch {
			return; // non-JSON frame we don't understand
		}
		// HubAgentEvent (src/types.ts). We consume "task"; approval resolutions
		// are handled out-of-band by the approval hook over HTTP, so ignore them.
		if (msg && msg.type === "task") {
			deliver(msg.task).catch((err) =>
				process.stderr.write(`[nsos-channel] deliver error: ${String(err)}\n`),
			);
		}
	});

	const onDown = (label) => {
		if (pingTimer) {
			clearInterval(pingTimer);
			pingTimer = null;
		}
		scheduleReconnect(label);
	};

	ws.addEventListener("close", () => onDown("closed"));
	ws.addEventListener("error", () => {
		// `error` is followed by `close`; guard against double-scheduling by
		// letting the close handler own reconnect when it fires. If the socket is
		// already closed (construction-time failure path), reconnect here.
		if (ws.readyState === WebSocket.CLOSED) onDown("error");
	});
}

let reconnectTimer = null;
function scheduleReconnect() {
	if (reconnectTimer) return; // a reconnect is already pending
	const delay = reconnectDelay;
	reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
	reconnectTimer = setTimeout(() => {
		reconnectTimer = null;
		connect();
	}, delay);
}

connect();
