// box-chat's Core calls for the generation record and for sends check Core's TERMINAL token, which
// Core sets on any non-loopback bind. The host hands box-chat that token when it has one, else the operator token as before.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createHost } from "../server/host.mjs";

test("box-chat gets Core's terminal token when there is one, else the operator token", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "box-chat-token-"));
  try {
    const lib = path.join(dir, "apps", "providers", "studio-collab", "lib"); fs.mkdirSync(lib, { recursive: true });
    fs.writeFileSync(path.join(lib, "box-chat.mjs"), "export const seen = []; export function createBoxChat({ bearer }) { seen.push(bearer); return { handle: async () => [503, { reason: 'stub' }] }; }\n");
    const { seen } = await import(path.join(lib, "box-chat.mjs"));
    for (const [tokens, want] of [[{ bearer: "operator-token", terminalBearer: "terminal-token" }, "terminal-token"], [{ bearer: "operator-token", terminalBearer: "" }, "operator-token"]]) {
      const cfg = { port: 0, origins: [], daemon: "http://daemon.invalid", workspace: "Box", lead: "lead@box", customer: "me@box", owner: { name: "F" }, writes: true, roots: {}, apps: [], appsRoot: path.join(dir, "apps"), dataDir: null, ...tokens };
      const host = await createHost(cfg, { fetchImpl: async () => new Response("[]") });
      const server = http.createServer(host); await new Promise((r) => server.listen(0, "127.0.0.1", r));
      host.close?.(); server.closeAllConnections(); server.close();
      assert.equal(seen.at(-1), want, JSON.stringify(tokens));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
