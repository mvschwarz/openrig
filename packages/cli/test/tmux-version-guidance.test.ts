import { describe, expect, it } from "vitest";
import { buildTmuxVersionCheckFailure } from "../src/tmux-health.js";

describe("tmux version failure guidance", () => {
  it("gives Windows PowerShell and psmux instructions", () => {
    expect(buildTmuxVersionCheckFailure("not_runnable", "denied", "win32").fix).toContain("Get-Command tmux");
    const fix = buildTmuxVersionCheckFailure("check_failed", "timeout", "win32").fix;
    expect(fix).toContain("install psmux");
    expect(fix).not.toContain("brew install");
  });

  it("retains POSIX guidance on other platforms", () => {
    expect(buildTmuxVersionCheckFailure("not_runnable", "denied", "linux").fix).toContain("command -v tmux");
    expect(buildTmuxVersionCheckFailure("check_failed", "timeout", "darwin").fix).toContain("brew install tmux");
  });
});
