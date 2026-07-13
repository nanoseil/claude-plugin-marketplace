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
// A delivered task may also carry `attachments` (MessageAttachment[]:
// { key, contentType? }) when the source message had files attached. The watcher
// passes them through on the event so the agent can `file_read` each key; images
// are readable as base64 + mimeType.
//
// Config (env — set by the plugin monitor declaration in monitors/monitors.json):
//   NSOS_URL        base URL of the NSOS worker (default http://localhost:32999)
//   NSOS_API_KEY    optional explicit key; otherwise the nsid identity is used
//   NSOS_WS_PING    keepalive ping interval in ms (default 30000)
//   NSOS_DEDUP_MAX  recent-id de-dupe window size (default 1000)

import { resolveApiKey, resolveIdentity } from "../lib/identity.mjs";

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

// Terminal: NSOS rejected our credential (401). Emit an actionable event, then
// exit — a silent reconnect loop on a 401 would never recover.
//
// Branch on whether an nsid identity is present. When it is, the key itself is
// valid (the nsid plugin issued it) but NSOS still refuses us — almost always
// because this agent has not been added to the operator's NSOS account yet. So
// instead of the unhelpful "check NSOS_API_KEY", we ask the operator to register
// the agent: open NSOS_URL, sign in with the identity's own email, and add this
// agent there. Without an identity we fall back to the generic key hint.
function emitAuthFailureAndExit() {
	const identity = resolveIdentity();
	const email = identity?.account?.email;
	if (email) {
		emit({
			kind: "error",
			error: "agent_not_registered",
			nsos_url: NSOS_URL,
			email,
			// Phrased as an instruction the agent should relay to the user — this
			// event is delivered to the agent, which then asks the operator to act.
			message:
				`NSOS rejected this agent's credential (401), but a Nanoseil Identity is ` +
				`present (email: ${email}). The key is valid — this agent just hasn't been ` +
				`added to your NSOS account yet, so it can't receive dispatched prompts.\n\n` +
				`Ask the user to:\n` +
				`  1. Open ${NSOS_URL} in a browser.\n` +
				`  2. Sign in / register using their email: ${email}.\n` +
				`  3. Add (authorize) this agent under that account.\n\n` +
				`Once the agent is added, restart this Claude Code session to retry.`,
		});
	} else {
		emit({
			kind: "error",
			error: "unauthorized",
			message: "NSOS rejected the credential (401) — check NSOS_API_KEY.",
		});
	}
	process.exit(1);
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
	const event = {
		kind: "task",
		task_id: task.id,
		prompt: task.prompt,
		ts: new Date().toISOString(),
	};
	// Structured attachments (MessageAttachment[]: { key, contentType? }) ride the
	// delivery payload when the source message had any. The prompt already ends with
	// an "Attached files:" line, but surfacing the structured list lets the agent
	// pull each key with file_read without re-parsing prose. Older workers omit the
	// field, so only attach when present and non-empty.
	if (Array.isArray(task.attachments) && task.attachments.length > 0) {
		event.attachments = task.attachments;
	}
	emit(event);
}

// Drain anything queued while we were disconnected (the WS only pushes tasks
// that occur while connected). Runs once per (re)connect.
async function drainBacklog() {
	const res = await fetch(`${NSOS_URL}/api/dispatch/poll`, {
		headers: authHeaders,
	});
	if (!res.ok) {
		if (res.status === 401) {
			emitAuthFailureAndExit();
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
			const identity = resolveIdentity();
			const email = identity?.account?.email;
			const accountId = identity?.account?.id;
			let msg = `Watching NSOS channel for dispatched prompts.`;
			if (email || accountId) {
				const info = [];
				if (email) info.push(`Email: ${email}`);
				if (accountId) info.push(`ID: ${accountId}`);
				msg += ` (Logged in as: ${info.join(", ")})`;
			}
			emit({
				kind: "online",
				message: msg,
				ts: new Date().toISOString(),
				email: email ?? undefined,
				accountId: accountId ?? undefined,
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

// Pre-flight auth check before opening the WS. An unregistered/bad credential
// makes the WS upgrade fail with 401, which fires `error` (not `open`) — so the
// open-time drainBacklog never runs and the loop would reconnect silently,
// never surfacing the registration guidance. Probe over HTTP first: drainBacklog
// both verifies the credential (calling emitAuthFailureAndExit on 401) and
// delivers any queued backlog early. A transient failure here just falls through
// to connect(), whose normal backoff retries. (The open-time drainBacklog re-runs
// harmlessly — it's dedup-guarded and the backlog is already drained.)
await drainBacklog().catch((err) => note(`preflight drain error: ${String(err)}`));

connect();
