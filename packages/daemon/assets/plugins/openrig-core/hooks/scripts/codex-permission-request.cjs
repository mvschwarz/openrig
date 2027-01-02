#!/usr/bin/env node
"use strict";

// Codex's single PermissionRequest handler. Below the cap it is today's plugin-shipped
// activity-relay.cjs behavior, unchanged - a no-op under Codex runtime (see
// activity-relay.cjs's pluginRunIsRedundant). At or above the cap it also runs
// permission-answer.cjs's Codex mode for the configured window.
const path = require("node:path");
const relay = require(path.join(__dirname, "activity-relay.cjs"));
const answer = require(path.join(__dirname, "permission-answer.cjs"));

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { data += chunk; });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

/** Non-integer, missing or negative is off; above the cap is the cap - this is the hook's own
 *  defensive clamp, independent of the settings-store's (the env var can be hand-set). */
function resolveWindowSeconds(env) {
  const raw = env.OPENRIG_CODEX_PREREVIEW_WINDOW_SECONDS;
  if (typeof raw !== "string" || !/^-?\d+$/.test(raw.trim())) return 0;
  const n = parseInt(raw, 10);
  if (n <= 0) return 0;
  return Math.min(120, n);
}

// Codex.json's own invocation, unchanged from before this feature - this plugin entry is a
// no-op in any OpenRig seat (Codex's real activity recording is the managed inline hook
// codex-runtime-adapter.ts installs separately), but calling it keeps this path byte-identical
// to today for a Codex loading the plugin outside a seat too, where it is not redundant.
const PLUGIN_ARGV = ["--from-plugin"];

/** The testable core: takes the raw stdin text, an env already read, and an optional daemon
 *  `call` override, so a test can inject all three without touching the real process streams or
 *  network. main() below is the only real-I/O caller. */
async function run({ raw, env = process.env, call, now, wait }) {
  // Captured before the relay call below, so a slow relay post never stretches the window.
  const startedAt = (now ?? Date.now)();
  const providerPayload = relay.parseJson(raw);
  try {
    if (!relay.pluginRunIsRedundant(providerPayload, PLUGIN_ARGV, env)) {
      const payload = relay.buildOpenRigPayload(providerPayload, env, undefined, PLUGIN_ARGV);
      await relay.postHookPayload(payload, env);
    }
  } catch { /* recording never blocks or decides the command - isolated from the window path below */ }

  const windowSeconds = resolveWindowSeconds(env);
  if (windowSeconds <= 0) return { output: null }; // off: no ask, no extra daemon call beyond the relay above, no stdout.

  const daemonCall = call ?? ((method, route, body, timeoutMs) => answer.daemonCall(relay.resolveEndpoint(env), method, route, body, timeoutMs));
  const result = await answer.answerPermission({
    input: providerPayload, env, call: daemonCall, windowMs: windowSeconds * 1000, startedAt,
    ...(now ? { now } : {}), ...(wait ? { wait } : {}),
  });
  return { output: result.output };
}

async function main() {
  // Read once, before anything branches on it, so neither the relay nor the answer path reads stdin again.
  const raw = await readStdin();
  const result = await run({ raw, env: process.env });
  if (result && result.output) process.stdout.write(JSON.stringify(result.output));
}

if (require.main === module) {
  main().catch(() => {});
}

module.exports = { resolveWindowSeconds, run, main };
