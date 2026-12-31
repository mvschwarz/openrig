// Test preload (node --import): every TCP connection this process opens is written to OPENRIG_TEST_CONNECT_LOG, and only
// the host:port pairs in OPENRIG_TEST_CONNECT_ALLOW (comma-separated) are let through. Any other one fails at once as
// refused, so a CLI under test can never reach a real daemon (such as the default 127.0.0.1:7433) by mistake.
import fs from "node:fs";
import net from "node:net";

const log = process.env.OPENRIG_TEST_CONNECT_LOG;
const allowed = new Set((process.env.OPENRIG_TEST_CONNECT_ALLOW ?? "").split(",").filter(Boolean));
const connect = net.Socket.prototype.connect;

net.Socket.prototype.connect = function (...args) {
  const options = args[0] !== null && typeof args[0] === "object" ? (Array.isArray(args[0]) ? args[0][0] : args[0]) : { port: args[0], host: args[1] };
  // A local socket path (not TCP) passes as it is.
  if (options && typeof options.path === "string") return connect.apply(this, args);
  const host = options?.host ?? "localhost";
  const target = `${host === "localhost" ? "127.0.0.1" : host}:${options?.port}`;
  const verdict = allowed.has(target) ? "allowed" : "blocked";
  if (log) fs.appendFileSync(log, `${verdict} ${target}\n`);
  if (verdict === "allowed") return connect.apply(this, args);
  process.nextTick(() => this.destroy(Object.assign(new Error(`connect ECONNREFUSED ${target} (blocked by the test)`), { code: "ECONNREFUSED" })));
  return this;
};
