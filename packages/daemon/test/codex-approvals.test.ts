import { describe, expect, it } from "vitest";
import {
  CODEX_REVIEWER_PERSON_OVERRIDE, codexConfiguredReviewer, codexRetiredUntrusted, codexReviewerArg,
} from "../src/domain/codex-approvals.js";
import type { CodexVisibleLayer } from "../src/domain/codex-core-plugin-install.js";

// Which launches name the person as Codex's approvals reviewer, which config files already name one, and which Codex
// versions refuse the untrusted approval policy (retired in Codex 0.149.0).

const REVIEWER = ` -c '${CODEX_REVIEWER_PERSON_OVERRIDE}'`;

describe("the reviewer decision and the untrusted version gate", () => {
  const read = (path: string, content: string): CodexVisibleLayer => ({ name: path, path, state: "read", content });

  it("names the file that sets the reviewer at its top level or for the selected profile", () => {
    expect(codexConfiguredReviewer([read("/a", 'model = "x"\n'), read("/b", 'approvals_reviewer = "user"\n')])).toBe("/b");
    expect(codexConfiguredReviewer([read("/a", '[profiles.work]\napprovals_reviewer = "auto_review"\n')], "work")).toBe("/a");
    expect(codexConfiguredReviewer([read("/a", 'profile = "work"\n[profiles.work]\napprovals_reviewer = "auto_review"\n')])).toBe("/a");
    expect(codexConfiguredReviewer([read("/a", '[profiles.work]\napprovals_reviewer = "auto_review"\n')], "home")).toBeUndefined();
    expect(codexConfiguredReviewer([read("/a", '[apps._default]\napprovals_reviewer = "auto_review"\n')])).toBeUndefined();
    // A file that can't be read or parsed can't say, so the floor's promise stands.
    expect(codexConfiguredReviewer([read("/a", "not = [toml"), { name: "/b", path: "/b", state: "unreadable", reason: "EACCES" }])).toBeUndefined();
  });

  it("counts a project file's reviewer only at its top level: Codex drops profile and [profiles] from project files", () => {
    const project = (path: string, content: string): CodexVisibleLayer => ({ ...read(path, content), project: true });
    expect(codexConfiguredReviewer([project("/p", '[profiles.work]\napprovals_reviewer = "auto_review"\n')], "work")).toBeUndefined();
    expect(codexConfiguredReviewer([project("/p", 'profile = "work"\n[profiles.work]\napprovals_reviewer = "auto_review"\n')])).toBeUndefined();
    expect(codexConfiguredReviewer([project("/p", 'approvals_reviewer = "auto_review"\n')])).toBe("/p");
  });

  it("adds the person only for the floor and on-request", () => {
    expect(codexReviewerArg("floor", [])).toBe(REVIEWER);
    expect(codexReviewerArg("on-request", [])).toBe(REVIEWER);
    for (const approval of ["never", "untrusted", undefined] as const) expect(codexReviewerArg(approval, [])).toBe("");
    expect(codexReviewerArg("floor", [read("/a", 'approvals_reviewer = "auto_review"\n')])).toBe("");
  });

  it("counts Codex 0.149.0 and later as having retired untrusted, but not a 0.149.0 prerelease or an unread version", () => {
    for (const version of ["0.149.0", "0.149.1", "0.149.1-alpha.2", "0.150.0-alpha.1", "0.171.0", "0.180.0", "1.0.0"]) expect(codexRetiredUntrusted(version)).toBe(true);
    for (const version of [undefined, "", "0.148.0", "0.114.0", "0.149.0-alpha.3", "codex"]) expect(codexRetiredUntrusted(version)).toBe(false);
  });
});
