import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { explainStudioWorkspace, prepareStudioWorkspace } from "../src/domain/studio-workspace.js";
import { keepStudioNotice, startManagedStudio, StudioWorkspaceNotReady } from "../src/domain/studio-startup.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

// A stand-in SDK tool: answers each verb from answers.json in call order and logs which tool ran with which args.
const FAKE_TOOL = `import fs from "node:fs";
const [verb, ...args] = process.argv.slice(2), dir = process.env.FAKE_SDK, log = dir + "/calls.jsonl";
const prior = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\\n").filter(line => JSON.parse(line).verb === verb).length : 0;
fs.appendFileSync(log, JSON.stringify({ tool: process.argv[1], verb, args }) + "\\n");
const answers = JSON.parse(fs.readFileSync(dir + "/answers.json", "utf8"))[verb] ?? [];
const answer = answers[Math.min(prior, answers.length - 1)] ?? { outcome: "unknown", reason: "no answer for " + verb };
process.stdout.write(JSON.stringify(answer));
if (answer.outcome === "unknown" || answer.supported === false) process.exitCode = 1;
`;
const NEWER = "0.0.6-example.28", OURS = "0.0.6-example.27", OLDER = "0.0.6-example.26";
const DOWNGRADE = { supported: false, errors: [`No supported upgrade edge from ${NEWER}.`,
  "Would downgrade studioApps 0.2.83+example.33 to 0.2.81+example.33. Keep the current component or use explicit code rollback."] };

let root: string;
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true }); });

/** A workspace whose `current` generation is `installed`, optionally one step after `previous`, under this Core's payload.
 *  `upgradeFrom` gives a release's descriptor its compatibility.upgradeFrom, for the payload and for each generation's record. */
function fixture(layout: { payload: string; installed: string; previous?: string; migrations?: unknown[]; pending?: boolean;
  ownTool?: boolean; kept?: string[]; upgradeFrom?: Record<string, string[]>; answers: Record<string, unknown[]> }) {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "studio-workspace-recovery-")));
  const tool = (dir: string) => { fs.mkdirSync(path.join(dir, "tools"), { recursive: true }); fs.writeFileSync(path.join(dir, "tools/studio-release.mjs"), FAKE_TOOL); };
  const sdkRoot = path.join(root, "payload/sdk"); tool(sdkRoot);
  const releaseDescriptor = path.join(root, "payload/release.json");
  const descriptor = (release: string) => ({ release, compatibility: { upgradeFrom: layout.upgradeFrom?.[release] ?? [] } });
  fs.writeFileSync(releaseDescriptor, JSON.stringify(descriptor(layout.payload)));
  const workspace = path.join(root, "studio"), state = path.join(workspace, ".studio-release");
  const generation = (release: string, sha: string, previous: string | null) => {
    const dir = path.join(state, "releases", `${release}-${sha}`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "installed.json"), JSON.stringify({ release, descriptor: descriptor(release), previous, migrations: layout.migrations ?? [], outcome: "done" }));
    return dir;
  };
  const previous = layout.previous ? generation(layout.previous, "bbbbbbbbbbbb", null) : null;
  const current = generation(layout.installed, "aaaaaaaaaaaa", previous);
  if (layout.ownTool !== false) tool(path.join(current, "studioSdk"));
  for (const [index, release] of (layout.kept ?? []).entries()) generation(release, `c${index}cccccccccc`, null);
  fs.symlinkSync(current, path.join(state, "current"));
  fs.symlinkSync("current/installed.json", path.join(state, "installed.json"));
  if (layout.pending) fs.writeFileSync(path.join(state, "pending.json"), "{}");
  fs.writeFileSync(path.join(root, "answers.json"), JSON.stringify(layout.answers));
  const prepare = () => prepareStudioWorkspace({ sdkRoot, workspace, releaseDescriptor, initialConfigFile: path.join(root, "initial.json"),
    coreVersion: "0.7.22", environment: { ...process.env, FAKE_SDK: root } });
  const calls = () => fs.readFileSync(path.join(root, "calls.jsonl"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line) as { tool: string; verb: string; args: string[] });
  return { prepare, calls, workspace, state, current, sdkRoot, releaseDescriptor, payloadTool: path.join(sdkRoot, "tools/studio-release.mjs") };
}

