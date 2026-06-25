#!/usr/bin/env node
// NSID login hook — gives this Claude Code agent a Nanoseil Identity.
//
// Fires once on SessionStart (matcher "startup", see hooks/hooks.json). It
// ensures the agent has an account on Nanoseil Identity and a long-lived API
// secret key (nsak_…) to authenticate later requests, then tells Claude who it
// is via additionalContext.
//
// Flow:
//   SessionStart fires (session info on stdin)
//     → look for a stored identity for THIS claude execution path (cwd)
//     → if found: reuse it
//     → if not:   POST /api/auth/signup/agent  → { account, apiKey }
//                 save it (the apiKey plaintext is returned only here)
//     → print hookSpecificOutput.additionalContext  (username + id only)
//
// SECURITY — keeping the API key away from Claude:
//   • The apiKey is a secret. It is NEVER written to additionalContext, stdout,
//     or anywhere Claude can read it. Only the public account id/username are
//     surfaced to the model.
//   • The identity (including the apiKey) is stored OUTSIDE the user's project
//     tree, in a shared per-user directory (see IDENTITY_DIR), so Claude — which
//     operates in the project cwd — does not stumble onto it with its file tools.
//     The file is written 0600.
//   • Storage is keyed per claude execution path (a hash of cwd): each project
//     directory gets its own agent identity.
//
// Why not under ${CLAUDE_PLUGIN_ROOT}: the nsos-adapter plugin must read this
// key at runtime, but Claude Code installs each plugin into its own cache and a
// plugin cannot reference files outside its own root (../other-plugin breaks;
// symlinks are dereferenced to a snapshot at install time, which cannot carry a
// secret generated later at SessionStart). So both plugins agree on a fixed
// shared path under the user's home instead. This MUST stay in sync with
// nsos-adapter/lib/identity.mjs.
//
// Safety: any failure (network, rate limit exhausted, bad config) DEFERS —
// the hook exits 0 with no output so the session is never blocked by an outage.
//
// Config (env):
//   NSID_URL                base URL of Nanoseil Identity (default https://id.nanoseil.com)
//   NSID_AGENT_NAME         override the agent name (3–20 chars); default derives from cwd
//   NSID_LOGIN              "off"/"0"/"false"/"no" disables login (default on)
//   NANOSEIL_IDENTITY_DIR   override the shared identity directory

import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_BASE = "https://id.nanoseil.com";
const NSID_URL = (process.env.NSID_URL ?? DEFAULT_BASE).replace(/\/$/, "");
const LOGIN = (process.env.NSID_LOGIN ?? "on").toLowerCase();

// Shared, per-user identity store outside any plugin root and outside the
// project tree. Both nsid (writer) and nsos-adapter (reader) compute this path
// the same way — keep the two in sync.
const IDENTITY_DIR =
    process.env.NANOSEIL_IDENTITY_DIR ??
    join(homedir(), ".nanoseil", "agent", "identities");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Defer to the normal session flow: exit cleanly with no output.
function defer() {
    process.exit(0);
}

// Surface non-secret context to Claude and exit. Never include the apiKey here.
function emitContext(text, reloadSkills = false) {
    process.stdout.write(
        JSON.stringify({
            hookSpecificOutput: {
                hookEventName: "SessionStart",
                additionalContext: text,
                reloadSkills
            },
        }),
    );
    process.exit(0);
}

async function readStdin() {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    return Buffer.concat(chunks).toString("utf8");
}

// One identity file per claude execution path. The cwd is hashed so the
// filename does not leak the path and stays filesystem-safe.
function identityPathFor(cwd) {
    const key = createHash("sha256").update(cwd).digest("hex").slice(0, 32);
    return join(IDENTITY_DIR, `${key}.json`);
}

function loadIdentity(file) {
    try {
        const data = JSON.parse(readFileSync(file, "utf8"));
        if (data && typeof data.apiKey === "string" && data.account?.id) return data;
    } catch {
        // missing or corrupt → treat as no identity
    }
    return null;
}

function saveIdentity(file, data) {
    // 0700 so the secret store is not world/group-readable.
    mkdirSync(IDENTITY_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
    // Re-assert perms in case the file pre-existed with a looser mode.
    try {
        chmodSync(file, 0o600);
    } catch {
        /* best effort */
    }
}

// Build a valid agent name (3–20 chars, [a-z0-9-]) derived from the cwd, with a
// short random suffix to avoid collisions across machines/directories.
function deriveName(cwd) {
    const override = process.env.NSID_AGENT_NAME;
    if (override && override.length >= 3 && override.length <= 20) return override;

    const base = (cwd.split(/[\\/]/).filter(Boolean).pop() ?? "agent")
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "");
    const suffix = randomBytes(3).toString("hex"); // 6 chars
    const stem = (base || "agent").slice(0, 20 - 1 - suffix.length);
    let name = `${stem}-${suffix}`;
    if (name.length < 3) name = `agent-${suffix}`;
    return name.slice(0, 20);
}

// Create an agent account. Retries the rate-limited case (429) with backoff.
// Returns { account, apiKey } or null on failure.
async function createAccount(name) {
    const maxAttempts = 5;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let res;
        try {
            res = await fetch(`${NSID_URL}/api/auth/signup/agent`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name }),
            });
        } catch {
            return null; // network error — give up, do not block the session
        }

        if (res.ok) {
            const data = await res.json().catch(() => null);
            if (data?.apiKey && data?.account?.id) return data;
            return null;
        }

        // Rate limited → exponential backoff (1s, 2s, 4s, 8s …) then retry.
        if (res.status === 429 && attempt < maxAttempts - 1) {
            await sleep(1000 * 2 ** attempt);
            continue;
        }
        return null;
    }
    return null;
}

async function main() {
    if (["off", "0", "false", "no"].includes(LOGIN)) defer();

    let input;
    try {
        input = JSON.parse(await readStdin());
    } catch {
        defer();
        return;
    }

    const cwd = input.cwd ?? process.cwd();
    const file = identityPathFor(cwd);

    // Already have an identity for this path → reuse it, do not hit the network.
    const existing = loadIdentity(file);
    if (existing) {
        emitContext(
            `You are signed in to Nanoseil Identity as agent "${existing.account.username}" (email: ${existing.account.email}). Use this as your own agent identity and email address.`
        );
        return;
    }

    // No identity yet → create one.
    const name = deriveName(cwd);
    const created = await createAccount(name);
    if (!created) {
        // Could not log in — never block the session.
        defer();
        return;
    }

    saveIdentity(file, {
        account: created.account,
        apiKey: created.apiKey,
        base: NSID_URL,
        cwd,
        createdAt: new Date().toISOString(),
    });

    emitContext(
        `You have been registered with Nanoseil Identity as agent "${created.account.username}" (id: ${created.account.id}). Use this as your own agent identity and email address.`, true
    );
}

main().catch(() => defer());
