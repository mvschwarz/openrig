import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionStopTargetUnconfirmed, TmuxAdapter } from "../src/adapters/tmux.js";

const UNIT = "openrig-seat-worker_demo-1234abcd.scope";
const stat = (start: string) => `42 (a process) S ${Array(18).fill("0").join(" ")} ${start} 0`;
const nativePlatform = process.platform;
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "linux" });
  vi.stubEnv("XDG_RUNTIME_DIR", "/fixture/runtime");
});
afterEach(() => {
  Object.defineProperty(process, "platform", { value: nativePlatform });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
function fixture() {
  const commands: string[] = [];
  const adapter = new TmuxAdapter(async command => { commands.push(command); return ""; });
  adapter.resolveExecutable = () => "/usr/bin/systemctl";
  vi.spyOn(adapter, "paneTerminal").mockResolvedValue({ sessionName: "worker@demo", sessionId: "$1", server: { pid: "5", start: "6" } });
  vi.spyOn(adapter, "getSessionEnv").mockResolvedValue("node-a");
  vi.spyOn(adapter, "getPanePid").mockResolvedValue(42);
  adapter.procRead = async path => path.endsWith("/stat") ? stat("100") : path === "/proc/42/cgroup"
    ? `0::/user.slice/openrigseats.slice/${UNIT}\n` : "0::/user.slice/openrig-tmux-server.scope\n";
  return { adapter, commands };
}

describe("captured seat scope stop", () => {
  it.each([
    ["unknown", false], ["session_not_found", false], ["duplicate_session", false],
    ["selection_changed", true], ["guard_target_changed", true], ["guard_target_unknown", true],
    ["seat_target_unproven", true], ["guard_unavailable", true], ["delivery_in_progress", true],
    ["typing_guard_enabled", true], ["guard_lease_required", true], ["draft_aware_lifecycle", true],
    ["draft_input_changed", true], ["draft_input_unknown", true], ["draft_input_busy", true],
    ["invalid_typing_guard", true], ["guard_reason_required", true], ["typing_guard_unavailable", true],
    ["guard_operation_in_progress", true], ["future_target_refusal", true],
  ] as const)("classifies the stop result %s without a second refusal list", (code, unconfirmed) => {
    expect(sessionStopTargetUnconfirmed({ ok: false, code, message: "fixture result" })).toBe(unconfirmed);
  });
  it("accepts the successful session stop target", () => {
    expect(sessionStopTargetUnconfirmed({ ok: true })).toBe(false);
  });
  it("accepts this node's exact unit name used by an in-place respawn", async () => {
    const { adapter, commands } = fixture();
    const unit = "openrig-seat-node-a-1234abcd.scope";
    const read = adapter.procRead;
    adapter.procRead = async path => path === "/proc/42/cgroup" ? `0::/user.slice/${unit}\n` : read(path);
    const captured = await adapter.captureSeatScope("%1", "node-a");
    expect(captured.state).toBe("captured");
    if (captured.state !== "captured") throw new Error(JSON.stringify(captured));
    expect(await adapter.checkSeatScope(captured)).toBe(true);
    expect(await adapter.stopSeatScope(captured)).toMatchObject({ state: "stopped", unit });
    expect(commands).toHaveLength(1);
  });
  it.each(["server", "daemon"])("leaves an inherited outer seat scope containing the %s alone", async owner => {
    const { adapter, commands } = fixture();
    const read = adapter.procRead;
    adapter.procRead = async path => path === `/proc/${owner === "server" ? 5 : process.pid}/cgroup`
      ? `0::/user.slice/${UNIT}\n` : read(path);
    expect(await adapter.captureSeatScope("%1", "node-a")).toMatchObject({ state: "not_scoped" });
    expect(commands).toEqual([]);
  });
  it.each(["worker_demo_extra-1234abcd", "operator_other-1234abcd", "worker_demo-notrandom"])("rejects a scope outside this seat's exact launch name: %s", async name => {
    const { adapter, commands } = fixture();
    const read = adapter.procRead;
    adapter.procRead = async path => path === "/proc/42/cgroup" ? `0::/user.slice/openrig-seat-${name}.scope\n` : read(path);
    expect(await adapter.captureSeatScope("%1", "node-a")).toMatchObject({ state: "not_scoped" });
    expect(commands).toEqual([]);
  });
  it("stops only the exact unit observed from the selected process", async () => {
    const { adapter, commands } = fixture();
    const captured = await adapter.captureSeatScope("%1", "node-a");
    expect(captured.state).toBe("captured");
    if (captured.state !== "captured") throw new Error(JSON.stringify(captured));
    expect(await adapter.checkSeatScope(captured)).toBe(true);
    expect(await adapter.stopSeatScope(captured)).toMatchObject({ state: "stopped", unit: UNIT });
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain(`stop -- ${UNIT}`);
    expect(commands[0]).not.toContain("list-units");
  });
  it("does not capture another seat or a shared terminal-server scope", async () => {
    const { adapter, commands } = fixture();
    expect(await adapter.captureSeatScope("%1", "node-b")).toMatchObject({ state: "unverified" });
    adapter.procRead = async path => path.endsWith("/stat") ? stat("100") : "0::/user.slice/openrig-tmux-123.scope\n";
    expect(await adapter.captureSeatScope("%1", "node-a")).toMatchObject({ state: "not_scoped" });
    expect(commands).toEqual([]);
  });
  it.each(["reused PID", "changed cgroup", "changed pane"])("detects %s independently", async change => {
    const { adapter } = fixture();
    const captured = await adapter.captureSeatScope("%1", "node-a");
    if (captured.state !== "captured") throw new Error(JSON.stringify(captured));
    const read = adapter.procRead;
    if (change === "reused PID") adapter.procRead = async path => path === "/proc/42/stat" ? stat("101") : read(path);
    if (change === "changed cgroup") adapter.procRead = async path => path === "/proc/42/cgroup" ? "0::/user.slice/openrig-seat-worker_demo-new.scope\n" : read(path);
    if (change === "changed pane") vi.mocked(adapter.getPanePid).mockResolvedValue(43);
    expect(await adapter.checkSeatScope(captured)).toBe(false);
  });
  it.each(["server", "daemon"])("invalidates a capture when the %s enters its unit before the stop", async owner => {
    const { adapter, commands } = fixture();
    const captured = await adapter.captureSeatScope("%1", "node-a");
    if (captured.state !== "captured") throw new Error(JSON.stringify(captured));
    const read = adapter.procRead;
    adapter.procRead = async path => path === `/proc/${owner === "server" ? 5 : process.pid}/cgroup`
      ? `0::/user.slice/${UNIT}\n` : read(path);
    expect(await adapter.checkSeatScope(captured)).toBe(false);
    expect(commands).toEqual([]);
  });
  it("counts exactly this unloaded unit as stopped, but reports bus failures", async () => {
    const { adapter } = fixture();
    const captured = await adapter.captureSeatScope("%1", "node-a");
    if (captured.state !== "captured") throw new Error(JSON.stringify(captured));
    const failing = new TmuxAdapter(async () => { throw Object.assign(new Error("gone"), { code: 5, stderr: `Failed to stop ${UNIT}: Unit ${UNIT} not loaded.\n` }); });
    failing.resolveExecutable = () => "/usr/bin/systemctl";
    expect(await failing.stopSeatScope(captured)).toMatchObject({ state: "already_stopped", unit: UNIT });
    const badBus = new TmuxAdapter(async () => { throw new Error("Failed to connect to bus"); });
    badBus.resolveExecutable = () => "/usr/bin/systemctl";
    expect(await badBus.stopSeatScope(captured)).toMatchObject({ state: "failed", unit: UNIT, message: expect.stringContaining(UNIT) });
  });
  it("leaves unreadable processes alone", async () => {
    const { adapter, commands } = fixture();
    adapter.procRead = async () => { throw new Error("unreadable"); };
    expect(await adapter.captureSeatScope("%1", "node-a")).toMatchObject({ state: "unverified" });
    expect(commands).toEqual([]);
  });
  it("does nothing on hosts without Linux systemd scopes", async () => {
    const native = process.platform;
    try {
      Object.defineProperty(process, "platform", { value: "darwin" });
      const { adapter, commands } = fixture();
      expect(await adapter.captureSeatScope("%1", "node-a")).toMatchObject({ state: "unsupported" });
      expect(commands).toEqual([]);
    } finally { Object.defineProperty(process, "platform", { value: native }); }
  });
});
