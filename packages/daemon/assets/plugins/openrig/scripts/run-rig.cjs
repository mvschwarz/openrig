#!/usr/bin/env node
// Generated from packages/daemon/asset-sources. Do not edit.
// Starts the openrig plugin's MCP server in Claude Code: `node run-rig.cjs mcp serve --front-door` runs the `rig` the
// plugin's hooks run (sessionRig in the hook bridge: OPENRIG_RIG_BIN, else `rig` on PATH, else the project's own
// node_modules/.bin/rig, else the first `rig` on a login shell's PATH, run with that PATH, else the `rig` OpenRig's home
// records, run as its own `node`) with the same arguments, on this process's stdio, and exits with its status. So an OpenRig
// installed only inside the project serves too, so does one whose folder only a login shell's PATH has, such as one
// installed after the app started, and so does one on no PATH at all whose daemon has started. With no `rig` to run, it
// prints one line to stderr, which Claude Code logs as the server's stderr, and exits 1.
"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const { sessionRig } = require("../hooks/scripts/claude-hook-bridge.cjs");
const FAILED = "openrig plugin: OpenRig's MCP server can't start:";
function launch(args, { env = process.env, spawnSync = require("node:child_process").spawnSync, stderr = process.stderr, loginPath } = {}) {
    const rig = sessionRig(env, undefined, loginPath);
    if (!rig) {
        stderr.write(`${FAILED} no \`rig\` found (OPENRIG_RIG_BIN doesn't name one, there's none on PATH, on a login shell's PATH `
            + "or in this project's node_modules/.bin, and OpenRig's home records none). If OpenRig is installed, don't install it "
            + "again: run `rig daemon start` with it, in a terminal where `rig` works or by its full path (if a daemon is already "
            + "running, `rig daemon stop` first), and the plugin runs the `rig` that start records as rigCommand in OpenRig's "
            + "activity-endpoint.json. An older install doesn't write that record: update that same install where it is before "
            + "stopping and starting its daemon (an npm global install, with rig in a bin folder whose parent holds "
            + "lib/node_modules/@openrig/cli: npm install -g --prefix <that parent folder> @openrig/cli; a project's own install: "
            + "update that project's dependency; any other: its own way of updating), or set OPENRIG_RIG_BIN to its full path in "
            + "the environment this app starts with. If it isn't installed: "
            + "npm install -g @openrig/cli, then rig daemon start. Then reconnect this server where the app has /mcp (openrig, "
            + "Reconnect): Claude Code doesn't retry a plugin server that failed to start for about 15 minutes, even after a restart.\n");
        return 1;
    }
    // As rig's own bin wrapper re-runs itself: the child has the MCP pipe as its stdio, and its status comes back.
    const result = spawnSync(rig.bin, [...(rig.binArgs ?? []), ...args], { stdio: "inherit", env: rig.env });
    if (result.error) {
        const error = result.error;
        stderr.write(`${FAILED} ${[rig.bin, ...(rig.binArgs ?? [])].join(" ")} couldn't be run (${error.code ?? error.message}).\n`);
        return 1;
    }
    return result.status ?? 1;
}
if (require.main === module)
    process.exitCode = launch(process.argv.slice(2));
module.exports = { launch };
