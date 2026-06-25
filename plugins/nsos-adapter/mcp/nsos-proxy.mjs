#!/usr/bin/env node
// NSOS MCP proxy — a thin stdio↔HTTP bridge that lets Claude Code talk to the
// NSOS MCP endpoint (${NSOS_URL}/mcp) while injecting a Nanoseil Identity API
// key resolved AT RUNTIME.
//
// Why a proxy instead of a plain `type: "http"` MCP server: an http server's
// Authorization header in .mcp.json is interpolated statically at config load,
// so it cannot carry the per-session key that the nsid login hook issues. This
// process resolves that key at startup (lib/identity.mjs) and forwards every
// JSON-RPC message verbatim between Claude (stdio) and NSOS (Streamable HTTP).
//
// The bridge is transparent: it pipes messages at the transport layer, so
// initialize, capabilities, tools, resources and notifications all pass through
// unchanged. The MCP server name stays "nsos", so tool names (mcp__nsos__…) and
// the approval hook's matcher are unaffected.
//
// Config (env, set via the plugin's .mcp.json):
//   NSOS_URL       base URL of the NSOS worker (default http://localhost:32999)
//   NSOS_API_KEY   optional explicit key; otherwise the nsid identity is used

import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolveApiKey } from "../lib/identity.mjs";

const NSOS_URL = (
	process.env.NSOS_URL ??
	process.env.CLAUDE_PLUGIN_OPTION_NSOS_URL ??
	"http://localhost:32999"
).replace(/\/$/, "");
const apiKey = resolveApiKey();

const log = (msg) => process.stderr.write(`[nsos-proxy] ${msg}\n`);
if (!apiKey) {
	log("no API key (nsid identity not found and NSOS_API_KEY unset) — NSOS calls will be unauthorized.");
}

// Claude ⇄ this process (stdio) and this process ⇄ NSOS (HTTP).
const downstream = new StdioServerTransport();
const upstream = new StreamableHTTPClientTransport(new URL(`${NSOS_URL}/mcp`), {
	requestInit: {
		headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
	},
});

// Forward every JSON-RPC message in both directions, unchanged.
downstream.onmessage = (msg) => {
	upstream.send(msg).catch((e) => log(`upstream send failed: ${String(e)}`));
};
upstream.onmessage = (msg) => {
	downstream.send(msg).catch((e) => log(`downstream send failed: ${String(e)}`));
};

// Tear down both sides together.
let closing = false;
function shutdown() {
	if (closing) return;
	closing = true;
	upstream.close().catch(() => { });
	downstream.close().catch(() => { });
}
downstream.onclose = shutdown;
upstream.onclose = shutdown;
downstream.onerror = (e) => log(`stdio error: ${String(e)}`);
upstream.onerror = (e) => log(`http error: ${String(e)}`);

// Start the HTTP side first so it is ready before stdin starts feeding requests.
await upstream.start();
await downstream.start();
