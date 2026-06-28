// Resolve the API key that nsos-adapter uses to authenticate against NSOS.
//
// NSOS accepts a Nanoseil Identity API secret key (nsak_…). The `nsid` plugin
// logs in on SessionStart and stores that key, per claude execution path (cwd),
// in a shared per-user directory: ~/.nanoseil/agent/identities/<sha256(cwd)[:32]>.json
// (see plugins/nsid/hooks/nsid-login.mjs). nsos-adapter's node processes (the
// MCP proxy, the channel server, the approval hook) read it from there at
// runtime — the key never passes through Claude.
//
// Why a shared home directory and not nsid's plugin root: Claude Code installs
// each plugin into its own cache, and a plugin cannot reference files outside
// its own root (../nsid breaks after install; symlinks are dereferenced to an
// install-time snapshot, which cannot carry a key generated later). So both
// plugins agree on this fixed path. The path logic MUST stay in sync with
// nsid's hook.
//
// Resolution order:
//   1. An explicit override key — NSOS_API_KEY, or the user_config value Claude
//      Code exports to plugin subprocesses as CLAUDE_PLUGIN_OPTION_NSOS_API_KEY.
//   2. NSID_IDENTITY_FILE env — explicit path to an identity file.
//   3. The nsid identity file for the current cwd, in the shared directory.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// MUST stay in sync with nsid's hook.
const IDENTITY_DIR =
	process.env.NANOSEIL_IDENTITY_DIR ??
	join(homedir(), ".nanoseil", "agent", "identities");

// MUST stay in sync with nsid's hook: createHash("sha256").update(cwd)…slice(0,32).
function identityKey(cwd) {
	return createHash("sha256").update(cwd).digest("hex").slice(0, 32);
}

// Returns the API key string, or "" if none could be resolved.
export function resolveApiKey({ cwd = process.cwd() } = {}) {
	const override =
		process.env.NSOS_API_KEY ?? process.env.CLAUDE_PLUGIN_OPTION_NSOS_API_KEY;
	if (override && override.trim()) return override.trim();

	const files = [];
	if (process.env.NSID_IDENTITY_FILE) files.push(process.env.NSID_IDENTITY_FILE);
	files.push(join(IDENTITY_DIR, `${identityKey(cwd)}.json`));

	for (const file of files) {
		try {
			const data = JSON.parse(readFileSync(file, "utf8"));
			if (data?.apiKey && typeof data.apiKey === "string") return data.apiKey;
		} catch {
			// missing/corrupt — try the next candidate
		}
	}
	return "";
}

// Returns the identity object containing the account info, or null if none could be resolved.
export function resolveIdentity({ cwd = process.cwd() } = {}) {
	const files = [];
	if (process.env.NSID_IDENTITY_FILE) files.push(process.env.NSID_IDENTITY_FILE);
	files.push(join(IDENTITY_DIR, `${identityKey(cwd)}.json`));

	for (const file of files) {
		try {
			const data = JSON.parse(readFileSync(file, "utf8"));
			if (data?.account) return data;
		} catch {
			// missing/corrupt — try the next candidate
		}
	}
	return null;
}