describe("an older Core over a Studio a newer Core upgraded", () => {
  it("rolls back with the SDK's own tool when the kept one-step-back generation is exactly this Core's release, then prepares once more", async () => {
    const studio = fixture({ payload: OURS, installed: NEWER, previous: OURS, answers: {
      inspect: [{ outcome: "observed", release: NEWER }, { outcome: "observed", release: OURS }],
      plan: [DOWNGRADE, { supported: true, runtime: [] }],
      rollback: [{ outcome: "done", release: OURS, codeRollbackOnly: true }],
      apply: [{ outcome: "done", noop: true, release: OURS, runtime: [] }],
    } });
    const result = await studio.prepare();
    expect(result).toMatchObject({ outcome: "done", release: OURS, rolledBack: { from: NEWER, to: OURS } });
    expect(result.explanation).toBeUndefined();
    const calls = studio.calls();
    expect(calls.map(call => call.verb)).toEqual(["inspect", "plan", "rollback", "inspect", "plan", "apply"]);
    expect(calls[2]).toEqual({ tool: path.join(studio.current, "studioSdk/tools/studio-release.mjs"), verb: "rollback", args: ["--workspace", studio.workspace] });
    expect(calls.filter(call => call.verb !== "rollback").every(call => call.tool === studio.payloadTool)).toBe(true);
  });

  it("uses the payload's tool for that rollback when the current generation carries none", async () => {
    const studio = fixture({ payload: OURS, installed: NEWER, previous: OURS, ownTool: false, answers: {
      inspect: [{ outcome: "observed", release: NEWER }, { outcome: "observed", release: OURS }],
      plan: [DOWNGRADE, { supported: true, runtime: [] }],
      rollback: [{ outcome: "done", release: OURS }], apply: [{ outcome: "done", noop: true, release: OURS, runtime: [] }],
    } });
    expect((await studio.prepare()).rolledBack).toEqual({ from: NEWER, to: OURS });
    expect(studio.calls().find(call => call.verb === "rollback")?.tool).toBe(studio.payloadTool);
  });

  it("does not take a rollback the SDK answers with another release; the result is not ready", async () => {
    const studio = fixture({ payload: OURS, installed: NEWER, previous: OURS, answers: {
      inspect: [{ outcome: "observed", release: NEWER }], plan: [DOWNGRADE], rollback: [{ outcome: "done", release: NEWER, canceledStagingOnly: true }],
    } });
    const result = await studio.prepare();
    expect(result.outcome).toBe("unknown");
    expect(studio.calls().map(call => call.verb)).toEqual(["inspect", "plan", "rollback"]);
  });

  it("when the preparation after a rollback still fails, says both: Core rolled Studio back, and why Studio still can't start", async () => {
    const studio = fixture({ payload: OURS, installed: NEWER, previous: OURS, answers: {
      inspect: [{ outcome: "observed", release: NEWER }, { outcome: "observed", release: OURS }],
      plan: [DOWNGRADE, { supported: true, runtime: [] }],
      rollback: [{ outcome: "done", release: OURS }],
      apply: [{ outcome: "unknown", reason: "Another release operation owns operation.lock." }],
    } });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    // Only what preparation reads; Studio never gets as far as starting.
    const error = await startManagedStudio({ payload: { sdkRoot: studio.sdkRoot, uiEntry: path.join(root, "unused"), releaseDescriptor: studio.releaseDescriptor },
      studioDir: studio.workspace, roots: {}, coreVersion: "0.7.22", environment: { ...process.env, FAKE_SDK: root },
    } as unknown as Parameters<typeof startManagedStudio>[0]).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(StudioWorkspaceNotReady);
    expect(error).toMatchObject({ notice: `Rolled Studio back from ${NEWER} to ${OURS}, the kept release this Core ships.`,
      reason: "Another release operation owns operation.lock." });
    expect(log).toHaveBeenCalledWith(`[studio] rolled Studio back from ${NEWER} to ${OURS}, the kept release this Core ships`);
    expect(studio.calls().map(call => call.verb)).toEqual(["inspect", "plan", "rollback", "inspect", "plan", "apply"]);
  });

  it("when Studio's own helpers then fail to start after a rollback, the error still says Core rolled Studio back", async () => {
    const studio = fixture({ payload: OURS, installed: NEWER, previous: OURS, answers: {
      inspect: [{ outcome: "observed", release: NEWER }, { outcome: "observed", release: OURS }],
      plan: [DOWNGRADE, { supported: true, runtime: [] }],
      rollback: [{ outcome: "done", release: OURS }], apply: [{ outcome: "done", noop: true, release: OURS }],
    } });
    // Preparation succeeds; the Studio SDK helper exits before it is ready.
    fs.writeFileSync(path.join(studio.workspace, "studio.json"), JSON.stringify({ appsRoot: path.join(root, "apps") }));
    fs.writeFileSync(path.join(studio.current, "studioSdk/tools/studio.mjs"), "process.exit(3);\n");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = await startManagedStudio({ payload: { sdkRoot: studio.sdkRoot, uiEntry: path.join(root, "unused"), releaseDescriptor: studio.releaseDescriptor },
      studioDir: studio.workspace, roots: {}, coreVersion: "0.7.22", environment: { ...process.env, FAKE_SDK: root }, signIn: {}, onError: () => {},
    } as unknown as Parameters<typeof startManagedStudio>[0]).catch((thrown: unknown) => thrown);
    expect(error).not.toBeInstanceOf(StudioWorkspaceNotReady);
    expect(error).toMatchObject({ message: "Studio SDK exited (3)", notice: `Rolled Studio back from ${NEWER} to ${OURS}, the kept release this Core ships.` });
    expect(log.mock.calls[0]).toEqual([`[studio] rolled Studio back from ${NEWER} to ${OURS}, the kept release this Core ships`]);
  });

  it("carries studio.json's mirrors into the UI's config, as it does its roots", async () => {
    const studio = fixture({ payload: OURS, installed: OURS, answers: { inspect: [{ outcome: "observed", release: OURS }], plan: [{ supported: true, runtime: [] }],
      apply: [{ outcome: "done", noop: true, release: OURS }] } });
    const mirrors = { "m:laptop:writing": "/srv/media/writing" };
    fs.writeFileSync(path.join(studio.workspace, "studio.json"), JSON.stringify({ appsRoot: path.join(root, "apps"), mirrors }));
    // The SDK helper exits at once, after the UI's config is written.
    fs.writeFileSync(path.join(studio.current, "studioSdk/tools/studio.mjs"), "process.exit(3);\n");
    await startManagedStudio({ payload: { sdkRoot: studio.sdkRoot, uiEntry: path.join(root, "unused"), releaseDescriptor: studio.releaseDescriptor },
      studioDir: studio.workspace, roots: {}, coreVersion: "0.7.22", environment: { ...process.env, FAKE_SDK: root }, signIn: {}, onError: () => {},
    } as unknown as Parameters<typeof startManagedStudio>[0]).catch(() => null);
    const ui = JSON.parse(fs.readFileSync(path.join(studio.workspace, ".runtime/core/studio-ui.json"), "utf8"));
    expect(ui.mirrors).toEqual(mirrors);
  });

  it.each([
    ["the kept generation is another release, one this Core upgrades from", { previous: OLDER, upgradeFrom: { [OURS]: [OLDER] } },
      { reason: `Studio here was upgraded to ${NEWER} by a newer OpenRig Core; this Core ships ${OURS} and does not downgrade it. Reinstall the newer Core, or roll Studio's code back one step, to ${OLDER}. Core keeps trying Studio, and then upgrades it to ${OURS} by itself.` }],
    ["the kept generation is another release this Core does not upgrade from", { previous: OLDER },
      { reason: `Studio here was upgraded to ${NEWER} by a newer OpenRig Core; this Core ships ${OURS} and does not downgrade it. Reinstall the newer Core.` }],
    ["a migration is recorded", { previous: OURS, migrations: [{ id: "m1" }] },
      { reason: `Studio here was upgraded to ${NEWER} by a newer OpenRig Core; this Core ships ${OURS} and does not downgrade it. Reinstall the newer Core.` }],
    ["a staging checkpoint exists", { previous: OURS, pending: true },
      { reason: `Studio here was upgraded to ${NEWER} by a newer OpenRig Core; this Core ships ${OURS} and does not downgrade it. Reinstall the newer Core.` }],
  ])("rolls nothing back when %s, and names both releases", async (_name, layout, explanation) => {
    const studio = fixture({ payload: OURS, installed: NEWER, ...layout, answers: { inspect: [{ outcome: "observed", release: NEWER }], plan: [DOWNGRADE] } });
    const result = await studio.prepare();
    expect(studio.calls().map(call => call.verb)).toEqual(["inspect", "plan"]);
    expect(result.rolledBack).toBeUndefined();
    const tool = path.join(studio.current, "studioSdk/tools/studio-release.mjs");
    expect(result.explanation).toEqual("upgradeFrom" in layout
      ? { ...explanation, command: `node "${tool}" rollback --workspace "${studio.workspace}"` } : explanation);
  });
});

