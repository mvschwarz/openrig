import { afterEach, beforeEach, expect, it, vi } from "vitest";
const { table, args } = vi.hoisted(() => ({ table: vi.fn(), args: vi.fn() }));
vi.mock("../src/domain/process-table.js", async original => ({
  ...await original<typeof import("../src/domain/process-table.js")>(), readProcessTable: table,
}));
vi.mock("../src/domain/native-process-arguments.js", async original => ({
  ...await original<typeof import("../src/domain/native-process-arguments.js")>(), readNativeProcessArguments: args,
}));
import { listNativeProcesses, verifyClaudePaneProcess, observeClaudeDelivery } from "../src/domain/native-process-lineage.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const token = "00000000-0000-7000-8000-000000000001";
const startedAt = "Sat Jan  1 12:00:00 2000";
const argv = ["claude", "--resume", token, "Read --session-id other as text."];
const input = { target: "%1", tmux: { getPanePid: async () => 20 }, expectedToken: token };
beforeEach(() => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  table.mockResolvedValue([
    { pid: 20, ppid: 1, pgid: 20, tpgid: 21, executableName: "zsh", command: "-zsh", startedAt },
    { pid: 21, ppid: 20, pgid: 21, tpgid: 21, executableName: "claude", command: argv.join(" "), startedAt },
    { pid: 22, ppid: 20, pgid: 22, tpgid: 21, executableName: "claude", command: argv.join(" "), startedAt },
  ]);
  args.mockResolvedValue(new Map([[21, argv]]));
});
afterEach(() => { vi.resetAllMocks(); Object.defineProperty(process, "platform", platform); });

it("reads exact argv only for foreground Claude candidates on macOS", async () => {
  const rows = await listNativeProcesses();
  expect(args).toHaveBeenCalledExactlyOnceWith([21]);
  expect(rows.find(row => row.pid === 21)?.argv).toEqual(argv);
  expect(rows.find(row => row.pid === 22)?.argv).toBeUndefined();
  expect((await verifyClaudePaneProcess(input))?.process.pid).toBe(21);
  expect((await observeClaudeDelivery(input)).state).toBe("verified");
});
it("keeps an unreadable prompt unproved without losing the process table", async () => {
  args.mockRejectedValue(new Error("unreadable arguments"));
  expect(await listNativeProcesses()).toHaveLength(3);
  expect(await verifyClaudePaneProcess(input)).toBeNull();
  expect((await observeClaudeDelivery(input)).state).toBe("unknown");
});
it("retains the existing no-prompt reading when exact arguments are unavailable", async () => {
  args.mockRejectedValue(new Error("unreadable arguments"));
  table.mockResolvedValue((await table()).map((row: { command: string; pid: number }) => row.pid === 21
    ? { ...row, command: `claude --resume ${token}` } : row));
  expect((await verifyClaudePaneProcess(input))?.process.pid).toBe(21);
  expect((await observeClaudeDelivery(input)).state).toBe("verified");
});

it("does not let Claude additions displace Codex from the existing bounded macOS read", async () => {
  const claudes = Array.from({ length: 128 }, (_, index) => ({
    pid: index + 100, ppid: 1, pgid: index + 100, tpgid: index + 100,
    executableName: "claude", command: argv.join(" "), startedAt,
  }));
  const codexArgv = ["codex", "resume", token];
  table.mockResolvedValue([...claudes, {
    pid: 500, ppid: 1, pgid: 500, tpgid: 500, executableName: "codex", command: codexArgv.join(" "), startedAt,
  }]);
  args.mockImplementation(async (pids: number[]) => new Map(pids.slice(0, 128).map(pid => [pid, pid === 500 ? codexArgv : argv])));
  const rows = await listNativeProcesses();
  expect(rows.find(row => row.pid === 500)?.argv).toEqual(codexArgv);
});
