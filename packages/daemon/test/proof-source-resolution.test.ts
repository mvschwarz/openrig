import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { EventBus } from "../src/domain/event-bus.js";
import type { ScopeFsDeps } from "../src/domain/scope/scope-view-projection.js";

/** A clock that only file-system calls move, so a stretch without a turn is the same on any machine. */
const { clock, readiness } = vi.hoisted(() => ({ clock: { now: 0, cost: 0 }, readiness: vi.fn() }));
vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const costly = <T extends (...args: never[]) => unknown>(call: T) => vi.fn(((...args: never[]) => { clock.now += clock.cost; return call(...args); }) as unknown as T);
  return { ...actual, existsSync: costly(actual.existsSync), realpathSync: costly(actual.realpathSync as never), lstatSync: costly(actual.lstatSync as never), watch: vi.fn() };
});
// Only the mission read is replaced: these tests choose the paths it notes and what it answers.
vi.mock("../src/domain/proof/judgments.js", async importOriginal => ({
  ...(await importOriginal<typeof import("../src/domain/proof/judgments.js")>()), readProjectReadinessAsync: readiness }));
import { nearestExistingAncestor } from "../src/domain/proof/judgments.js";
import { createCanonicalRead, watchProofSources } from "../src/domain/proof/source-watch.js";

type Listener = (event: string, name: string | null) => void;
let root: string, project: string, missions: string, outside: string;
const write = (file: string, text = "x") => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const revisionOf = (text: string) => createHash("sha256").update(JSON.stringify([["trial", text]])).digest("hex");
/** Until every pending turn and the 40 ms refresh timer have run. */
const settle = () => new Promise(resolve => setTimeout(resolve, 150));

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "proof-resolution-")));
  project = path.join(root, "project"); missions = path.join(project, "missions"); outside = path.join(root, "elsewhere");
  write(path.join(project, "project.yaml"), "kind: project\n");
  write(path.join(missions, "trial", "PROGRESS.md"), "v1");
});
afterEach(() => {
  vi.restoreAllMocks(); vi.mocked(fs.watch).mockReset(); readiness.mockReset(); clock.cost = 0;
  fs.rmSync(root, { recursive: true, force: true });
});

/** Watches opened so far, latest listener per directory. */
function watches() {
  const listeners = new Map<string, Listener>();
  vi.mocked(fs.watch).mockImplementation(((dir: string, _options: unknown, listener: Listener) => {
    listeners.set(dir, listener);
    return { on: vi.fn(), close: vi.fn() };
  }) as unknown as typeof fs.watch);
  return listeners;
}
/** The mission read: notes `paths` and answers with the text PROGRESS.md, or `state`, has at that moment. */
function reads(paths: () => string[], state = () => fs.readFileSync(path.join(missions, "trial", "PROGRESS.md"), "utf8")) {
  readiness.mockImplementation(async (_missions: string, _policy: unknown, _root: unknown, _io: ScopeFsDeps, note: (p: string) => void) => {
    for (const p of paths()) note(p);
    return { missions: [{ name: "trial", revision: state() }] };
  });
}