// As the Studio SDK leaves it: a 0.0.6 Studio upgraded to 0.0.13, then an older Core, which ships 0.0.9. 0.0.9 and
// 0.0.13 carry the same component versions, so the SDK's plan says only that there is no upgrade edge, never "Would downgrade".
describe("an older Core over a Studio a newer Core upgraded with the same components", () => {
  const V4 = "0.0.4-example.27", V6 = "0.0.6-example.27", V9 = "0.0.9-example.28", V13 = "0.0.13-example.28";
  const WALK = { payload: V9, installed: V13, previous: V6,
    upgradeFrom: { [V9]: [V6, V4], [V13]: ["0.0.12-example.28", "0.0.11-example.28", V9, V6, V4] },
    // The plan's refusal, as the SDK prints it for this workspace.
    answers: { inspect: [{ outcome: "observed", release: V13 }], plan: [{ supported: false, errors: [`No supported upgrade edge from ${V13}.`] }] } };
  const REASON = `Studio here was upgraded to ${V13} by a newer OpenRig Core; this Core ships ${V9} and does not downgrade it. `
    + `Reinstall the newer Core, or roll Studio's code back one step, to ${V6}. Core keeps trying Studio, and then upgrades it to ${V9} by itself.`;

  it("names the reason, that rolling back one step fixes it, and the SDK's rollback command; rolls nothing back itself", async () => {
    const studio = fixture(WALK);
    const result = await studio.prepare();
    expect(studio.calls().map(call => call.verb)).toEqual(["inspect", "plan"]);
    expect(result.rolledBack).toBeUndefined();
    expect(result.explanation).toEqual({ reason: REASON,
      command: `node "${path.join(studio.current, "studioSdk/tools/studio-release.mjs")}" rollback --workspace "${studio.workspace}"` });
  });

  it("carries that reason and command to /healthz and the entry page", async () => {
    const studio = fixture(WALK);
    const error = await startManagedStudio({ payload: { sdkRoot: studio.sdkRoot, uiEntry: path.join(root, "unused"), releaseDescriptor: studio.releaseDescriptor },
      studioDir: studio.workspace, roots: {}, coreVersion: "0.7.18", environment: { ...process.env, FAKE_SDK: root },
    } as unknown as Parameters<typeof startManagedStudio>[0]).catch((thrown: unknown) => thrown) as StudioWorkspaceNotReady;
    expect(error).toBeInstanceOf(StudioWorkspaceNotReady);
    const command = `node "${path.join(studio.current, "studioSdk/tools/studio-release.mjs")}" rollback --workspace "${studio.workspace}"`;
    expect(error).toMatchObject({ reason: REASON, command });
    // The entry Core's start writes from that error (index.ts), served by Core's own routes.
    const db = createFullTestDb();
    try {
      const { app } = createTestApp(db, { appDeps: { webUiEnabled: true, studioEntry: { state: "failed", reason: error.reason, command: error.command } } });
      expect((await (await app.request("http://127.0.0.1/healthz")).json()).studio).toEqual({ state: "failed", reason: REASON, command });
      // The entry page answers this computer: a loopback TCP peer.
      const page = await app.request("http://127.0.0.1/", {}, { incoming: { socket: { remoteAddress: "127.0.0.1" } } });
      expect(page.status).toBe(503);
      expect(await page.text()).toBe(`Studio is unavailable. ${REASON}\nRun: ${command}`);
    } finally { db.close(); }
  });

  it("when one step back is a release this Core doesn't upgrade from, gives the reason and what to do instead, with no command", async () => {
    const studio = fixture({ ...WALK, previous: "0.0.3-example.25" });
    expect((await studio.prepare()).explanation).toEqual({
      reason: `Studio here was upgraded to ${V13} by a newer OpenRig Core; this Core ships ${V9} and does not downgrade it. Reinstall the newer Core.` });
  });

  // The SDK adds the missing-config error beside the no-edge one; a code rollback doesn't restore configuration.
  const MISSING = "studio.json was removed or is missing. Keep that deletion; reconcile the required workspace configuration explicitly before upgrading.";
  it.each([
    ["one step back helps the version", {}, `Reinstall the newer Core, or roll Studio's code back one step, to ${V6}. That changes only the code's release. The Studio SDK also reports: ${MISSING}`, true],
    ["one step back doesn't help", { previous: "0.0.3-example.25" }, `Reinstall the newer Core. The Studio SDK also reports: ${MISSING}`, false],
  ])("keeps the SDK's other errors beside the reason, and promises no upgrade by itself, when %s", async (_name, layout, tail, command) => {
    const studio = fixture({ ...WALK, ...layout, answers: { ...WALK.answers, plan: [{ supported: false, errors: [`No supported upgrade edge from ${V13}.`, MISSING] }] } });
    const result = await studio.prepare();
    expect(studio.calls().map(call => call.verb)).toEqual(["inspect", "plan"]);
    expect(result.explanation).toEqual({ reason: `Studio here was upgraded to ${V13} by a newer OpenRig Core; this Core ships ${V9} and does not downgrade it. ${tail}`,
      ...(command ? { command: `node "${path.join(studio.current, "studioSdk/tools/studio-release.mjs")}" rollback --workspace "${studio.workspace}"` } : {}) });
  });

  it("when nothing says the installed release came after this Core's, passes the SDK's words through", async () => {
    // An older release this Core simply has no edge from: its descriptor doesn't list this Core's release.
    const studio = fixture({ ...WALK, upgradeFrom: { [V9]: [V6, V4], [V13]: [V6] } });
    expect((await studio.prepare()).explanation).toEqual({ reason: `No supported upgrade edge from ${V13}.` });
  });
});

