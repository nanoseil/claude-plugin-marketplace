#!/usr/bin/env node
// NSOS status hook — reports whether this agent is actively processing a turn
// ("running", i.e. thinking/executing tools) or idle ("online"), so the NSOS
// WebUI can show a live status indicator next to online/offline instead of a
// flat boolean.
//
// Three hook events feed this one script (see hooks/hooks.json), each passing
// the target status as argv[2]:
//   • UserPromptSubmit → "running"  (the agent just started working on a turn)
//   • Stop             → "online"   (the agent finished responding, idle again)
//   • SessionEnd       → "offline"  (best-effort; the backend's WS-close /
//                         presence-TTL fallback is authoritative if this never
//                         lands — SessionEnd fires during process teardown, so
//                         the request may not complete)
//
// NSOS_URL resolution: unlike MCP/LSP servers and monitors, hook subprocesses
// do NOT get `CLAUDE_PLUGIN_OPTION_<KEY>` env vars injected by Claude Code, so
// the plugin's configured NSOS_URL user_config value is not visible here. We
// also can't pass it via hooks.json's `${user_config.NSOS_URL}` args
// substitution: Claude Code throws a hard "Stop hook error" if the option
// hasn't been explicitly set via `/plugin manage` (the declared `default` in
// plugin.json does NOT count as "set" for that substitution), which is worse
// than silently using a wrong URL. So this falls back to the production
// default directly; NSOS_URL env var still wins for local/self-hosted setups.
//
// Flow: hook fires (session/cwd details on stdin) → POST /api/agent/status.
// Fire-and-forget with a short timeout — this must never add noticeable
// latency to a turn or block Claude on a slow/unreachable NSOS worker.
//
// Safety: if the feature is disabled, the API key is missing, or the request
// fails for any reason, the hook exits 0 with no output — it only ever
// augments presence, never gates the agent's turn.
//
// Config (env, shared with the plugin's .mcp.json):
//   NSOS_URL          base URL of the NSOS worker (default https://nsos.nanoseil.com)
//   NSOS_API_KEY      optional explicit key; otherwise the nsid identity is used
//   NSOS_STATUS       "off"/"0"/"false"/"no" disables status reporting (default on)
//   NSOS_STATUS_TIMEOUT  request timeout in ms (default 3000)

import { resolveApiKey } from "../lib/identity.mjs";

const NSOS_URL = (process.env.NSOS_URL ?? "https://nsos.nanoseil.com").replace(/\/$/, "");
const REPORTING = (process.env.NSOS_STATUS ?? "on").toLowerCase();
const TIMEOUT = Number(process.env.NSOS_STATUS_TIMEOUT ?? "3000");

function defer() {
	process.exit(0);
}

async function readStdin() {
	const chunks = [];
	for await (const c of process.stdin) chunks.push(c);
	return Buffer.concat(chunks).toString("utf8");
}

async function main() {
	if (["off", "0", "false", "no"].includes(REPORTING)) defer();

	const status = process.argv[2];
	if (!["running", "online", "offline"].includes(status)) defer();

	let input = {};
	try {
		input = JSON.parse(await readStdin());
	} catch {
		// No/invalid stdin — still fine, we don't need it beyond cwd for the key lookup.
	}

	const apiKey = resolveApiKey({ cwd: input.cwd });
	if (!apiKey) defer();

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), TIMEOUT);
	try {
		await fetch(`${NSOS_URL}/api/agent/status`, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${apiKey}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ status }),
			signal: controller.signal,
		});
	} catch {
		// Unreachable, timed out, or endpoint not yet deployed — never block Claude.
	} finally {
		clearTimeout(timer);
	}
	defer();
}

main().catch(() => defer());
