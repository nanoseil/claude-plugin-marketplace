#!/usr/bin/env node
// NSOS approval hook — routes Claude Code permission approvals and
// AskUserQuestion prompts to the NSOS WebUI, so an operator driving this agent
// from the WebUI (not the terminal) can approve/deny tool calls and answer
// questions.
//
// Two hook events feed this one script (see hooks/hooks.json):
//   • PermissionRequest — fires only when the permission system has decided a
//     tool call needs approval. Used for tool-permission approvals. Output uses
//     the PermissionRequest schema: decision.behavior = "allow" | "deny".
//   • PreToolUse (AskUserQuestion only) — AskUserQuestion never goes through the
//     permission dialog, so PermissionRequest cannot intercept it. We catch it
//     in PreToolUse and deliver the operator's answer back as the deny reason
//     (a hook cannot inject a tool result).
//
// Flow (both events):
//   hook fires (tool details on stdin)
//     → POST /api/approval            (creates a pending request for this agent)
//     → poll GET /api/approval/:id    until the operator resolves it in the WebUI
//     → print hookSpecificOutput      (decision — or the answer, for a question)
//
// Safety: if the feature is disabled, the API key is missing, or the NSOS
// worker is unreachable, the hook DEFERS (exits 0 with no output) so Claude
// falls back to its normal flow and is never blocked by an outage.
//
// Config (env, shared with the plugin's .mcp.json):
//   NSOS_URL               base URL of the NSOS worker (default http://localhost:32999)
//   NSOS_API_KEY           optional explicit key; otherwise the nsid identity is used
//   NSOS_APPROVAL          "off"/"0"/"false"/"no" disables routing (default on)
//   NSOS_APPROVAL_POLL     poll interval in ms (default 1500)
//   NSOS_APPROVAL_TIMEOUT  give-up timeout in ms (default 1680000 ≈ 28 min)

import { resolveApiKey } from "../lib/identity.mjs";

// Hook subprocesses do NOT get `CLAUDE_PLUGIN_OPTION_<KEY>` env vars injected
// (unlike MCP/LSP servers and monitors), and hooks.json's `${user_config.*}`
// args substitution throws a hard "Stop hook error" unless the option was
// explicitly set via `/plugin manage` (the plugin.json `default` doesn't
// count) — worse than silently defaulting. So this falls back to the
// production URL directly; NSOS_URL env var still wins for local/self-hosted
// setups.
const NSOS_URL = (process.env.NSOS_URL ?? "https://nsos.nanoseil.com").replace(/\/$/, "");
const APPROVAL = (process.env.NSOS_APPROVAL ?? "on").toLowerCase();
const POLL = Number(process.env.NSOS_APPROVAL_POLL ?? "1500");
const TIMEOUT = Number(process.env.NSOS_APPROVAL_TIMEOUT ?? String(28 * 60 * 1000));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Defer to Claude Code's normal flow: exit cleanly with no JSON.
function defer() {
	process.exit(0);
}

// Emit a hookSpecificOutput payload and exit.
function emit(payload) {
	process.stdout.write(JSON.stringify({ hookSpecificOutput: payload }));
	process.exit(0);
}

// PermissionRequest decision (tool-permission approvals).
function decidePermission(behavior) {
	emit({ hookEventName: "PermissionRequest", decision: { behavior } });
}

// PreToolUse decision (AskUserQuestion answers). A hook cannot inject a tool
// result, so we deny and carry the operator's answer in the reason.
function answerQuestion(reason) {
	emit({
		hookEventName: "PreToolUse",
		permissionDecision: "deny",
		permissionDecisionReason: reason,
	});
}

async function readStdin() {
	const chunks = [];
	for await (const c of process.stdin) chunks.push(c);
	return Buffer.concat(chunks).toString("utf8");
}

function summarize(tool, inp) {
	if (tool === "Bash") return `Run: ${inp.command ?? ""}`;
	if (tool === "Write") return `Write file: ${inp.file_path ?? ""}`;
	if (tool === "Edit" || tool === "MultiEdit")
		return `Edit file: ${inp.file_path ?? ""}`;
	if (tool === "WebFetch") return `Fetch URL: ${inp.url ?? ""}`;
	if (tool === "AskUserQuestion")
		return `Question: ${inp.questions?.[0]?.question ?? ""}`;
	if (tool.startsWith("mcp__nsos__")) return `${tool}: ${JSON.stringify(inp)}`;
	return tool;
}

async function main() {
	// Disabled → never block Claude.
	if (["off", "0", "false", "no"].includes(APPROVAL)) defer();

	let input;
	try {
		input = JSON.parse(await readStdin());
	} catch {
		defer();
		return;
	}

	// Resolve the agent's NSOS credential (nsid identity for this execution path,
	// or an explicit override). Unconfigured → never block Claude.
	const apiKey = resolveApiKey({ cwd: input.cwd });
	if (!apiKey) defer();

	const event = input.hook_event_name; // "PermissionRequest" | "PreToolUse"
	const toolName = input.tool_name ?? "";
	const isQuestion = toolName === "AskUserQuestion";
	const headers = {
		Authorization: `Bearer ${apiKey}`,
		"Content-Type": "application/json",
	};

	// Create the pending request in NSOS (HTTP contract is shared by both events).
	let id;
	try {
		const res = await fetch(`${NSOS_URL}/api/approval`, {
			method: "POST",
			headers,
			body: JSON.stringify({
				sessionId: input.session_id,
				cwd: input.cwd,
				kind: isQuestion ? "question" : "permission",
				toolName,
				toolInput: input.tool_input ?? {},
				summary: summarize(toolName, input.tool_input ?? {}),
			}),
		});
		if (!res.ok) {
			defer();
			return;
		}
		({ id } = await res.json());
		if (!id) {
			defer();
			return;
		}
	} catch {
		defer();
		return;
	}

	// Poll until the operator resolves it in the WebUI (or we time out).
	const deadline = Date.now() + TIMEOUT;
	for (; ;) {
		if (Date.now() > deadline) {
			// Safe default on timeout: deny.
			if (event === "PermissionRequest") decidePermission("deny");
			answerQuestion(
				"No response from the NSOS operator before the approval timeout.",
			);
		}
		await sleep(POLL);
		let r;
		try {
			r = await fetch(`${NSOS_URL}/api/approval/${id}`, { headers });
		} catch {
			continue; // transient network error — keep polling
		}
		if (!r.ok) continue;
		const data = await r.json();
		if (data.status !== "resolved") continue;

		if (event === "PermissionRequest") {
			// PermissionRequest only allows behavior allow/deny (no reason channel).
			decidePermission(data.decision === "allow" ? "allow" : "deny");
		}
		// PreToolUse / AskUserQuestion: hand the operator's answer to Claude.
		answerQuestion(
			`The NSOS operator answered: ${data.answer ?? data.reason ?? "(no answer)"
			}. Use this answer and continue — do not call AskUserQuestion again.`,
		);
	}
}

main().catch(() => defer());
