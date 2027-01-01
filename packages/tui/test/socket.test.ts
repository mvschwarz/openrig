import { afterEach, describe, expect, it, vi } from "vitest";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createViewState } from "../src/state.js";
import { createControlSocket, defaultSocketPath, MAX_SOCKET_PATH_BYTES } from "../src/socket-server.js";
import { demoSnapshot } from "../src/demo-data.js";
import type { ControlSocket } from "../src/socket-server.js";

const snap = demoSnapshot();
let open: ControlSocket | null = null;

afterEach(async () => {
  if (open) await open.close();
  open = null;
});

function shortSockPath(): string {
  return path.join(os.tmpdir(), `tui-t-${process.pid}-${Math.floor(Math.random() * 1e6)}.sock`);
}

function ask(sockPath: string, lines: string[]): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const conn = net.createConnection({ path: sockPath });
    let buf = "";
    conn.on("data", (d) => {
      buf += d.toString("utf8");
      if (buf.split("\n").filter(Boolean).length >= lines.length) {
        conn.end();
        resolve(buf.split("\n").filter(Boolean));
      }
    });
    conn.on("error", reject);
    conn.on("connect", () => conn.write(lines.map((l) => l + "\n").join("")));
  });
}

describe("control-socket adapter (spike-adopted; arch boundary constraint)", () => {
  it("deep-links a named screen through the ONE resolver/mutation path and replies with structured state", async () => {
    const view = createViewState({ instanceId: "tui-sock", getSnapshot: () => snap });
    open = await createControlSocket({ socketPath: shortSockPath(), view });
    const [reply] = await ask(open.path, ["agent dev50.driver"]);
    const parsed = JSON.parse(reply!);
    expect(parsed.ok).toBe(true);
    expect(parsed.screen).toBe("topology");
    expect(parsed.drill).toEqual(["host:vm-host", "rig:openrig-build", "pod:dev50", "agent:dev50.driver"]);
    expect(view.get().drill.at(-1)).toEqual({ kind: "agent", name: "dev50.driver" });
  });

  it("answers a read-only state query (OBSERVE class)", async () => {
    const view = createViewState({ instanceId: "tui-sock", getSnapshot: () => snap });
    open = await createControlSocket({ socketPath: shortSockPath(), view });
    const [reply] = await ask(open.path, ["state"]);
    const parsed = JSON.parse(reply!);
    expect(parsed.instanceId).toBe("tui-sock");
    expect(parsed.state.screen).toBe("topology");
  });

  it("rejects non-grammar verbs with the grammar's NAMED error — the socket has NO verb surface beyond the one resolver (arch line 1+2)", async () => {
    const view = createViewState({ instanceId: "tui-sock", getSnapshot: () => snap });
    open = await createControlSocket({ socketPath: shortSockPath(), view });
    const [reply] = await ask(open.path, ["resolve item-42"]);
    const parsed = JSON.parse(reply!);
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toMatch(/unknown command "resolve"/);
    // and the state was NOT mutated by the rejected verb
    expect(view.get().section).toBe("topology");
    expect(view.get().drill).toEqual([]);
  });

  it("rejects a tab outside its content context and exposes the active view tab", async () => {
    const view = createViewState({ instanceId: "tui-sock", getSnapshot: () => snap });
    open = await createControlSocket({ socketPath: shortSockPath(), view });
    const [bad, good, state] = await ask(open.path, ["tab yaml", "spec openrig-build-rig", "state"]);
    expect(JSON.parse(bad!).error).toMatch(/not available/);
    expect(JSON.parse(good!).viewTab).toBe("graph");
    expect(JSON.parse(state!).state.viewTab).toBe("graph");
  });

  it("addresses the instance root and RECENT tab through the control socket", async () => {
    const view = createViewState({ instanceId: "tui-sock", getSnapshot: () => snap });
    open = await createControlSocket({ socketPath: shortSockPath(), view });
    const [host, recent, state] = await ask(open.path, ["host vm-host", "tab recent", "state"]);
    expect(JSON.parse(host!).drill).toEqual(["host:vm-host"]);
    expect(JSON.parse(recent!).viewTab).toBe("recent");
    expect(JSON.parse(state!).state).toMatchObject({ viewTab: "recent", drill: ["host:vm-host"] });
  });

  it("a client that drops its connection mid-reply does not crash the TUI, and the next client is still served", async () => {
    const createServer = net.createServer.bind(net);
    let serverSide: net.Socket | undefined;
    let client: net.Socket | undefined;
    const spy = vi.spyOn(net, "createServer").mockImplementation(((onConnection: (conn: net.Socket) => void) =>
      createServer((conn) => { serverSide = conn; onConnection(conn); })) as typeof net.createServer);
    try {
      const view = createViewState({ instanceId: "tui-sock", getSnapshot: () => snap });
      open = await createControlSocket({ socketPath: shortSockPath(), view });
      const conn = net.createConnection({ path: open.path });
      client = conn;
      await new Promise<void>((resolve) => conn.once("connect", resolve));
      conn.write("state\n");
      await new Promise<void>((resolve) => conn.once("data", () => resolve()));
      // The reply write to a vanished peer surfaces as an error on the server's socket (EPIPE or ECONNRESET).
      expect(() => serverSide!.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }))).not.toThrow();
      conn.destroy();
      const [reply] = await ask(open.path, ["state"]);
      expect(JSON.parse(reply!).instanceId).toBe("tui-sock");
    } finally {
      client?.destroy();
      spy.mockRestore();
    }
  });

  it("closing the socket does not wait for a client that stays connected", async () => {
    const view = createViewState({ instanceId: "tui-sock", getSnapshot: () => snap });
    open = await createControlSocket({ socketPath: shortSockPath(), view });
    const client = net.createConnection({ path: open.path });
    await new Promise<void>((resolve) => client.once("connect", resolve));
    const clientClosed = new Promise<void>((resolve) => client.once("close", () => resolve()));
    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      open.close().then(() => "closed"),
      new Promise<string>((resolve) => { timer = setTimeout(() => resolve("still waiting on the connected client"), 2_000); }),
    ]);
    clearTimeout(timer);
    try {
      expect(outcome).toBe("closed");
      await clientClosed;
    } finally {
      client.destroy();
    }
  });

  it("refuses socket paths beyond the sun_path limit with a named error", async () => {
    const view = createViewState({ instanceId: "tui-sock", getSnapshot: () => snap });
    const tooLong = path.join(os.tmpdir(), "x".repeat(MAX_SOCKET_PATH_BYTES + 1) + ".sock");
    await expect(createControlSocket({ socketPath: tooLong, view })).rejects.toThrow(/socket path too long/);
  });

  it("defaults the socket home to $OPENRIG_HOME/run (herdr-style convention) and stays under the limit", () => {
    const prevOpenRigHome = process.env["OPENRIG_HOME"];
    const prevUserHome = process.env["HOME"];
    try {
      delete process.env["OPENRIG_HOME"];
      process.env["HOME"] = os.userInfo().homedir;
      const p = defaultSocketPath("tui-1");
      expect(p).toMatch(/[/\\]run[/\\]tui-tui-1\.sock$/);
      expect(Buffer.byteLength(p)).toBeLessThanOrEqual(MAX_SOCKET_PATH_BYTES);
    } finally {
      if (prevOpenRigHome !== undefined) process.env["OPENRIG_HOME"] = prevOpenRigHome;
      if (prevUserHome !== undefined) process.env["HOME"] = prevUserHome;
    }
  });

  it("treats an empty OPENRIG_HOME as unset instead of a cwd-relative run/ directory", () => {
    const prevOpenRigHome = process.env["OPENRIG_HOME"];
    const prevSocket = process.env["OPENRIG_TUI_SOCKET"];
    try {
      process.env["OPENRIG_HOME"] = "";
      delete process.env["OPENRIG_TUI_SOCKET"];
      expect(defaultSocketPath("x")).toBe(path.join(os.homedir(), ".openrig", "run", "tui-x.sock"));
    } finally {
      if (prevOpenRigHome === undefined) delete process.env["OPENRIG_HOME"];
      else process.env["OPENRIG_HOME"] = prevOpenRigHome;
      if (prevSocket !== undefined) process.env["OPENRIG_TUI_SOCKET"] = prevSocket;
    }
  });
});
