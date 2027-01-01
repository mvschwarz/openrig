import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { probeReapWorkspace, reapWorkspacePaths } from "../src/domain/seat-reaper-workspace.js";
import { fixture } from "./seat-reaper-fixture.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function repository() {
  const root = mkdtempSync(join(tmpdir(), "seat-reaper-git-")); roots.push(root);
  // Match the production probe: inherited GIT_DIR/CEILING_* must not redirect
  // fixture git commands at an outer repository.
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_CEILING_DIRECTORIES"].includes(key)));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root,
    env: { ...inherited, GIT_MASTER: "1", GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid" }, encoding: "utf8", stdio: "pipe" });
  git("init", "-b", "main"); writeFileSync(join(root, "tracked"), "one\n"); git("add", "tracked"); git("commit", "-m", "fixture");
  git("branch", "upstream"); git("config", "branch.main.remote", "."); git("config", "branch.main.merge", "refs/heads/upstream");
  return { root, git };
}

it.each(["clean", "untracked", "tracked", "unpushed", "missing-upstream"])("classifies a real git repository: %s", async scenario => {
  // Given a private repository with a local upstream reference (no network or push).
  const repo = repository();
  switch (scenario) {
    case "clean": break;
    case "untracked": writeFileSync(join(repo.root, "untracked"), "work"); break;
    case "tracked": writeFileSync(join(repo.root, "tracked"), "changed"); break;
    case "unpushed": writeFileSync(join(repo.root, "tracked"), "two\n"); repo.git("add", "tracked"); repo.git("commit", "-m", "local"); break;
    case "missing-upstream": repo.git("config", "--unset", "branch.main.remote"); break;
    default: throw Error(`unexpected scenario ${scenario}`);
  }
  // When the production git guard reads it.
  const result = await probeReapWorkspace([repo.root]);
  // Then only clean, fully upstream-contained work is safe.
  expect(result).toBe(scenario === "clean" ? "clean" : scenario === "missing-upstream" ? "defer-probe-failed" : "dirty-workspace");
});

it("skips all seats when any workspace repository is dirty", async () => {
  // Given two clean repos, then untracked work in the second repo of one rig.
  const first = repository(), second = repository(); writeFileSync(join(second.root, "untracked"), "precious work");
  const f = fixture(); f.db.prepare("UPDATE rigs SET workspace_json=?").run(JSON.stringify({ workspaceRoot: first.root,
    repos: [{ name: "first", path: first.root }, { name: "second", path: second.root }] }));
  f.db.prepare("UPDATE nodes SET cwd=?").run(first.root);
  f.db.exec(`INSERT INTO nodes(id,rig_id,logical_id,runtime,cwd) SELECT 'a2','r','other','pi',cwd FROM nodes WHERE id='a';
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('b2','a2','other@test','%2');
    INSERT INTO sessions(id,node_id,session_name,status,origin,startup_status) VALUES ('s2','a2','other@test','running','launched','ready');`);
  f.deps.workspaceProbe = paths => probeReapWorkspace(paths);
  // When scanning the rig with the real git probe.
  await f.mature();
  // Then both seats get the rig-level refusal, not just the repo's apparent owner.
  expect(f.stops).toEqual([]);
  expect(new Set(f.events().filter(e => e.decision === "dirty-workspace").map(e => e.nodeId))).toEqual(new Set(["a", "a2"]));
});

it("judges each seat's own cwd independently while retaining shared workspace paths (#5092)", async () => {
  const f = fixture(); f.settings.observe = true;
  f.db.prepare("UPDATE rigs SET workspace_json=?").run(JSON.stringify({ workspaceRoot: "/shared", repos: [{ path: "/shared" }] }));
  f.db.prepare("UPDATE nodes SET cwd=? WHERE id='a'").run("/clean");
  f.db.exec(`INSERT INTO nodes(id,rig_id,logical_id,runtime,cwd) VALUES ('a2','r','other','pi','/dirty');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('b2','a2','other@test','%2');
    INSERT INTO sessions(id,node_id,session_name,status,origin,startup_status) VALUES ('s2','a2','other@test','running','launched','ready');`);
  const checked: string[][] = [];
  f.deps.workspaceProbe = async paths => {
    checked.push([...paths]);
    return paths.includes("/dirty") ? "dirty-workspace" : "clean";
  };

  await f.mature();

  expect(f.events()).toContainEqual(expect.objectContaining({ nodeId: "a", decision: "would-reap-observe" }));
  expect(f.events()).toContainEqual(expect.objectContaining({ nodeId: "a2", decision: "dirty-workspace" }));
  expect(f.events()).not.toContainEqual(expect.objectContaining({ nodeId: "a", decision: "dirty-workspace" }));
  expect(checked.some(paths => paths.length === 1 && paths[0] === "/shared")).toBe(true);
  expect(checked.some(paths => paths.length === 1 && paths[0] === "/clean")).toBe(true);
  expect(f.stops).toEqual([]);
});

