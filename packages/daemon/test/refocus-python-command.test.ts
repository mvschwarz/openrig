import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const scripts = path.resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/scripts");
const { spawnPython } = createRequire(import.meta.url)(path.join(scripts, "python-command.cjs"));
const roots: string[] = [];
const explicitPython = process.env.PYTHON;
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  if (explicitPython === undefined) delete process.env.PYTHON; else process.env.PYTHON = explicitPython;
});

function tempRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "refocus-python-"));
  roots.push(root);
  return root;
}

describe("refocus trace interpreter", () => {
  it.skipIf(process.platform !== "win32")("finds a Windows Python installed without python3", () => {
    // A python.org or distribution install that puts only python.exe on PATH; Node stands in for it.
    const bin = tempRoot();
    fs.copyFileSync(process.execPath, path.join(bin, "python.exe"));
    delete process.env.PYTHON;
    const result = spawnPython(["-e", "process.stdout.write('found')"], { env: { ...process.env, PATH: bin }, encoding: "utf8", timeout: 10000 });
    expect(result.error).toBeUndefined();
    expect(result.stdout).toBe("found");
  });

  it("uses PYTHON exactly and does not try another interpreter after it fails", () => {
    process.env.PYTHON = process.execPath;
    expect(spawnPython(["-e", "process.exit(7)"], { encoding: "utf8", timeout: 10000 }).status).toBe(7);
    process.env.PYTHON = path.join(tempRoot(), "missing-python");
    expect(spawnPython([], { timeout: 10000 }).error?.code).toBe("ENOENT");
  });

  it("delivers a trace of non-ASCII notes whatever the system code page", () => {
    const root = tempRoot();
    const work = path.join(root, "missions", "owned");
    fs.mkdirSync(work, { recursive: true });
    for (const [dir, intent] of [[root, "root goal"], [work, "保留原始内容 Ω"]]) {
      fs.writeFileSync(path.join(dir, "NOTES.md"), `---\nintent: ${intent}\n---\nnotes\n`);
      fs.writeFileSync(path.join(dir, "SPEC.md"), `---\nintent: ${intent}\n---\n`);
    }
    const env: NodeJS.ProcessEnv = { ...process.env, OPENRIG_HOME: root, OPENRIG_SESSION_NAME: "owned@fixture", OPENRIG_REFOCUS_NOW: "1",
      OPENRIG_REFOCUS_TREES: "work", OPENRIG_REFOCUS_WORK_PACKET: "0", OPENRIG_REFOCUS_WORK_NODE: work, OPENRIG_WORKSPACE_ROOT: root,
      OPENRIG_REFOCUS_CONTENT_REF: "", OPENRIG_REFOCUS_CONTENT_FILE: "", OPENRIG_REFOCUS_BUDGET_MS: "20000", OPENRIG_SEAT_PROJECT_DIR: "" };
    delete env.PYTHON;
    delete env.PYTHONIOENCODING;
    delete env.PYTHONUTF8;
    if (process.env.OPENRIG_TEST_PYTHON) env.PYTHON = process.env.OPENRIG_TEST_PYTHON;
    const hook = spawnSync(process.execPath, [path.join(scripts, "refocus.cjs"), "--runtime", "claude"], {
      encoding: "utf8", timeout: 30000, env,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "owned-python" }),
    });
    expect(hook.status, hook.stderr).toBe(0);
    const content = JSON.parse(hook.stdout).hookSpecificOutput.additionalContext;
    expect(content).not.toContain("TRACE GAP");
    expect(content).toContain("保留原始内容 Ω");
  });
});
