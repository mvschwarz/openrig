// A daemon and the sandbox's CONNECT proxy on a thread of their own, so they keep answering while a test holds its own
// thread (the stand-in for a busy machine in daemon-proxy-tls-handshake.test.ts).
// workerData: { key, cert, daemon: "https" | "http" | "silent", proxy: "http" | "https" }. A silent daemon accepts the
// connection and counts what it receives without ever answering, so a TLS handshake through it never finishes.
// Messages: "stats" answers { stats }. On start it posts { daemonPort, proxyPort }.
import { parentPort, workerData } from "node:worker_threads";
import http from "node:http";
import https from "node:https";
import net from "node:net";

const { key, cert, daemon, proxy } = workerData;
const stats = { connects: 0, requests: 0, openTunnels: 0, daemonBytes: 0 };

const answer = (req, res) => {
  stats.requests++;
  req.resume();
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ok: true }));
};
const target = daemon === "https" ? https.createServer({ key, cert }, answer)
  : daemon === "http" ? http.createServer(answer)
  : net.createServer((socket) => {
    socket.on("data", (chunk) => { stats.daemonBytes += chunk.length; });
    socket.on("error", () => {});
  });

const refuse = (_req, res) => { res.writeHead(405).end(); };
const tunnels = proxy === "https" ? https.createServer({ key, cert }, refuse) : http.createServer(refuse);
tunnels.on("connect", (req, client, head) => {
  stats.connects++;
  stats.openTunnels++;
  client.once("close", () => { stats.openTunnels--; });
  const [host, port] = String(req.url).split(":");
  const upstream = net.connect(Number(port), host, () => {
    client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length) upstream.write(head);
    client.pipe(upstream).pipe(client);
  });
  upstream.on("error", () => client.destroy());
  client.on("error", () => upstream.destroy());
  client.once("close", () => upstream.destroy());
});

await new Promise((resolve) => target.listen(0, "127.0.0.1", resolve));
await new Promise((resolve) => tunnels.listen(0, "127.0.0.1", resolve));
parentPort.on("message", (message) => { if (message === "stats") parentPort.postMessage({ stats }); });
parentPort.postMessage({ daemonPort: target.address().port, proxyPort: tunnels.address().port });