it("a failed seat cwd does not end reaping for other seats after three passes (#5092)", async () => {
  const f = fixture(); f.settings.observe = true;
  f.db.prepare("UPDATE nodes SET cwd=? WHERE id='a'").run("/unreadable");
  f.db.exec(`INSERT INTO nodes(id,rig_id,logical_id,runtime,cwd) VALUES ('a2','r','other','pi','/clean');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('b2','a2','other@test','%2');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('g2','a2',1,'g2','fresh');`);
  f.db.prepare(`INSERT INTO sessions(id,node_id,session_name,status,origin,startup_status,resume_token,resume_type)
    VALUES ('s2','a2','other@test','running','launched','ready',?,'pi_session_file')`).run(f.sessionFile);
  f.deps.workspaceProbe = async paths => paths.includes("/unreadable") ? "defer-probe-failed" : "clean";

  await f.mature();

  expect(f.events()).toContainEqual(expect.objectContaining({ nodeId: "a", decision: "defer-probe-failed" }));
  expect(f.events()).toContainEqual(expect.objectContaining({ nodeId: "a2", decision: "would-reap-observe" }));
  expect(f.events().filter(e => e.phase === "terminal")).toEqual([]);
});

it.each(["clean", "defer-probe-failed"] as const)("reads a shared undeclared seat cwd once per pass: %s (#5092)", async verdict => {
  const f = fixture(); f.settings.observe = true;
  f.db.prepare("UPDATE nodes SET cwd=? WHERE id='a'").run("/same");
  f.db.exec(`INSERT INTO nodes(id,rig_id,logical_id,runtime,cwd) VALUES ('a2','r','other','pi','/same');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('b2','a2','other@test','%2');
    INSERT INTO sessions(id,node_id,session_name,status,origin,startup_status) VALUES ('s2','a2','other@test','running','launched','ready');`);
  const checked: string[][] = [];
  f.deps.workspaceProbe = async paths => { checked.push([...paths]); return verdict; };

  await f.tick();

  expect(checked).toEqual([["/same"]]);
  if (verdict === "defer-probe-failed") {
    expect(new Set(f.events().filter(e => e.decision === verdict).map(e => e.nodeId))).toEqual(new Set(["a", "a2"]));
  }
});

it("rechecks only the candidate seat's cwd inside its lease (#5092)", async () => {
  const f = fixture();
  f.db.prepare("UPDATE nodes SET cwd=? WHERE id='a'").run("/clean");
  f.db.exec(`INSERT INTO nodes(id,rig_id,logical_id,runtime,cwd) VALUES ('a2','r','other','pi','/dirty');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('b2','a2','other@test','%2');
    INSERT INTO sessions(id,node_id,session_name,status,origin,startup_status) VALUES ('s2','a2','other@test','running','launched','ready');`);
  const checked: string[][] = [];
  f.deps.workspaceProbe = async paths => {
    checked.push([...paths]);
    return paths.includes("/dirty") ? "dirty-workspace" : "clean";
  };

  await f.mature();

  expect(f.stops).toHaveLength(1);
  expect(f.stops[0]).toMatchObject({ seatRef: "worker@test" });
  expect(checked.filter(paths => paths.length === 1 && paths[0] === "/clean").length).toBeGreaterThan(1);
  expect(f.events()).toContainEqual(expect.objectContaining({ nodeId: "a2", decision: "dirty-workspace" }));
});

it("a shared workspace turning dirty during capture still blocks the checked stop (#5092)", async () => {
  const f = fixture();
  f.db.prepare("UPDATE rigs SET workspace_json=?").run(JSON.stringify({ workspaceRoot: "/shared", repos: [{ path: "/shared" }] }));
  f.db.prepare("UPDATE nodes SET cwd=? WHERE id='a'").run("/clean");
  let sharedDirty = false;
  f.deps.workspaceProbe = async paths => paths.includes("/shared") && sharedDirty ? "dirty-workspace" : "clean";
  const capture = f.deps.capture;
  f.deps.capture = async seat => { sharedDirty = true; return capture(seat); };

  await f.mature();

  expect(f.stops).toEqual([]);
  expect(f.events()).toContainEqual(expect.objectContaining({ nodeId: "a", decision: "dirty-workspace" }));
});

it("includes every declared repository plus seat directories and rejects missing workspaces", async () => {
  // Given a normalized workspace block.
  const raw = JSON.stringify({ workspaceRoot: "/workspace", repos: [{ path: "/one" }, { path: "/two" }], knowledgeRoot: "/knowledge" });
  // When collecting the rig-granularity guard scope.
  const paths = reapWorkspacePaths(raw, ["/one", "/extra"]);
  // Then no repo is omitted and lack of any path is a failed probe.
  expect(paths).toEqual(["/one", "/two", "/knowledge", "/extra"]);
  expect(await probeReapWorkspace([])).toBe("defer-probe-failed");
});

