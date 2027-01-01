import { afterAll, describe, it, expect, vi, beforeEach } from "vitest";
import type { QueueDeps } from "../src/commands/queue.js";
import { createProgram } from "../src/index.js";

// `rig queue tag`: what it sends, and what the person reads back.
vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

function makeDeps(response: { status: number; data: unknown }) {
  const posts: Array<{ path: string; body: unknown }> = [];
  const deps = {
    lifecycleDeps: {} as QueueDeps["lifecycleDeps"],
    clientFactory: () => ({
      post: vi.fn(async (urlPath: string, body: unknown) => { posts.push({ path: urlPath, body }); return response; }),
      get: vi.fn(async () => ({ status: 200, data: {} })),
    }) as unknown as ReturnType<QueueDeps["clientFactory"]>,
  } as QueueDeps;
  return { deps, posts };
}

const initialExitCode = process.exitCode;

describe("rig queue tag", () => {
  let out: string[];
  let errors: string[];
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("OPENRIG_SESSION_NAME", "desk@rig");
    out = [];
    errors = [];
    vi.spyOn(console, "log").mockImplementation((...args) => out.push(args.join(" ")));
    vi.spyOn(console, "error").mockImplementation((...args) => errors.push(args.join(" ")));
    process.exitCode = undefined;
  });
  afterAll(() => { process.exitCode = initialExitCode; });
  const run = (deps: QueueDeps, ...args: string[]) => createProgram({ queueDeps: deps }).parseAsync(["node", "rig", "queue", "tag", ...args]);

  it("sends each --add exactly, and says which tags were added", async () => {
    const { deps, posts } = makeDeps({ status: 200, data: { qitemId: "qitem-1", added: ["pr-3279", "ref:a,b"] } });
    await run(deps, "qitem-1", "--add", "pr-3279", "--add", "ref:a,b");
    expect(posts).toEqual([{ path: "/api/queue/qitem-1/tags", body: { add: ["pr-3279", "ref:a,b"] } }]);
    expect(out).toEqual(["Added to qitem-1: pr-3279, ref:a,b"]);
    expect(process.exitCode).toBeUndefined();
  });

  it("says nothing was added when the row already has every tag", async () => {
    const { deps } = makeDeps({ status: 200, data: { qitemId: "qitem-1", added: [] } });
    await run(deps, "qitem-1", "--add", "pr-3279");
    expect(out).toEqual(["Nothing added: qitem-1 already has pr-3279"]);
  });

  it("sends --expect-filing as the earlier view's filing transition id (none for a row never corrected)", async () => {
    const { deps, posts } = makeDeps({ status: 200, data: { qitemId: "qitem-1", added: ["mission:film"], removed: ["mission:release"], changed: true } });
    await run(deps, "qitem-1", "--remove", "mission:release", "--add", "mission:film", "--expect-filing", "42");
    await run(deps, "qitem-1", "--remove", "mission:release", "--add", "mission:film", "--expect-filing", "none");
    expect(posts).toEqual([
      { path: "/api/queue/qitem-1/tags", body: { add: ["mission:film"], remove: ["mission:release"], expectFilingTransitionId: 42 } },
      { path: "/api/queue/qitem-1/tags", body: { add: ["mission:film"], remove: ["mission:release"], expectFilingTransitionId: null } }]);
  });

  it("sends --remove with --add in one request, and says what changed", async () => {
    const { deps, posts } = makeDeps({ status: 200, data: { qitemId: "qitem-1", added: ["mission:film"], removed: ["mission:release"], changed: true } });
    await run(deps, "qitem-1", "--remove", "mission:release", "--add", "mission:film");
    expect(posts).toEqual([{ path: "/api/queue/qitem-1/tags", body: { add: ["mission:film"], remove: ["mission:release"] } }]);
    expect(out).toEqual(["Changed qitem-1: removed mission:release; added mission:film"]);
    expect(process.exitCode).toBeUndefined();
  });

  it("says the removal didn't happen when an older daemon answers without removed, never Changed", async () => {
    // A daemon from before --remove adds the tags and ignores remove: its answer has added but no removed.
    const { deps } = makeDeps({ status: 200, data: { qitemId: "qitem-1", added: ["mission:film"] } });
    await run(deps, "qitem-1", "--remove", "mission:release", "--add", "mission:film");
    expect(out).toEqual(["Added to qitem-1: mission:film"]);
    expect(errors).toEqual(["Not removed from qitem-1: mission:release. This daemon doesn't take --remove (it's older than this CLI), so nothing was removed."]);
    expect(process.exitCode).toBe(1);
  });

  it("says a correction is already in place, and asks for a tag when given neither flag", async () => {
    const { deps } = makeDeps({ status: 200, data: { qitemId: "qitem-1", added: [], removed: [], changed: false } });
    await run(deps, "qitem-1", "--remove", "mission:release", "--add", "mission:film");
    expect(out).toEqual(["Already so: qitem-1 has mission:film and none of mission:release"]);
    const { deps: none, posts } = makeDeps({ status: 200, data: {} });
    await run(none, "qitem-1");
    expect(posts).toEqual([]); expect(process.exitCode).toBe(1);
    expect(errors.join("\n")).toContain("Give --add <tag>, --remove <tag>, or both.");
  });

  it("fails with the row's current tags when its filing changed since it was read", async () => {
    const { deps } = makeDeps({ status: 409, data: { error: "tags_changed", message: "qitem-1 doesn't have mission:a now, so its filing changed since you read it; nothing was written. Its tags now: [\"mission:c\"].", tags: ["mission:c"] } });
    await run(deps, "qitem-1", "--remove", "mission:a", "--add", "mission:b");
    expect(process.exitCode).toBe(1);
    expect([...out, ...errors].join("\n")).toContain("mission:c");
  });

  it("fails with the daemon's error when the row isn't there", async () => {
    const { deps } = makeDeps({ status: 404, data: { error: "qitem_not_found", message: "qitem qitem-9 not found" } });
    await run(deps, "qitem-9", "--add", "pr-1");
    expect(process.exitCode).toBe(1);
    expect([...out, ...errors].join("\n")).toContain("qitem_not_found");
  });
});
