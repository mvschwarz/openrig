import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { teamRosterEditRules } from "../src/adapters/kernel-authority.js";

describe("roster rule path spelling", () => {
  it("retains the configured directory's trailing space", () => {
    expect(teamRosterEditRules({ teamPermissionDefault: true }, "/fixture/workspace "))
      .toEqual(["Edit(//fixture/workspace /rosters/*.json)"]);
  });

  it("quotes literal path characters and keeps only the final JSON wildcard", () => {
    expect(teamRosterEditRules({ teamPermissionDefault: true }, "/fixture/team[one]*?(a)!{b}"))
      .toEqual([String.raw`Edit(//fixture/team\[one\]\*\?\(a\)\!\{b\}/rosters/*.json)`]);
  });

  it("quotes both configured and resolved directory spellings", () => {
    const base = mkdtempSync(join(tmpdir(), "roster-spellings-"));
    try {
      const target = join(base, "target[one]");
      const link = join(base, "link[one]");
      mkdirSync(target);
      symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
      const escaped = (value: string) => value.replaceAll(sep, "/").replace(/\[/g, "\\[").replace(/\]/g, "\\]");
      expect(teamRosterEditRules({ teamPermissionDefault: true }, link)).toEqual([
        `Edit(/${escaped(link)}/rosters/*.json)`,
        `Edit(/${escaped(realpathSync(link))}/rosters/*.json)`,
      ]);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
});