it("gives each path the answer a full resolution gives, through links inside and outside the project and missing files", () => {
  const real = path.join(project, "real"), trial = path.join(missions, "trial");
  write(path.join(real, "deep", "a.md")); write(path.join(outside, "b.md"));
  const link = (target: string, name: string) => fs.symlinkSync(target, path.join(trial, name));
  link(path.join(real, "deep"), "folder-inside"); link(outside, "folder-outside"); link("../../real", "folder-relative");
  link(path.join(real, "deep", "a.md"), "file-inside.md"); link(path.join(outside, "b.md"), "file-outside.md");
  link(path.join(trial, "folder-inside", "a.md"), "file-through-a-link.md");
  link(path.join(real, "gone"), "broken"); link(path.join(trial, "loop-b"), "loop-a"); link(path.join(trial, "loop-a"), "loop-b");
  fs.symlinkSync(path.join(trial, "folder-inside"), path.join(real, "link-to-a-link"));
  const paths = [
    trial, missions, project, root, path.parse(root).root,
    ...["PROGRESS.md", "missing.md", "missing/deeper/x.md", "PROGRESS.md/under-a-file.md",
      "folder-inside", "folder-inside/a.md", "folder-inside/missing.md", "folder-inside/missing/x.md",
      "folder-outside", "folder-outside/b.md", "folder-outside/missing.md", "folder-relative/deep/a.md",
      "file-inside.md", "file-outside.md", "file-through-a-link.md", "file-inside.md/under-a-linked-file.md",
      "broken", "broken/x.md", "loop-a", "loop-a/x.md", "folder-inside/../PROGRESS.md"].map(name => `${trial}/${name}`),
    path.join(real, "link-to-a-link", "a.md"), path.relative(process.cwd(), path.join(trial, "folder-inside", "a.md")),
  ];
  const full = (p: string) => {
    try {
      const target = path.resolve(p), existing = nearestExistingAncestor(target);
      return existing === null ? null : path.resolve(fs.realpathSync(existing), path.relative(existing, target));
    } catch { return null; }
  };
  const expected = paths.map(p => [p, full(p)]);
  // The answers don't depend on which path of a folder comes first.
  for (const order of [paths, [...paths].reverse()]) {
    const read = createCanonicalRead(), answers = new Map(order.map(p => [p, read(p)]));
    expect(paths.map(p => [p, answers.get(p)])).toEqual(expected);
  }
  // The tree does hold links that move the answer, inside the project and out of it.
  expect(full(path.join(trial, "folder-inside", "a.md"))).toBe(path.join(real, "deep", "a.md"));
  expect(full(path.join(trial, "file-outside.md"))).toBe(path.join(outside, "b.md"));
});

it("gives other work a turn while it resolves the paths of a large read", async () => {
  const files = Array.from({ length: 300 }, (_, i) => path.join(missions, "trial", `folder-${i % 10}`, `${i}.md`));
  for (const file of files) write(file);
  watches(); reads(() => files);
  vi.spyOn(performance, "now").mockImplementation(() => clock.now);
  let running = true, last = 0, longest = 0;
  const tick = () => { longest = Math.max(longest, clock.now - last); last = clock.now; if (running) setImmediate(tick); };
  clock.now = 0; clock.cost = 1; setImmediate(tick);
  const watch = await watchProofSources(missions, vi.fn(), { emit: vi.fn() } as unknown as EventBus);
  running = false; tick();
  try {
    expect(watch.observation()).toEqual({ state: "watching", revision: revisionOf("v1") });
    // 300 paths at 1 ms or more each: resolved in one go they hold the loop for 300 ms or more.
    expect(clock.now).toBeGreaterThanOrEqual(300);
    expect(longest).toBeLessThanOrEqual(50);
  } finally { watch.close(); }
});