// #5092: a seat cwd that is simply not a git repository (e.g. a read-only
// helper folder) has no git state to protect. Treating its deterministic
// "not a git repository" error as a probe failure made every seat in the rig
// defer and tripped the permanent failed-passes stop. It must be skipped, not
// fail the whole probe; genuine git errors (timeout, permission, corruption)
// still defer.
it("skips paths that are not git repositories instead of failing the probe (#5092)", async () => {
  const plain = mkdtempSync(join(tmpdir(), "seat-reaper-nongit-")); roots.push(plain);
  writeFileSync(join(plain, "notes.txt"), "no vcs here");
  const repo = repository();
  expect(await probeReapWorkspace([plain, repo.root])).toBe("clean");
  expect(await probeReapWorkspace([plain])).toBe("clean");
  // A non-repo path must not mask dirty work in a real repository.
  const dirty = repository(); writeFileSync(join(dirty.root, "untracked"), "precious");
  expect(await probeReapWorkspace([plain, dirty.root])).toBe("dirty-workspace");
});

// CodeRabbit major: the parent-discovery wording is also emitted when `.git`
// exists but is invalid. Such a repository must stay uncertain (defer), not be
// skipped as if no repository existed.
it("keeps a damaged or unreadable .git directory uncertain (#5092 review)", async () => {
  const damaged = repository();
  rmSync(join(damaged.root, ".git", "HEAD"), { force: true });
  expect(await probeReapWorkspace([damaged.root])).toBe("defer-probe-failed");

  // An unreadable .git (owner denied) is metadata that exists but cannot be
  // validated; skip this case when running as root, which bypasses modes.
  if (typeof process.geteuid === "function" && process.geteuid() !== 0) {
    const locked = repository();
    chmodSync(join(locked.root, ".git"), 0o000);
    try {
      expect(await probeReapWorkspace([locked.root])).toBe("defer-probe-failed");
    } finally {
      chmodSync(join(locked.root, ".git"), 0o755);
    }
  }
});

// CodeRabbit major: GIT_CEILING_DIRECTORIES can stop discovery above a seat's
// subdirectory and make a real repository look like a non-repo. The probe must
// strip inherited ceilings so git still finds the parent repository; a dirty
// repo under a ceiling must still be reported dirty.
it("strips inherited GIT_CEILING_DIRECTORIES before probing a repository subdirectory (#5092 review)", async () => {
  const repo = repository();
  mkdirSync(join(repo.root, "seat"), { recursive: true });
  writeFileSync(join(repo.root, "seat", "work.txt"), "uncommitted");
  const saved = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = repo.root;
  try {
    expect(await probeReapWorkspace([join(repo.root, "seat")])).toBe("dirty-workspace");
  } finally {
    if (saved === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = saved;
  }
});

// CodeRabbit major: a cwd supplied through a symlink must be canonicalized before
// walking parents, otherwise the lexical walk misses the physical repository's
// `.git` and a damaged repo is mistaken for a non-repo and skipped.
it("walks the physical ancestry through a symlink cwd (#5092 review)", async () => {
  const repo = repository();
  mkdirSync(join(repo.root, "seat"), { recursive: true });
  rmSync(join(repo.root, ".git", "HEAD"), { force: true });
  const linkParent = mkdtempSync(join(tmpdir(), "seat-reaper-link-")); roots.push(linkParent);
  const alias = join(linkParent, "alias");
  symlinkSync(join(repo.root, "seat"), alias, "dir");
  expect(await probeReapWorkspace([alias])).toBe("defer-probe-failed");
});

// #3836 review: inherited repo-location variables (GIT_DIR/GIT_WORK_TREE/…) can point the
// probe at another clean repository, reporting a dirty workspace as clean — the destructive
// direction. The probe strips them, so it still reads the workspace it was given.
it("ignores inherited git repo-location variables when probing", async () => {
  const repo = repository();
  writeFileSync(join(repo.root, "untracked"), "work");
  const saved = { GIT_DIR: process.env.GIT_DIR, GIT_WORK_TREE: process.env.GIT_WORK_TREE };
  process.env.GIT_DIR = join(tmpdir(), "elsewhere.git");
  process.env.GIT_WORK_TREE = tmpdir();
  try {
    expect(await probeReapWorkspace([repo.root])).toBe("dirty-workspace");
  } finally {
    if (saved.GIT_DIR === undefined) delete process.env.GIT_DIR; else process.env.GIT_DIR = saved.GIT_DIR;
    if (saved.GIT_WORK_TREE === undefined) delete process.env.GIT_WORK_TREE; else process.env.GIT_WORK_TREE = saved.GIT_WORK_TREE;
  }
});
