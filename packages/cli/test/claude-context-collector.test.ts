import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const entry = fileURLToPath(new URL("../src/bin-wrapper.ts", import.meta.url));

function invoke(args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, ["--import", "tsx", entry, "claude-context-collector", ...args], {
    input: JSON.stringify({ session_id: "native-session", session_name: "conversation title",
      context_window: { context_window_size: 200000, used_percentage: 42 },
      rate_limits: { five_hour: { used_percentage: 12, resets_at: "2026-12-07T12:00:00.000Z" } } }),
    encoding: "utf8", env: { ...process.env, ...env }, timeout: 20000,
  });
}

describe("rig claude-context-collector", () => {
  it("collects stdin into seat-keyed context and provider files without a daemon or instance state", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "collector-cli-"));
    roots.push(root);
    const home = path.join(root, "no-instance"), context = path.join(root, "context"), provider = path.join(root, "provider");
    const result = invoke([context, provider], { OPENRIG_HOME: home, OPENRIG_SESSION_NAME: "dev-worker@demo",
      OPENRIG_OCCUPANT_GENERATION: "generation-current", CLAUDE_CODE_AUTO_COMPACT_WINDOW: "150000" });
    expect({ status: result.status, error: result.error, stderr: result.stderr }).toEqual({ status: 0, error: undefined, stderr: "" });
    expect(result.stdout).toBe("");
    expect(fs.readdirSync(context)).toEqual(["dev-worker@demo.json"]);
    expect(JSON.parse(fs.readFileSync(path.join(context, "dev-worker@demo.json"), "utf8"))).toMatchObject({
      session_name: "dev-worker@demo", occupant_generation: "generation-current", session_id: "native-session",
      configured_budget_tokens: 150000, context_window: { used_percentage: 42 }, sampled_at: expect.any(String),
    });
    expect(fs.readdirSync(provider)).toEqual(["dev-worker@demo.json"]);
    expect(fs.existsSync(home)).toBe(false);
  });

  it("preserves the explicit file argument and legacy generation fallback with no provider target", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "collector-cli-"));
    roots.push(root);
    const output = path.join(root, "sample.json");
    const result = invoke([output], { OPENRIG_HOME: path.join(root, "no-instance"), OPENRIG_SESSION_NAME: "",
      OPENRIG_OCCUPANT_GENERATION: "", RIGGED_OCCUPANT_GENERATION: "legacy-generation" });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(output, "utf8"))).toMatchObject({
      session_name: "conversation title", occupant_generation: "legacy-generation", session_id: "native-session",
    });
    expect(fs.readdirSync(root)).toEqual(["sample.json"]);
  });
});