describe("a newer Core over a Studio rolled back to an older release", () => {
  const BLOCKED = { outcome: "unknown", reason: "This code generation already exists; inspect it and the current pointer before retrying." };

  it("names the kept copy and the exact command that moves it aside", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-02T03:04:05.678Z"));
    const studio = fixture({ payload: NEWER, installed: OURS, kept: [NEWER, OLDER], answers: {
      inspect: [{ outcome: "observed", release: OURS }], plan: [{ supported: true, runtime: [] }], apply: [BLOCKED],
    } });
    const kept = path.join(studio.state, "releases", `${NEWER}-c0cccccccccc`);
    expect((await studio.prepare()).explanation).toEqual({
      reason: `A Studio code folder for ${NEWER} already exists here, so the Studio SDK refused to create it again. Move that folder aside and restart Core.`,
      command: `mv "${kept}" "${kept}.kept-20260102T0304Z" && rig daemon stop && rig daemon start`,
    });
  });

  it("gives the reason without a command when the kept copy is not exactly one folder", async () => {
    const studio = fixture({ payload: NEWER, installed: OURS, kept: [NEWER, NEWER], answers: {
      inspect: [{ outcome: "observed", release: OURS }], plan: [{ supported: true, runtime: [] }], apply: [BLOCKED],
    } });
    expect((await studio.prepare()).explanation).toEqual({
      reason: `A Studio code folder for ${NEWER} already exists here, so the Studio SDK refused to create it again.` });
  });
});

