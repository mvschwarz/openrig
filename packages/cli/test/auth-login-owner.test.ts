import { afterEach, expect, it, vi } from "vitest";

// #5798: on Windows, a login that belongs to somebody else is refused with its owner and the fix in words. Which owners
// count is the daemon's part (codex-auth-login-windows.test.ts); this is what the two commands print.
const DETAIL = 'C:\\h\\auth.json belongs to BUILTIN\\Administrators, not to this account (PC\\me). Try again: icacls "C:\\h\\auth.json" /setowner "PC\\me"';
vi.mock("../src/lib/codex-auth.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  authSave: () => ({ ok: false, reason: "not_owner", detail: DETAIL }),
  authLogin: async (_paths: unknown, name: string, options: { onProgress: (event: object) => void }) => {
    options.onProgress({ state: "earlier_attempt", name: "old", outcome: "unknown", attemptDir: "C:\\h\\auth-login\\1", detail: `old: ${DETAIL}` });
    return { outcome: "unknown", reason: "not_owner", detail: DETAIL, attemptDir: "C:\\h\\auth-login\\2", name, switchCommand: "" };
  },
}));
const { authCommand } = await import("../src/commands/auth.js");

const exitCode = process.exitCode;
afterEach(() => { vi.restoreAllMocks(); process.exitCode = exitCode; });

async function run(command: string): Promise<{ lines: string[]; code: unknown }> {
  const lines: string[] = [];
  for (const stream of ["log", "error"] as const) vi.spyOn(console, stream).mockImplementation((...a: unknown[]) => void lines.push(a.join(" ")));
  for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, "write").mockImplementation((chunk) => { lines.push(String(chunk).trimEnd()); return true; });
  process.exitCode = undefined;
  await authCommand({ env: { HOME: "/nowhere" } }).parseAsync([command, "work", "--codex-home", "/nowhere/codex"], { from: "user" });
  return { lines, code: process.exitCode };
}

it("rig auth save says who owns the login and how to fix it, and fails", async () => {
  const r = await run("save");
  expect(r.lines.join("\n")).toContain(`not_owner (${DETAIL})`);
  expect(r.code).toBe(1);
});

it("rig auth login says it for its own login and for an earlier one, with the folders that keep them", async () => {
  const r = await run("login");
  const at = (line: string) => { const i = r.lines.indexOf(line); expect(i, line).toBeGreaterThanOrEqual(0); return i; };
  expect(at(`note: old: ${DETAIL}`)).toBe(at("earlier_attempt: old unknown (kept: C:\\h\\auth-login\\1)") + 1);
  expect(at(`note: ${DETAIL}`)).toBe(at("reason: not_owner") + 1);
  at("staged_login: C:\\h\\auth-login\\2");
  expect(r.code).toBe(1);
});
