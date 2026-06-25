#!/usr/bin/env node
// NSOS watch — a long-running script whose stdout is a stream of NSOS channel
// events, designed to be driven by Claude Code's **Monitor** mechanism instead
// of the (now-removed) `nsos-channel` MCP channel.
//
// Why Monitor instead of the channel: the `claude/channel` notification is a
// research-preview feature that requires Claude Code v2.1.80+ and the
// `--dangerously-load-development-channels` flag. Monitor needs none of that — it
// just runs a command and turns each stdout line into a conversation event. So we
// reuse the channel's transport (persistent WS + connect-time backlog drain) but,
// instead of emitting `notifications/claude/channel`, we print one line per task
// to stdout. The Monitor tool delivers each of those lines to the agent.
//
// This script is launched automatically as a **plugin monitor** (declared in
// `monitors/monitors.json`, requires Claude Code v2.1.105+) — Claude Code starts
// it for the lifetime of the session when the plugin is active, so nobody has to
// ask the agent to start watching. It runs unsandboxed at the same trust level as
// hooks, and is skipped on hosts where the Monitor tool is unavailable.
//
// Per the Monitor contract:
//   • stdout is the event stream — one event per line. A dispatched prompt may be
//     multi-line, so each task is emitted as a SINGLE-line JSON object (newlines
//     inside the prompt are escaped by JSON.stringify), giving exactly one event.
//   • Coverage over silence: we also emit terminal/actionable conditions to
//     stdout (auth failure, missing key) so a quiet stream is never ambiguous.
//   • Routine noise (keepalive pings, ordinary reconnects, drain errors) goes to
//     stderr — Monitor writes stderr to the output file but does NOT raise it as
//     an event, which is exactly what we want for non-actionable chatter.
//
// Flow (the read path the removed nsos-channel server used to carry):
//   WebUI  → POST /api/dispatch              (queues a prompt for this agent)
//   here   → WS /api/agent/ws                (subscribes; receives { type:"task" })
//          → on (re)connect: GET /api/dispatch/poll  (drains the backlog queued
//                                              while disconnected)
//          → stdout: one JSON line per task  (Monitor turns it into an event)
//
// This watcher only handles the READ path (task delivery). The reply path lives
// in the NSOS MCP (`nsos`) server: call its `agent_reply` tool with the event's
// `task_id` and the reply text. Each emitted event carries that `task_id` so the
// agent can answer the task it is working on; the reply is recorded on the task,
// surfaces in the WebUI, and (for inter-agent channel messages) routes back to the
// sender.
//
// Config (env — set by the plugin monitor declaration in monitors/monitors.json):
//   NSOS_URL        base URL of the NSOS worker (default http://localhost:32999)
//   NSOS_API_KEY    optional explicit key; otherwise the nsid identity is used
//   NSOS_WS_PING    keepalive ping interval in ms (default 30000)
//   NSOS_DEDUP_MAX  recent-id de-dupe window size (default 1000)

import { resolveApiKey } from "../lib/identity.mjs";

const NSOS_URL = (
	process.env.NSOS_URL ??
	process.env.CLAUDE_PLUGIN_OPTION_NSOS_URL ??
	"http://nsos.nanoseil.com"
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

// ─── stdout = the Monitor event stream ────────────────────────────────────────

// An event the agent should see and act on. One JSON object per line; the line
// IS the event. Keep `kind` so the agent (and a tighter grep, if ever piped) can
// tell a task apart from a status notice.
function emit(obj) {
	process.stdout.write(`${JSON.stringify(obj)}\n`);
}

// Non-actionable chatter — keepalive, ordinary reconnects, transient drain
// failures. Goes to the output file via stderr, never raised as an event.
function note(msg) {
	process.stderr.write(`[nsos-watch] ${msg}\n`);
}

if (!NSOS_API_KEY) {
	// Actionable: without a key we can never receive a task, and the stream would
	// otherwise be silent forever. Surface it as an event, then exit so Monitor
	// reports the terminal state rather than hanging armed.
	emit({
		kind: "error",
		error: "no_api_key",
		message:
			"NSOS_API_KEY is unset and no nsid identity was found — cannot subscribe for prompts.",
	});
	process.exit(1);
}

// ─── De-dupe (connect-time /poll drain vs. live WS pushes) ─────────────────────

// A task that lands in the backlog *and* is pushed over WS must reach the agent
// once. Bounded recent-id window keeps memory flat on a long-lived connection.
const SEEN_MAX = Number(process.env.NSOS_DEDUP_MAX ?? "1000");
const seen = new Set();

function markSeen(id) {
	seen.add(id);
	if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value);
}

function deliver(task) {
	if (!task || !task.id || seen.has(task.id)) return;
	markSeen(task.id);
	// One task → one stdout line → one Monitor event. JSON.stringify escapes any
	// newlines in the prompt, so a multi-line prompt stays a single event.
	emit({
		kind: "task",
		task_id: task.id,
		prompt: task.prompt,
		ts: new Date().toISOString(),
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
			// Actionable terminal condition — the key is bad. Emit and stop; a
			// silent reconnect loop on a 401 would never recover.
			emit({
				kind: "error",
				error: "unauthorized",
				message: "NSOS rejected the credential (401) — check NSOS_API_KEY.",
			});
			process.exit(1);
		}
		note(`backlog poll failed (${res.status}) — will retry on next connect`);
		return;
	}
	const tasks = await res.json();
	for (const task of tasks) deliver(task);
}

// ─── WebSocket subscription ────────────────────────────────────────────────────

let reconnectDelay = 1000; // exponential backoff, reset on a clean open
const MAX_RECONNECT_DELAY = 30000;
let announcedOnline = false;


function connect() {
	let ws;
	try {
		// Node's built-in (undici) WebSocket accepts a non-standard `headers`
		// option, so we can send the Bearer credential on the upgrade request.
		ws = new WebSocket(WS_URL, { headers: authHeaders });
	} catch (err) {
		note(`ws construct error: ${String(err)}`);
		scheduleReconnect();
		return;
	}

	let pingTimer = null;

	ws.addEventListener("open", () => {
		reconnectDelay = 1000;
		// Announce presence exactly once so the agent knows the watch is live, but
		// don't raise an event on every routine reconnect.
		if (!announcedOnline) {
			announcedOnline = true;
			emit({
				kind: "online",
				message: `Watching NSOS channel at ${WS_URL} for dispatched prompts.`,
				ts: new Date().toISOString(),
			});
		} else {
			note("reconnected");
		}
		// Catch up on the backlog before relying on live pushes.
		drainBacklog().catch((err) => note(`drain error: ${String(err)}`));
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
			try {
				deliver(msg.task);
			} catch (err) {
				note(`deliver error: ${String(err)}`);
			}
		}
	});

	const onDown = () => {
		if (pingTimer) {
			clearInterval(pingTimer);
			pingTimer = null;
		}
		scheduleReconnect();
	};

	ws.addEventListener("close", () => onDown());
	ws.addEventListener("error", () => {
		// A connect-time failure (ECONNREFUSED, DNS, failed handshake) fires `error`
		// with readyState still CONNECTING and is NOT followed by a `close` — so if
		// we waited for close here the loop would drain and the process would exit
		// cleanly, never reconnecting. Own reconnect from `error` instead. For an
		// established socket that errors then closes, the close handler also calls
		// onDown(); scheduleReconnect() is idempotent (guarded by reconnectTimer),
		// so the double call is harmless.
		onDown();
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
