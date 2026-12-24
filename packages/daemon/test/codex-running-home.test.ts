import { afterEach, expect, it, vi } from "vitest";
import * as nativeLaunches from "../src/domain/native-process-arguments.js";
import { readRunningCodexHomes } from "../src/adapters/codex-runtime-adapter.js";

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
afterEach(() => { vi.restoreAllMocks(); Object.defineProperty(process, "platform", platform); });

const cases: Array<{ platform: string; env: Record<string, string>; expected: string | undefined }> = [
  { platform: "win32", env: { USERPROFILE: "C:\\Users\\fixture" }, expected: "C:\\Users\\fixture\\.codex" },
  { platform: "win32", env: { HOME: "C:\\home", USERPROFILE: "C:\\Users\\fixture" }, expected: "C:\\home\\.codex" },
  { platform: "win32", env: { CODEX_HOME: "D:\\selected", USERPROFILE: "C:\\Users\\fixture" }, expected: "D:\\selected" },
  { platform: "linux", env: { USERPROFILE: "/decoy" }, expected: undefined },
  { platform: "linux", env: { HOME: "/home/fixture" }, expected: "/home/fixture/.codex" },
  { platform: "linux", env: { CODEX_HOME: "/selected", HOME: "/home/fixture" }, expected: "/selected" },
  { platform: "win32", env: { USERPROFILE: "relative" }, expected: undefined },
];
it.each(cases)("uses only the captured target's home on $platform ($expected)", async ({ platform: os, env, expected }) => {
  Object.defineProperty(process, "platform", { value: os });
  const capture = vi.spyOn(nativeLaunches, "readNativeProcessLaunches").mockResolvedValue(new Map([[7, { argv: ["codex"], env }]]));
  expect((await readRunningCodexHomes([7])).get(7)).toBe(expected);
  expect(capture).toHaveBeenCalledWith([7]);
});
