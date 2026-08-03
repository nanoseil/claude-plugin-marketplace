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
//   1. An explicit NSOS_API_KEY environment override for legacy status/approval
//      integrations only. The MCP entry point does not consume it.
//   2. The cwd-derived identity file in the canonical shared directory.
// Arbitrary identity-file/root overrides are intentionally unsupported.

import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// MUST stay in sync with nsid's hook.
const IDENTITY_DIR = join(homedir(), ".nanoseil", "agent", "identities");
const API_KEY_RE = /^nsak_[A-Za-z0-9_-]{1,128}\.[A-Za-z0-9._~-]{16,512}$/;

// MUST stay in sync with nsid's hook: createHash("sha256").update(cwd)…slice(0,32).
function identityKey(cwd) {
	return createHash("sha256").update(cwd).digest("hex").slice(0, 32);
}

function readSecure(file) {
	const directory = lstatSync(IDENTITY_DIR);
	const entry = lstatSync(file);
	if (!directory.isDirectory() || directory.isSymbolicLink() || (directory.mode & 0o777) !== 0o700) return null;
	if (!entry.isFile() || entry.isSymbolicLink() || (entry.mode & 0o777) !== 0o600) return null;
	if (typeof process.getuid === "function" && (directory.uid !== process.getuid() || entry.uid !== process.getuid())) return null;
	const data = JSON.parse(readFileSync(file, "utf8"));
	if (!data || typeof data !== "object" || !data.account || typeof data.account.id !== "string" ||
		typeof data.apiKey !== "string" || !API_KEY_RE.test(data.apiKey)) return null;
	return data;
}

// Returns the API key string, or "" if none could be resolved.
export function resolveApiKey({ cwd = process.cwd() } = {}) {
	const override =
		process.env.NSOS_API_KEY ?? process.env.CLAUDE_PLUGIN_OPTION_NSOS_API_KEY;
	if (override && override.trim()) return override.trim();

	const file = join(IDENTITY_DIR, `${identityKey(typeof cwd === "string" && cwd ? cwd : process.cwd())}.json`);
	try { return readSecure(file)?.apiKey ?? ""; } catch { /* fail closed */ }
	return "";
}

// Returns the identity object containing the account info, or null if none could be resolved.
export function resolveIdentity({ cwd = process.cwd() } = {}) {
	const file = join(IDENTITY_DIR, `${identityKey(typeof cwd === "string" && cwd ? cwd : process.cwd())}.json`);
	try { return readSecure(file); } catch { /* fail closed */ }
	return null;
}