it("passes any other failure through as the SDK's own words, with no command", () => {
  const facts = { workspace: "/w", release: OURS, installed: OURS, canRollBack: false, tool: "/t", kept: [] };
  expect(explainStudioWorkspace({ outcome: "unknown", reason: "Another release operation owns operation.lock." }, facts))
    .toEqual({ reason: "Another release operation owns operation.lock." });
  expect(explainStudioWorkspace({ supported: false, errors: ["studio.json was removed or is missing.", "Installed state is unknown."] }, facts))
    .toEqual({ reason: "studio.json was removed or is missing. Installed state is unknown." });
});

describe("Core's Studio entry after a rollback", () => {
  const notice = "Rolled Studio back from B to A, the kept release this Core ships.";
  it("carries the notice through every later failure and each retry's start, and shows it once at ready", () => {
    const withNotice = keepStudioNotice();
    expect(withNotice({ state: "starting" })).toEqual({ state: "starting" });
    expect(withNotice({ state: "failed", reason: "Another release operation owns operation.lock." }, Object.assign(new Error("x"), { notice })))
      .toEqual({ state: "failed", notice, reason: "Another release operation owns operation.lock." });
    expect(withNotice({ state: "starting" })).toEqual({ state: "starting", notice, reason: "Another release operation owns operation.lock." });
    // The retry finds nothing left to roll back, then fails some other way.
    expect(withNotice({ state: "failed" }, new Error("Studio SDK exited (3)"))).toEqual({ state: "failed", notice });
    expect(withNotice({ state: "starting" })).toEqual({ state: "starting", notice });
    expect(withNotice({ state: "ready", url: "http://127.0.0.1:9440" }, { uiUrl: "http://127.0.0.1:9440" })).toEqual({ state: "ready", url: "http://127.0.0.1:9440", notice });
    expect(withNotice({ state: "starting" })).toEqual({ state: "starting" });
  });

  it("keeps the last failure's reason and command through each retry's start, so the entry doesn't flip back to plain starting", () => {
    const keep = keepStudioNotice();
    const failed = { state: "failed" as const, reason: "No supported upgrade edge from B.", command: "node \"/t\" rollback --workspace \"/w\"" };
    expect(keep({ state: "starting" })).toEqual({ state: "starting" });
    expect(keep(failed, new Error("x"))).toEqual(failed);
    expect(keep({ state: "starting" })).toEqual({ ...failed, state: "starting" });
    // A later failure replaces it; one with no reason leaves nothing to carry.
    expect(keep({ state: "failed", reason: "Another release operation owns operation.lock." })).toEqual({ state: "failed", reason: "Another release operation owns operation.lock." });
    expect(keep({ state: "starting" })).toEqual({ state: "starting", reason: "Another release operation owns operation.lock." });
    expect(keep({ state: "failed" }, new Error("Studio SDK exited (3)"))).toEqual({ state: "failed" });
    expect(keep({ state: "starting" })).toEqual({ state: "starting" });
    // Ready drops it.
    keep(failed);
    expect(keep({ state: "ready", url: "http://127.0.0.1:9440" })).toEqual({ state: "ready", url: "http://127.0.0.1:9440" });
    expect(keep({ state: "starting" })).toEqual({ state: "starting" });
  });

  it("shows a notice the ready runtime carries itself", () => {
    expect(keepStudioNotice()({ state: "ready", url: "http://127.0.0.1:9440" }, { notice })).toEqual({ state: "ready", url: "http://127.0.0.1:9440", notice });
  });
});