// Apart, because a re-pointed link reopens a watch, and that alone already asks for another read.
it.each(["a rewritten state", "a re-pointed link"])("does not lose %s between two turns of the resolution", async change => {
  const first = path.join(project, "first"), second = path.join(project, "second"), evidence = path.join(project, "evidence");
  const files = Array.from({ length: 40 }, (_, i) => path.join(missions, "trial", `${i}.md`));
  for (const file of [...files, path.join(first, "report.md"), path.join(second, "report.md")]) write(file);
  fs.symlinkSync(first, evidence);
  const listeners = watches(), emit = vi.fn();
  const lstat = vi.mocked(fs.lstatSync), original = lstat.getMockImplementation()!;
  // The link's folder is resolved first, so its answer is already kept when the link is re-pointed.
  reads(() => [path.join(evidence, "report.md"), ...files, path.join(evidence, "later.md")]);
  vi.spyOn(performance, "now").mockImplementation(() => clock.now);
  const watch = await watchProofSources(missions, vi.fn(), { emit } as unknown as EventBus);
  try {
    expect(watch.observation()).toEqual({ state: "watching", revision: revisionOf("v1") });
    expect([listeners.has(first), listeners.has(second)]).toEqual([true, false]);

    clock.cost = 1;
    const calls = readiness.mock.calls.length;
    write(path.join(missions, "trial", "PROGRESS.md"), "v2");
    let changed = false;
    // Halfway through the files of this pass, the change comes in the next turn.
    lstat.mockImplementation(((file: string, ...args: never[]) => {
      if (file === files[20] && !changed) {
        changed = true;
        setImmediate(() => {
          expect(readiness).toHaveBeenCalledTimes(calls + 1);
          expect(emit).not.toHaveBeenCalled();
          if (change === "a re-pointed link") {
            fs.unlinkSync(evidence); fs.symlinkSync(second, evidence);
            listeners.get(project)!("rename", "evidence");
          } else {
            write(path.join(missions, "trial", "PROGRESS.md"), "v3");
            listeners.get(missions)!("change", "trial/PROGRESS.md");
          }
        });
      }
      return (original as unknown as (...all: unknown[]) => unknown)(file, ...args);
    }) as unknown as typeof fs.lstatSync);
    listeners.get(missions)!("change", "trial/PROGRESS.md");
    const last = change === "a rewritten state" ? "v3" : "v2";
    await expect.poll(() => watch.observation(), { timeout: 5000 }).toEqual({ state: "watching", revision: revisionOf(last) });
    await settle();
    expect(changed).toBe(true);
    expect(listeners.has(second)).toBe(change === "a re-pointed link");
    // Published once: the interrupted read (the state before the change) never is.
    expect(emit.mock.calls.map(([event]) => event.revision)).toEqual([revisionOf(last)]);
  } finally { lstat.mockImplementation(original); watch.close(); }
});

it("does not lose a change to a file that this read is the first to need, in a folder already watched", async () => {
  const report = path.join(project, "evidence", "report.md"), added = path.join(project, "evidence", "added.md");
  const files = Array.from({ length: 40 }, (_, i) => path.join(missions, "trial", `${i}.md`));
  for (const file of [...files, report]) write(file);
  write(added, "a1");
  const listeners = watches(), emit = vi.fn();
  const lstat = vi.mocked(fs.lstatSync), original = lstat.getMockImplementation()!;
  let needed = false;
  reads(() => [report, ...(needed ? [added] : []), ...files], () => (needed ? fs.readFileSync(added, "utf8") : "before"));
  vi.spyOn(performance, "now").mockImplementation(() => clock.now);
  const watch = await watchProofSources(missions, vi.fn(), { emit } as unknown as EventBus);
  try {
    expect(watch.observation()).toEqual({ state: "watching", revision: revisionOf("before") });
    clock.cost = 1; needed = true;
    let changed = false;
    lstat.mockImplementation(((file: string, ...args: never[]) => {
      if (file === files[20] && !changed) {
        changed = true;
        setImmediate(() => { write(added, "a2"); listeners.get(path.dirname(added))!("change", "added.md"); });
      }
      return (original as unknown as (...all: unknown[]) => unknown)(file, ...args);
    }) as unknown as typeof fs.lstatSync);
    listeners.get(missions)!("change", "trial/PROGRESS.md");
    await expect.poll(() => watch.observation(), { timeout: 5000 }).toEqual({ state: "watching", revision: revisionOf("a2") });
    await settle();
    expect(changed).toBe(true);
    expect(emit.mock.calls.map(([event]) => event.revision)).toEqual([revisionOf("a2")]);
  } finally { lstat.mockImplementation(original); watch.close(); }
});

it("resolves a folder again on the next read", async () => {
  const first = path.join(project, "first"), second = path.join(project, "second"), evidence = path.join(project, "evidence");
  for (const dir of [first, second]) write(path.join(dir, "report.md"));
  fs.symlinkSync(first, evidence);
  const listeners = watches();
  reads(() => [path.join(evidence, "report.md")]);
  const watch = await watchProofSources(missions, vi.fn(), { emit: vi.fn() } as unknown as EventBus);
  try {
    expect([listeners.has(first), listeners.has(second)]).toEqual([true, false]);
    fs.unlinkSync(evidence); fs.symlinkSync(second, evidence);
    listeners.get(project)!("rename", "evidence");
    await expect.poll(() => listeners.has(second), { timeout: 5000 }).toBe(true);
  } finally { watch.close(); }
});
