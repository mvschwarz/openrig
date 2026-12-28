// The Agents terminal socket reaches Core at an IPv6 daemon URL: local Core
// passes its actual address, which can be http://[::1]:<port>. net.connect takes the bare address; the Host header keeps the brackets.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { PassThrough } from "node:stream";
import { terminalUpgrade } from "../server/host.mjs";

async function reach(daemon, listenHost) {
  const got = await new Promise((resolve, reject) => {
    const srv = net.createServer((s) => { s.once("data", (d) => { clearTimeout(late); resolve(String(d)); s.destroy(); srv.close(); }); });
    // Not reached in 3 s (e.g. a bracketed hostname that net.connect can't resolve): a failure, never a hang.
    const late = setTimeout(() => { srv.close(); reject(new Error("the upgrade never reached the daemon")); }, 3000);
    srv.on("error", reject);
    srv.listen(0, listenHost, async () => {
      const cfg = { port: 1234, origins: ["http://127.0.0.1:1234"], terminalWs: true, owner: { name: "Fixture" }, daemon: daemon.replace("PORT", srv.address().port) };
      const upgrade = terminalUpgrade(cfg, async () => ({ list: [{ seat: "lead@lab", available: true }] }));
      const client = new PassThrough();
      await upgrade({ url: "/api/studio/agents/lead%40lab/terminal/ws", headers: { host: "127.0.0.1:1234", origin: "http://127.0.0.1:1234", "sec-websocket-key": "abcdefghijklmnop" } }, client, Buffer.alloc(0));
    });
  });
  return got;
}
test("the terminal socket reaches an IPv6 daemon URL, with the bracketed Host header", async (t) => {
  let req; try { req = await reach("http://[::1]:PORT", "::1"); } catch (e) { if (e.code === "EADDRNOTAVAIL" || e.code === "EAFNOSUPPORT") return t.skip("no IPv6 loopback here"); throw e; }
  assert.match(req, /^GET \/api\/terminal\/lead%40lab HTTP\/1\.1\r\nHost: \[::1\]:\d+\r\n/);
});
test("and an IPv4 daemon URL still works unchanged", async () => {
  assert.match(await reach("http://127.0.0.1:PORT", "127.0.0.1"), /^GET \/api\/terminal\/lead%40lab HTTP\/1\.1\r\nHost: 127\.0\.0\.1:\d+\r\n/);
});
