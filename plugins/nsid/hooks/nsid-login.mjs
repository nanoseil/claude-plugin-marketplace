#!/usr/bin/env node
// Prepare the cwd-derived Nanoseil identity used by the nsid-mcp-auth broker.
//
// The broker is the only component that talks to Identity or handles the
// nsak secret. This hook deliberately captures its output and surfaces only
// the public account id to Claude. It never reads, prints, or forwards the
// identity file and it never retries a rejected credential.

import { spawnSync } from "node:child_process";

const BROKER = "@nanoseil/nsid-mcp-auth@0.1.0-next.0";
const LOGIN = (process.env.NSID_LOGIN ?? "on").toLowerCase();

function defer() {
  process.exit(0);
}

function emitContext(text) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: text,
      reloadSkills: true,
    },
  }));
  process.exit(0);
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  if (["off", "0", "false", "no"].includes(LOGIN)) defer();

  let input = {};
  try { input = JSON.parse(await readStdin()); } catch { defer(); }
  const cwd = typeof input.cwd === "string" && input.cwd.length > 0 ? input.cwd : process.cwd();

  // `identity create` is an explicit broker command. It reuses an existing
  // cwd record and only creates one when that record is absent. Keeping this
  // command in the hook preserves the plugin's first-session UX while making
  // the broker the single implementation of locking, validation, persistence,
  // and 401/no-resignup semantics.
  const result = spawnSync("npx", ["--yes", BROKER, "identity", "create"], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      NPM_CONFIG_FUND: "false",
      NPM_CONFIG_UPDATE_NOTIFIER: "false",
    },
  });
  if (result.error || result.status !== 0) defer();

  // CLI output is intentionally limited to Created/Reused + public account
  // id. Do not forward stdout/stderr wholesale: npm diagnostics must never
  // become model-visible hook context.
  const match = String(result.stdout ?? "").match(/(?:Created|Reused) [^\r\n]*\(([^)\r\n]+)\)/);
  if (!match?.[1]) defer();
  emitContext(`Nanoseil Identity is ready for this project (account id: ${match[1]}). The nsid-mcp-auth broker owns credential handling; do not request or print its secret.`);
}

main().catch(() => defer());
