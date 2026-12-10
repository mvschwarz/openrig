import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { codexGuidanceSettings, codexGuidanceWarning, recordCodexGuidanceWrite,
  type CodexGuidanceObservation } from "../src/domain/codex-guidance-budget.js";

describe("a Codex launch's project guidance budget", () => {
  let root: string;
  let project: string;
  let target: string;
  let observation: CodexGuidanceObservation;

  function write(path: string, text: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  function configuration(config: Record<string, unknown>, layers?: unknown[]): void {
    observation.configuration = codexGuidanceSettings({ config, layers });
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "codex-guidance-budget-"));
    project = join(root, "repo");
    target = join(project, "seat", "AGENTS.md");
    observation = {};
    const text = "é".repeat(12);
    write(target, text);
    recordCodexGuidanceWrite(observation, target, Buffer.byteLength(text));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each([[12, 0], [30, 18], [36, 24]])("uses the remainder of a %i-byte cap (%i left)", (limit, remaining) => {
    write(join(project, ".git"), "gitdir: /fixture");
    const parent = join(project, "AGENTS.md");
    write(parent, "a".repeat(12));
    write(join(root, "AGENTS.md"), "outside project");
    configuration({ project_doc_max_bytes: limit });
    const warning = codexGuidanceWarning(observation);
    if (remaining === 24) expect(warning).toBeUndefined();
    else {
      expect(warning).toContain(target);
      expect(warning).toContain(`${remaining} bytes left`);
      expect(warning).toContain(parent);
      expect(warning).not.toContain(join(root, "AGENTS.md"));
    }
  });

  it("reports the seat override even if the override file is empty", () => {
    const override = join(dirname(target), "AGENTS.override.md");
    write(override, "");
    configuration({ project_doc_max_bytes: 72 });
    expect(codexGuidanceWarning(observation)).toContain(`Codex selects ${override}`);
  });

  it.each([
    ["empty", ""],
    ["whitespace-only", "\u0085\t\n"],
    ["whitespace within the remaining byte window", "\u00a0".repeat(12) + "outside the window"],
  ])("skips an ancestor override that is %s without falling back", (_label, contents) => {
    write(join(project, ".git"), "");
    write(join(project, "AGENTS.md"), "a".repeat(12));
    const parent = join(project, "nested");
    write(join(parent, "AGENTS.override.md"), contents);
    write(join(parent, "AGENTS.md"), "must not load");
    target = join(parent, "seat", "AGENTS.md");
    write(target, "é".repeat(12));
    recordCodexGuidanceWrite(observation, target, 24);
    configuration({ project_doc_max_bytes: 36 });

    expect(codexGuidanceWarning(observation)).toBeUndefined();
  });

  it.each([["a BOM", "\ufeff"], ["a partial UTF-8 character", "  é"]])(
    "charges the byte window when it contains %s", (_label, contents) => {
      write(join(project, ".git"), "");
      write(join(project, "AGENTS.md"), contents);
      configuration({ project_doc_max_bytes: 3 });

      expect(codexGuidanceWarning(observation)).toContain("0 bytes left");
    },
  );

  it("ignores invalid configured fallback entries while retaining valid ones in order", () => {
    write(join(project, ".git"), "");
    const fallback = join(project, "TEAM.md");
    write(fallback, "a".repeat(12));
    write(join(project, "NEXT.md"), "b".repeat(200));
    configuration({
      project_doc_max_bytes: 30,
      project_doc_fallback_filenames: ["", ".", "..", "nested/GUIDE.md", "nul\0name", "TEAM.md", "TEAM.md", "NEXT.md"],
    });

    const warning = codexGuidanceWarning(observation);
    expect(warning).toContain("18 bytes left");
    expect(warning).toContain(fallback);
    expect(warning).not.toContain("NEXT.md");
  });

  it("counts the first selected fallback in a parent below a custom project marker", () => {
    write(join(project, ".project-root"), "");
    write(join(project, "README.md"), "ignored");
    const fallback = join(project, "TEAM_GUIDE.md");
    write(fallback, "x".repeat(12));
    write(join(project, "OTHER_GUIDE.md"), "ignored");
    configuration({ project_doc_max_bytes: 26, project_root_markers: [".project-root"],
      project_doc_fallback_filenames: ["TEAM_GUIDE.md", "OTHER_GUIDE.md"] }, [
      { name: { type: "user" }, config: { project_root_markers: [".project-root"] } },
    ]);
    const warning = codexGuidanceWarning(observation);
    expect(warning).toContain("14 bytes left");
    expect(warning).toContain(fallback);
    expect(warning).not.toContain("OTHER_GUIDE.md");
  });

  it("warns when a path-style root marker brings an ancestor file inside the budget", () => {
    write(join(project, ".project", "root"), "");
    const parent = join(project, "AGENTS.md");
    write(parent, "a".repeat(30_000));
    write(join(root, "AGENTS.md"), "outside project");
    write(target, "b".repeat(40_000));
    recordCodexGuidanceWrite(observation, target, 40_000);
    configuration({ project_doc_max_bytes: 65_536 }, [
      { name: { type: "user" }, config: { project_root_markers: [".project/root"] } },
    ]);

    const warning = codexGuidanceWarning(observation);
    expect(warning).toContain("35536 bytes left under its 65536-byte project_doc_max_bytes limit");
    expect(warning).toContain(parent);
    expect(warning).not.toContain(join(root, "AGENTS.md"));
  });

  it("uses the account root markers when the trusted project overrides them in the effective config", () => {
    write(join(project, ".git"), "gitdir: /fixture");
    const parent = join(project, "AGENTS.md");
    write(parent, "a".repeat(700));
    write(target, "b".repeat(400));
    recordCodexGuidanceWrite(observation, target, 400);
    configuration({ project_doc_max_bytes: 1000, project_root_markers: [] }, [
      { name: { type: "project" }, config: { project_root_markers: [] } },
      { name: { type: "user" }, config: { project_root_markers: [".git"] } },
    ]);
    expect(codexGuidanceWarning(observation)).toEqual(expect.stringContaining("300 bytes left"));
    expect(codexGuidanceWarning(observation)).toContain(parent);
  });

  it("preserves the highest enabled non-project markers, even an empty list", () => {
    write(join(project, ".git"), "gitdir: /fixture");
    write(join(project, "AGENTS.md"), "a".repeat(20));
    configuration({ project_doc_max_bytes: 24, project_root_markers: [".git"] }, [
      { name: { type: "legacyManagedConfigTomlFromFile" }, disabledReason: "disabled", config: { project_root_markers: [".git"] } },
      { name: { type: "sessionFlags" }, config: { project_root_markers: [] } },
      { name: { type: "project" }, config: { project_root_markers: [".git"] } },
      { name: { type: "user" }, config: { project_root_markers: [".git"] } },
    ]);
    expect(codexGuidanceWarning(observation)).toBeUndefined();
  });

  it("keeps the configured budget and default discovery when merged markers are null", () => {
    write(join(project, ".git"), "gitdir: /fixture");
    write(join(project, "AGENTS.md"), "a".repeat(12));
    configuration({ project_doc_max_bytes: 30, project_root_markers: null }, []);
    expect(codexGuidanceWarning(observation)).toContain("18 bytes left");
  });

  it("checks only the seat directory when there is no project root", () => {
    write(join(project, "AGENTS.md"), "not selected".repeat(12));
    configuration({ project_doc_max_bytes: 24, project_root_markers: [".no-codex-guidance-fixture-root"] }, [
      { name: { type: "user" }, config: { project_root_markers: [".no-codex-guidance-fixture-root"] } },
    ]);
    expect(codexGuidanceWarning(observation)).toBeUndefined();
  });

  it("reports a zero cap as disabling project instructions", () => {
    configuration({ project_doc_max_bytes: 0 });
    expect(codexGuidanceWarning(observation)).toContain("loads no project instructions");
  });

  it("uses the default only as a warning threshold when the effective settings are unverified", () => {
    observation.configuration = { reason: "the launch wrapper changes the settings" };
    write(join(project, ".git"), "");
    const parent = join(project, "AGENTS.md");
    write(parent, "a".repeat(32 * 1024 - 24));
    expect(codexGuidanceWarning(observation)).toBeUndefined();
    write(parent, "a".repeat(32 * 1024 - 23));
    const warning = codexGuidanceWarning(observation);
    expect(warning).toContain(target);
    expect(warning).toContain("default 32 KiB");
    expect(warning).toContain("launch wrapper");
    expect(warning).toContain("the written file plus 32745 bytes of earlier project instructions under default discovery");
  });

  it("names the file alone when its measured size exceeds the default", () => {
    recordCodexGuidanceWrite(observation, target, 32 * 1024 + 1);
    expect(codexGuidanceWarning(observation)).toContain("the written file alone exceeds Codex's default 32 KiB limit");
  });
});
