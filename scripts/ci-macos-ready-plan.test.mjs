// The macOS CLI suite is a required check that runs only for a head a maintainer approved; the macOS daemon suite runs
// on main in batches (macos-daemon-main.yml), after merges, and is no pull request's check. These cells test
// the decision for each event shape, and the workflow shapes that keep a required check from passing without a
// test: no `package-tests (daemon|cli)` job on any push, no job-level skip of a required-named job, and a checkout
// bound to the approved head. They read files and run the plan script; nothing reaches GitHub.

import { test } from "node:test";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { copyFileSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tempDir } from "./owned-test-fixtures.mjs";
import path from "node:path";
import YAML from "yaml";
import { MACOS_ENTRIES, MANUAL_ENTRIES, PLACEHOLDER_CHECK, approvalsOfHead, planMacosPackageTests, reconcileMacosPackageTests, reviewRunWindow, githubApi } from "./ci-macos-ready-plan.mjs";

const ROOT = path.join(import.meta.dirname, "..");
const WORKFLOWS = path.join(ROOT, ".github", "workflows");
const HEAD = "a".repeat(40);
const OLDER = "b".repeat(40);
const REQUIRED_MACOS = ["package-tests (cli)"];
// No longer a pull request's check: the macOS daemon suite runs on main (macos-daemon-main.yml). No job may report it.
const RETIRED_MACOS = ["package-tests (daemon)"];

const approval = (overrides = {}) => ({
  action: "submitted",
  review: { id: 19, state: "approved", author_association: "COLLABORATOR", commit_id: HEAD, ...overrides.review },
  pull_request: { number: 7, head: { sha: overrides.head ?? HEAD }, base: { ref: "main" } },
});

const checks = (plan) => plan.matrix.map((entry) => entry.check);

test("an approval of the current head by a maintainer runs the macOS CLI suite for that head", () => {
  for (const author_association of ["OWNER", "MEMBER", "COLLABORATOR"]) {
    const plan = planMacosPackageTests("pull_request_review", approval({ review: { author_association } }));
    assert.equal(plan.eligible, true);
    assert.equal(plan.head, HEAD);
    assert.deepEqual(checks(plan), REQUIRED_MACOS);
    assert.ok(plan.matrix.every((entry) => entry.os === "macos-latest"));
  }
  // The webhook spells the state in lower case; the REST API in upper case. Both are an approval.
  assert.equal(planMacosPackageTests("pull_request_review", approval({ review: { state: "APPROVED" } })).eligible, true);
});

test("readiness for one head never applies to another", () => {
  // The approval names an older commit than the head the pull request has now.
  const plan = planMacosPackageTests("pull_request_review", approval({ review: { commit_id: OLDER } }));
  assert.equal(plan.eligible, false);
  assert.match(plan.reason, new RegExp(`${OLDER}.*${HEAD}`));
  assert.deepEqual(checks(plan), [PLACEHOLDER_CHECK]);
});

test("anything that isn't a counting approval of the current head runs no macOS suite", () => {
  const cases = [
    ["a comment", "pull_request_review", approval({ review: { state: "commented" } })],
    ["changes requested", "pull_request_review", approval({ review: { state: "changes_requested" } })],
    ["a dismissed review", "pull_request_review", { ...approval(), action: "dismissed" }],
    ["an edited review", "pull_request_review", { ...approval(), action: "edited" }],
    ["an approval from someone without write access", "pull_request_review", approval({ review: { author_association: "CONTRIBUTOR" } })],
    ["an approval from a first-time contributor", "pull_request_review", approval({ review: { author_association: "FIRST_TIME_CONTRIBUTOR" } })],
    ["an approval from no association", "pull_request_review", approval({ review: { author_association: "NONE" } })],
    ["an approval with no commit", "pull_request_review", approval({ review: { commit_id: undefined } })],
    ["an approval with a short commit", "pull_request_review", approval({ review: { commit_id: "abc1234" } })],
    ["no head", "pull_request_review", { ...approval(), pull_request: { number: 7 } }],
    ["a push", "push", {}],
    ["a pull request push", "pull_request", { action: "synchronize", pull_request: { head: { sha: HEAD } } }],
    ["a label", "pull_request", { action: "labeled", label: { name: "ready" }, pull_request: { head: { sha: HEAD } } }],
    ["a pull_request_target event", "pull_request_target", approval()],
    ["no event at all", "", {}],
  ];
  for (const [name, eventName, event] of cases) {
    const plan = planMacosPackageTests(eventName, event);
    assert.equal(plan.eligible, false, name);
    assert.equal(plan.head, "", name);
    assert.deepEqual(checks(plan), [PLACEHOLDER_CHECK], name);
  }
});

test("a manual run tests the suites under names no required check uses", () => {
  const manual = planMacosPackageTests("workflow_dispatch", {});
  assert.equal(manual.eligible, false);
  assert.deepEqual(manual.matrix, MANUAL_ENTRIES);
  assert.ok(manual.matrix.every((entry) => entry.os === "macos-latest" && entry.package !== "none"));
  for (const check of checks(manual)) {
    assert.ok(!REQUIRED_MACOS.includes(check), check);
    assert.ok(!check.startsWith("package-tests"), check);
  }
  // The placeholder can never be mistaken for a package suite, and the matrix is never empty.
  assert.ok(!PLACEHOLDER_CHECK.startsWith("package-tests"));
  assert.deepEqual(MACOS_ENTRIES.map((entry) => entry.check), REQUIRED_MACOS);
});

test("every review run and pull_request run queues by PR and head without replacing pending coverage", () => {
  const doc = YAML.parse(readFileSync(path.join(WORKFLOWS, "macos-package-tests.yml"), "utf8"));
  assert.equal(doc.concurrency.queue, "max");
  assert.equal(doc.concurrency["cancel-in-progress"], false);
  const group = doc.concurrency.group;
  // A comment after an approval waits behind the approval's run on that head, not beside it; manual runs are isolated.
  for (const guard of ["(github.event_name == 'pull_request_review' || github.event_name == 'pull_request') && format('pr-{0}-{1}', github.event.pull_request.number, github.event.pull_request.head.sha)",
    "format('run-{0}', github.run_id)"])
    assert.ok(group.includes(guard), guard);
  assert.ok(group.startsWith("macos-package-tests-"));
  assert.ok(doc["run-name"].includes("(github.event_name == 'pull_request_review' || github.event_name == 'pull_request') && format('macOS package tests PR #{0}', github.event.pull_request.number)"));
  for (const job of Object.values(doc.jobs)) assert.equal(job.concurrency, undefined);
});

test("the plan script writes the matrix and head for the workflow", (t) => {
  const dir = tempDir(t, "ci-macos-ready-plan-");
  const planner = path.join(dir, "macOS ready plan.mjs");
  copyFileSync(path.join(ROOT, "scripts", "ci-macos-ready-plan.mjs"), planner);
  const eventPath = path.join(dir, "event.json");
  const outputPath = path.join(dir, "output");
  for (const [event, eligible, head] of [[approval({ review: { state: "commented" } }), "false", ""], [approval({ review: { commit_id: OLDER } }), "false", ""]]) {
    writeFileSync(eventPath, JSON.stringify(event));
    writeFileSync(outputPath, "");
    execFileSync(process.execPath, [planner], {
      env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: "pull_request_review", GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath },
      stdio: "pipe",
    });
    const output = Object.fromEntries(readFileSync(outputPath, "utf8").trim().split("\n").map((line) => {
      const at = line.indexOf("=");
      return [line.slice(0, at), line.slice(at + 1)];
    }));
    assert.equal(output.eligible, eligible);
    assert.equal(output.head, head);
    assert.equal(output.group, undefined);
    assert.deepEqual(JSON.parse(output.matrix), planMacosPackageTests("pull_request_review", event).matrix);
  }
});

const workflow = (name) => YAML.parse(readFileSync(path.join(WORKFLOWS, name), "utf8"));

test("tests.yml no longer runs the macOS suites on a push", () => {
  const job = workflow("tests.yml").jobs["package-tests"];
  assert.deepEqual(job.strategy.matrix.package, ["tui", "ui", "studio"]);
  assert.equal(job["runs-on"], "ubuntu-latest");
  assert.equal(job.strategy.matrix.include, undefined);
});

test("the macOS workflow runs on an approval, its pull request's own events or by hand, and never skips a required-named job", () => {
  const doc = workflow("macos-package-tests.yml");
  // YAML reads the bare key `on` as a string key; it holds the triggers.
  assert.deepEqual(Object.keys(doc.on).sort(), ["pull_request", "pull_request_review", "workflow_dispatch"]);
  assert.deepEqual(doc.on.pull_request_review.types, ["submitted"]);
  // A first-time contributor's review run can't be approved through the API; their pull_request run can.
  assert.deepEqual(doc.on.pull_request, { branches: ["main"], types: ["opened", "synchronize", "reopened"] });
  assert.deepEqual(doc.permissions, { contents: "read" });
  assert.deepEqual(doc.jobs.plan.permissions, { contents: "read", "pull-requests": "read", actions: "write" });
  assert.equal(doc.jobs["package-tests"].permissions, undefined, "suite jobs inherit only contents:read");
  assert.equal(doc.jobs.plan.steps.at(-1).env.GITHUB_TOKEN, "${{ github.token }}");
  assert.equal(doc.jobs.plan.outputs.group, undefined);

  const job = doc.jobs["package-tests"];
  assert.equal(job.if, undefined, "a job-level condition would report a skipped required check as successful");
  assert.equal(job.name, "${{ matrix.check }}");
  assert.deepEqual(job.needs, "plan");
  assert.equal(job.strategy.matrix.include, "${{ fromJSON(needs.plan.outputs.matrix) }}");
  assert.equal(job.concurrency, undefined);
  assert.equal(doc.jobs.plan.steps.at(-1).run, "node scripts/ci-macos-ready-plan.mjs");

  const guard = job.steps.find((step) => step.name === "Check that the checkout is the approved head merged into main");
  assert.ok(guard, "the checkout is checked against the approved head");
  assert.equal(guard.env.APPROVED_HEAD, "${{ needs.plan.outputs.head }}");
  assert.match(guard.run, /git rev-parse HEAD\^2/);
  assert.match(guard.run, /exit 1/);
  const checkoutAt = job.steps.findIndex((step) => String(step.uses ?? "").startsWith("actions/checkout@"));
  const guardAt = job.steps.indexOf(guard);
  const testAt = job.steps.findIndex((step) => /npm run test -w/.test(String(step.run ?? "")));
  assert.ok(checkoutAt < guardAt && guardAt < testAt, "the guard runs after the checkout and before the suite");
});

// The macOS daemon suite runs on main, not for a pull request: one run at a time with at most one waiting. Merges that land
// while a run is in progress collapse into the waiting run, which tests the pending run's commit (ordering isn't
// promised), and the run in progress is never canceled, so new merges can't keep a full run from finishing.
test("the macOS daemon suite runs on main in batches, never for a pull request, under a name no required check uses", () => {
  const doc = workflow("macos-daemon-main.yml");
  assert.deepEqual(Object.keys(doc.on).sort(), ["push", "workflow_dispatch"]);
  assert.deepEqual(doc.on.push, { branches: ["main"] });
  assert.equal(doc.concurrency["cancel-in-progress"], false);
  // GitHub's default queue, `single`: one waiting run, which each newer merge replaces (`max` would keep them all).
  assert.ok([undefined, "single"].includes(doc.concurrency.queue), doc.concurrency.queue);
  assert.doesNotMatch(doc.concurrency.group, /run_id|sha|run_number/, "one group for all of main's pushes, so they coalesce");
  const jobs = Object.entries(doc.jobs);
  assert.equal(jobs.length, 1);
  const [, job] = jobs[0];
  assert.equal(job["runs-on"], "macos-latest");
  assert.ok(!String(job.name).startsWith("package-tests"), job.name);
  assert.equal(job.if, undefined);
  // The same steps as the pull request workflow's macOS job, step for step: checkout, Node, tmux, install, build and the
  // confined suite, with the package fixed to daemon. Set aside: that job's placeholder and approved-head check (no plan
  // here), this job's summary step, each step's `if`, and comment lines inside a script.
  const script = (run) => run.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n")
    .replace("${{ matrix.package == 'daemon' && 'VITEST_MAX_WORKERS=3' || '' }}", "VITEST_MAX_WORKERS=3")
    .replace('"${{ matrix.package }}"', '"daemon"');
  const comparable = (steps) => steps.map(({ if: _condition, ...step }) => (step.run ? { ...step, run: script(step.run) } : step));
  const perPullRequest = comparable(workflow("macos-package-tests.yml").jobs["package-tests"].steps
    .filter((step) => step.if !== "matrix.package == 'none'" && !String(step.if ?? "").includes("needs.plan.outputs.head")));
  const onMain = comparable(job.steps.filter((step) => step.name !== "Say which main commits this run covers"));
  assert.ok(perPullRequest.some((step) => /npm run test -w/.test(String(step.run ?? ""))), "the suite step is compared");
  assert.doesNotMatch(JSON.stringify(perPullRequest), /\$\{\{/, "every expression in the pull request steps was substituted");
  assert.deepEqual(onMain, perPullRequest);
});

test("no other job anywhere can report a macOS package check", () => {
  for (const file of readdirSync(WORKFLOWS).filter((name) => name.endsWith(".yml"))) {
    for (const [id, job] of Object.entries(workflow(file).jobs ?? {})) {
      if (file === "macos-package-tests.yml" && id === "package-tests") continue;
      const name = String(job?.name ?? id);
      for (const required of [...REQUIRED_MACOS, ...RETIRED_MACOS]) assert.notEqual(name, required, `${file} job ${id}`);
      if (/package-tests/.test(name) && /matrix\.package/.test(name)) {
        const packages = job.strategy?.matrix?.package ?? (job.strategy?.matrix?.include ?? []).map((entry) => entry.package);
        assert.ok(Array.isArray(packages), `${file} job ${id} has a static package list`);
        for (const p of ["daemon", "cli"]) assert.ok(!packages.includes(p), `${file} job ${id} would report package-tests (${p})`);
      }
    }
  }
});

const run = (id, head = HEAD, extra = {}) => ({ id, run_number: id, run_attempt: 1, workflow_id: 42,
  created_at: new Date(id * 1000).toISOString(), updated_at: new Date(id * 1000).toISOString(), event: "pull_request_review",
  head_sha: head, status: "queued", conclusion: null, pull_requests: [{ number: 7 }], ...extra });
const passedJobs = () => REQUIRED_MACOS.map(name => ({ name, status: "completed", conclusion: "success" }));
function fixture({ runs = [], current = run(200), head = HEAD, review = approval().review, reviews = [], jobs = {}, refusal, target,
  openPulls = [{ number: 7, head: { ref: "feature", repo: { full_name: "contrib/openrig" } } }], allPulls } = {}) {
  const calls = [], logs = []; let reads = 0;
  const api = async (path, method = "GET") => {
    calls.push({ path, method });
    if (path === "/pulls/7") return { state: "open", head: { sha: typeof head === "function" ? head(++reads) : head } };
    if (path === "/pulls/7/reviews/19") return review;
    const m = path.match(/^\/actions\/runs\/(\d+)(\/cancel)?$/);
    if (m) {
      const id = Number(m[1]);
      if (method === "POST") { if (refusal) throw new Error(refusal); return { status: 202 }; }
      return id === current.id ? current : target?.(id) ?? runs.find(r => r.id === id);
    }
    const url = new URL(path, "http://fixture");
    const offset = (Number(url.searchParams.get("page")) - 1) * 100;
    if (url.pathname === "/actions/workflows/42/runs") {
      const [status, event, created] = ["status", "event", "created"].map(key => url.searchParams.get(key));
      const selected = runs.filter(r => (!status || r.status === status) && (!event || r.event === event)
        && (!created || ((from, to) => Date.parse(r.created_at) >= Date.parse(from) && (!to || Date.parse(r.created_at) <= Date.parse(to)))(
          ...(created.startsWith(">=") ? [created.slice(2)] : created.split("..")))));
      return { workflow_runs: selected.slice(offset, offset + 100) };
    }
    if (url.pathname === "/pulls/7/reviews") return reviews.slice(offset, offset + 100);
    if (url.pathname === "/pulls") return (url.searchParams.get("state") === "open" ? openPulls : allPulls ?? openPulls).slice(offset, offset + 100);
    const j = url.pathname.match(/^\/actions\/runs\/(\d+)\/attempts\/(\d+)\/jobs$/);
    if (j) return { jobs: (jobs[Number(j[1])] ?? []).slice(offset, offset + 100) };
    throw new Error("Unexpected API call " + path);
  };
  return { api, calls, logs, posts: () => calls.filter(c => c.method === "POST"),
    plan: (event = approval(), attempt = current.id, eventName = "pull_request_review") =>
      reconcileMacosPackageTests(eventName, event, attempt, api, line => logs.push(line)) };
}

test("an eligible current head cancels only this workflow's older obsolete review runs", async () => {
  const f = fixture({ runs: [run(10, OLDER), run(11, OLDER, { status: "in_progress" }), run(12),
    run(13, OLDER, { pull_requests: [{ number: 8 }] }), run(14, OLDER, { workflow_id: 99 }),
    run(15, OLDER, { event: "workflow_dispatch" }), run(300, OLDER), run(16, undefined, { head_sha: undefined })] });
  assert.equal((await f.plan()).eligible, true);
  assert.deepEqual(f.posts().map(c => c.path), ["/actions/runs/10/cancel", "/actions/runs/11/cancel"]);
});

test("delayed old events and their retries cannot cancel the newer useful head", async () => {
  for (const run_attempt of [1, 2]) {
    const f = fixture({ current: run(10, OLDER, { run_attempt }), runs: [run(200)], head: HEAD });
    const p = await f.plan(approval({ head: OLDER, review: { commit_id: OLDER } }), 10);
    assert.deepEqual(checks(p), [PLACEHOLDER_CHECK]); assert.equal(f.posts().length, 0);
  }
});

test("with no approval of the head on record, other reviews test and cancel nothing; manual runs make no API call", async () => {
  for (const [eventName, event] of [["workflow_dispatch", {}], ["pull_request_review", approval({ review: { state: "commented" } })],
    ["pull_request_review", approval({ review: { state: "changes_requested" } })],
    ["pull_request_review", approval({ review: { author_association: "NONE" } })],
    ["pull_request_review", approval({ review: { commit_id: OLDER } })]]) {
    const f = fixture(); const p = await f.plan(event, 200, eventName);
    assert.equal(p.eligible, false); assert.deepEqual(f.posts(), []);
    if (eventName === "workflow_dispatch") assert.deepEqual(f.calls, []);
    else assert.deepEqual(checks(p), [PLACEHOLDER_CHECK]);
  }
});

test("a dismissed approval and a head that moves before cancellation cannot retire current coverage", async () => {
  for (const options of [{ review: { ...approval().review, state: "DISMISSED" } }, { head: n => n === 1 ? HEAD : OLDER }]) {
    const f = fixture({ runs: [run(10, OLDER)], ...options });
    assert.equal((await f.plan()).eligible, false); assert.deepEqual(f.posts(), []);
  }
});

// Fix G: GitHub's required checks read only the latest run of this workflow on a commit. A repeat approval's run is that
// run, so reporting the placeholder after an earlier pass would erase the pass: it tests the CLI suite again.
test("a repeat approval tests the CLI suite again, whatever an earlier run on the head concluded", async () => {
  for (const conclusion of ["success", "failure", "cancelled"]) {
    const earlier = run(10, HEAD, { status: "completed", conclusion });
    const f = fixture({ runs: [earlier], jobs: { 10: passedJobs() } });
    assert.deepEqual(checks(await f.plan()), REQUIRED_MACOS, conclusion);
    assert.ok(!f.calls.some(c => c.path.includes("/jobs")), conclusion);
  }
});

test("an explicit current-head retry executes the CLI suite and observes the target's latest attempt", async () => {
  const f = fixture({ current: run(200, HEAD, { run_attempt: 2 }), runs: [run(10, OLDER), run(20, HEAD, { status: "completed", conclusion: "success" })],
    jobs: { 20: passedJobs() }, target: id => run(id, OLDER, { run_attempt: 4 }) });
  assert.deepEqual(checks(await f.plan()), REQUIRED_MACOS);
  assert.match(f.logs.join("\n"), /run 10, attempt 4/);
});

test("a target that finished after listing is not canceled", async () => {
  const f = fixture({ runs: [run(10, OLDER)], target: id => run(id, OLDER, { status: "completed" }) });
  assert.equal((await f.plan()).eligible, true); assert.deepEqual(f.posts(), []);
});

test("native cancellation refusals are recorded once without force or lost current-head suites", async () => {
  for (const refusal of ["POST /actions/runs/10/cancel: HTTP 403: Resource not accessible by integration", "HTTP 409: run completed"]) {
    const f = fixture({ runs: [run(10, OLDER)], refusal });
    assert.equal((await f.plan()).eligible, true); assert.equal(f.posts().length, 1);
    assert.ok(f.logs.some(line => line.includes(refusal))); assert.ok(f.posts().every(c => !c.path.includes("force")));
  }
});

test("all pages of older active runs are considered", async () => {
  const runs = Array.from({ length: 101 }, (_, i) => run(i + 1, OLDER));
  const f = fixture({ runs }); assert.equal((await f.plan()).eligible, true);
  assert.equal(f.posts().length, 101); assert.ok(f.calls.some(c => c.path.includes("page=2")));
});

test("unknown GitHub identity stops reconciliation without a successful required placeholder or a cancellation", async () => {
  const f = fixture({ current: run(200, HEAD, { pull_requests: [] }) });
  await assert.rejects(f.plan(), /identity/); assert.deepEqual(f.posts(), []);
});

test("a fork's approval runs the CLI suite; its peer runs also carry a PR-number title", async () => {
  // GitHub leaves a workflow run's pull_requests empty for a pull request from a fork.
  const forkRun = (id, head = HEAD, extra = {}) => run(id, head, { pull_requests: [], head_repository: { full_name: "contrib/openrig" },
    head_branch: "feature", display_title: "macOS package tests PR #7", ...extra });
  const forkApproval = () => { const e = approval();
    return { ...e, repository: { full_name: "mvschwarz/openrig" }, pull_request: { ...e.pull_request, head: { ...e.pull_request.head, ref: "feature", repo: { full_name: "contrib/openrig" } } } }; };
  const f = fixture({ current: forkRun(200), runs: [forkRun(10, OLDER), forkRun(11, OLDER, { head_repository: { full_name: "other/openrig" } }),
    run(12, OLDER, { pull_requests: [], head_branch: "feature", head_repository: { full_name: "mvschwarz/openrig" } })] });
  const plan = await f.plan(forkApproval());
  assert.deepEqual(checks(plan), REQUIRED_MACOS);
  // Only the same fork branch's older run is a cancellation target (a fork's read-only token may refuse it; that's logged).
  assert.deepEqual(f.posts().map(c => c.path), ["/actions/runs/10/cancel"]);
  // Fix G: a repeat approval of the fork's head is the head's newest run, so it tests the CLI suite again, as for a
  // same-repository pull request: a placeholder there would erase the earlier pass.
  const repeat = fixture({ current: forkRun(201), runs: [forkRun(20, HEAD, { status: "completed", conclusion: "success" })], jobs: { 20: passedJobs() } });
  assert.deepEqual(checks(await repeat.plan(forkApproval(), 201)), REQUIRED_MACOS);
});

test("a fork approval can report the base repository while its PR title still binds peer runs", async () => {
  // #3917's new merge head: GitHub reports the workflow's base repository, no PR links, and the fork branch.
  const forkRun = (id, head = HEAD, extra = {}) => run(id, head, { pull_requests: [],
    head_repository: { full_name: "mvschwarz/openrig" }, head_branch: "feature",
    display_title: "macOS package tests PR #7", ...extra });
  const e = approval(); const event = { ...e, repository: { full_name: "mvschwarz/openrig" },
    pull_request: { ...e.pull_request, head: { ...e.pull_request.head, ref: "feature", repo: { full_name: "contrib/openrig" } } } };
  const f = fixture({ current: forkRun(200), runs: [forkRun(10, OLDER),
    forkRun(11, OLDER, { display_title: "legacy human title" }),
    forkRun(12, OLDER, { display_title: "macOS package tests PR #8" }),
    forkRun(13, OLDER, { head_repository: { full_name: "other/openrig" } })] });
  assert.deepEqual(checks(await f.plan(event)), REQUIRED_MACOS);
  assert.deepEqual(f.posts().map(c => c.path), ["/actions/runs/10/cancel"]);
  // Fix G: a repeat approval tests the CLI suite again (it's the head's newest run).
  const repeat = fixture({ current: forkRun(201), runs: [forkRun(20, HEAD,
    { status: "completed", conclusion: "success" })], jobs: { 20: passedJobs() } });
  assert.deepEqual(checks(await repeat.plan(event)), REQUIRED_MACOS);
  const otherPR = fixture({ current: forkRun(202), runs: [forkRun(21, HEAD,
    { display_title: "macOS package tests PR #8", status: "completed", conclusion: "success" })], jobs: { 21: passedJobs() } });
  assert.deepEqual(checks(await otherPR.plan(event)), REQUIRED_MACOS);
});

test("the GitHub adapter uses the scoped token and preserves a native refusal", async () => {
  assert.throws(() => githubApi("owner/repo", ""), /GITHUB_TOKEN/);
  let captured;
  const api = githubApi("owner/repo", "fixture-token", "https://api.github.com", async (url, options) => {
    captured = { url, options }; return new Response(null, { status: 202 });
  });
  assert.deepEqual(await api("/actions/runs/10/cancel", "POST"), { status: 202 });
  assert.equal(captured.url, "https://api.github.com/repos/owner/repo/actions/runs/10/cancel");
  assert.equal(captured.options.headers.authorization, "Bearer fixture-token");
  const refused = githubApi("owner/repo", "fixture-token", undefined, async () => new Response("Resource not accessible by integration", { status: 403 }));
  await assert.rejects(refused("/actions/runs/10/cancel", "POST"), /HTTP 403: Resource not accessible by integration/);
});

test("the real planner entry point writes an eligible matrix after API reconciliation", async (t) => {
  const f = fixture({ runs: [run(10, OLDER)] });
  const server = createServer(async (req, res) => {
    try { const result = await f.api(req.url.replace("/repos/owner/repo", ""), req.method); res.writeHead(req.method === "POST" ? 202 : 200); res.end(JSON.stringify(result)); }
    catch (error) { res.writeHead(500); res.end(error.message); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const dir = tempDir(t, "ci-macos-live-"), eventPath = path.join(dir, "event.json"), outputPath = path.join(dir, "output");
    writeFileSync(eventPath, JSON.stringify(approval()));
    const child = spawn(process.execPath, [path.join(ROOT, "scripts", "ci-macos-ready-plan.mjs")], { env: { PATH: process.env.PATH,
      GITHUB_EVENT_NAME: "pull_request_review", GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath,
      GITHUB_RUN_ID: "200", GITHUB_REPOSITORY: "owner/repo", GITHUB_TOKEN: "fixture-token", GITHUB_API_URL: `http://127.0.0.1:${server.address().port}` }, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; child.stdout.on("data", d => { out += d; }); child.stderr.on("data", d => { out += d; });
    const code = await new Promise(resolve => child.on("close", resolve)); assert.equal(code, 0, out);
    const output = readFileSync(outputPath, "utf8"); assert.match(output, /eligible=true/); assert.match(output, /package-tests \(cli\)/); assert.doesNotMatch(output, /package-tests \(daemon\)/);
    assert.equal(f.posts().length, 1);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test("an earlier pass cannot hide a later failing attempt on the same head", async () => {
  const success = run(10, HEAD, { status: "completed", conclusion: "success" });
  const failed = run(20, HEAD, { status: "completed", conclusion: "failure", run_attempt: 3 });
  const f = fixture({ runs: [success, failed], jobs: { 10: passedJobs(), 20: passedJobs().map(j => ({ ...j, conclusion: "failure" })) } });
  assert.deepEqual(checks(await f.plan()), REQUIRED_MACOS);
});

test("one fork branch's other PR and unmarked legacy runs cannot be canceled or reused", async () => {
  const forkRun = (id, head = HEAD, extra = {}) => run(id, head, { pull_requests: [], head_repository: { full_name: "contrib/openrig" },
    head_branch: "feature", display_title: "macOS package tests PR #7", ...extra });
  const e = approval(); const event = { ...e, repository: { full_name: "mvschwarz/openrig" }, pull_request: { ...e.pull_request,
    head: { ...e.pull_request.head, ref: "feature", repo: { full_name: "contrib/openrig" } } } };
  // The current event knows its own fork PR even on an older, unmarked workflow attempt.
  const f = fixture({ current: forkRun(200, HEAD, { display_title: "old title" }), runs: [
    forkRun(10, OLDER, { display_title: "macOS package tests PR #8" }), forkRun(11, OLDER, { display_title: "old title" }),
    forkRun(12, HEAD, { display_title: "macOS package tests PR #8", status: "completed", conclusion: "success" }),
    forkRun(13, HEAD, { display_title: "old title", status: "completed", conclusion: "success" })],
    jobs: { 12: passedJobs(), 13: passedJobs() } });
  assert.deepEqual(checks(await f.plan(event)), REQUIRED_MACOS); assert.deepEqual(f.posts(), []);
});

test("a throwing reconcile API still writes the required matrix from the real entry point", async (t) => {
  const api = async () => { throw new Error("fixture API unavailable"); };
  const server = createServer(async (_req, res) => {
    try { await api(); } catch (error) { res.writeHead(503); res.end(error.message); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const dir = tempDir(t, "ci-macos-fallback-"), eventPath = path.join(dir, "event.json"), outputPath = path.join(dir, "output");
    writeFileSync(eventPath, JSON.stringify(approval()));
    const child = spawn(process.execPath, [path.join(ROOT, "scripts", "ci-macos-ready-plan.mjs")], { env: { PATH: process.env.PATH,
      GITHUB_EVENT_NAME: "pull_request_review", GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath,
      GITHUB_RUN_ID: "200", GITHUB_REPOSITORY: "owner/repo", GITHUB_TOKEN: "fixture-token", GITHUB_API_URL: `http://127.0.0.1:${server.address().port}` }, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; child.stdout.on("data", d => { out += d; }); child.stderr.on("data", d => { out += d; });
    const code = await new Promise(resolve => child.on("close", resolve)); assert.equal(code, 0, out);
    const output = Object.fromEntries(readFileSync(outputPath, "utf8").trim().split("\n").map(line => {
      const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)];
    }));
    assert.equal(output.eligible, "true"); assert.equal(output.head, HEAD);
    assert.deepEqual(JSON.parse(output.matrix), MACOS_ENTRIES);
    assert.match(out, /::warning::.*using the plain suite plan.*HTTP 503/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

// A first-time contributor's pull_request run: GitHub holds it until a maintainer approves it, and it reports
// pull_requests: [] with the fork as its head repository.
const pullRequestEvent = ({ head = HEAD, action = "synchronize" } = {}) => ({ action, number: 7, repository: { full_name: "mvschwarz/openrig" },
  pull_request: { number: 7, head: { sha: head, ref: "feature", repo: { full_name: "contrib/openrig" } }, base: { ref: "main", sha: OLDER } } });
const prRun = (id, head = HEAD, extra = {}) => run(id, head, { event: "pull_request", pull_requests: [],
  head_repository: { full_name: "contrib/openrig" }, head_branch: "feature", display_title: "macOS package tests PR #7", ...extra });
// A review submitted at `seconds`, as GitHub lists it now: its commit is re-anchored to the current head.
const reviewAt = (seconds, extra = {}) => ({ id: seconds, user: { id: 1, login: "maintainer" }, state: "APPROVED",
  author_association: "COLLABORATOR", commit_id: HEAD, submitted_at: new Date(seconds * 1000).toISOString(), ...extra });
// The review's own pull_request_review run, created a few seconds after it, held like #3699's: no pull request links,
// the base repository, the fork's branch, the pull request's title, and the head at submission.
const reviewRun = (seconds, head = HEAD, extra = {}) => run(seconds * 10, head, { event: "pull_request_review", pull_requests: [],
  head_repository: { full_name: "mvschwarz/openrig" }, head_branch: "feature", display_title: "fix: the contributor's title",
  actor: { login: "maintainer" }, status: "completed", conclusion: "action_required", created_at: new Date(seconds * 1000).toISOString(), ...extra });
const planPullRequest = (options, event = pullRequestEvent()) => {
  const f = fixture({ current: prRun(200), ...options });
  return { f, result: f.plan(event, 200, "pull_request") };
};

test("a pull_request run tests its head when a maintainer's approval was given on that head", async () => {
  for (const [name, reviews, runs] of [
    ["an approval and its held review run", [reviewAt(250)], [reviewRun(253)]],
    ["a later comment doesn't undo it", [reviewAt(250), reviewAt(260, { id: 260, state: "COMMENTED" })], [reviewRun(253), reviewRun(263)]],
    ["another maintainer's approval", [reviewAt(150, { commit_id: OLDER }), reviewAt(250, { user: { id: 2, login: "other" } })],
      [reviewRun(153, OLDER), reviewRun(253, HEAD, { actor: { login: "other" } })]],
    ["the webhook's lower case, from an owner", [reviewAt(250, { state: "approved", author_association: "OWNER" })], [reviewRun(253)]],
    // The same commit is the same code: an approval given on it before this run existed counts.
    ["given on this head before the run was created", [reviewAt(150)], [reviewRun(151)]],
    // A same-repository pull request's review run lists the pull request.
    ["a run that lists this pull request", [reviewAt(250)], [reviewRun(253, HEAD, { pull_requests: [{ number: 7 }] })]],
  ]) {
    const plan = await planPullRequest({ reviews, runs }).result;
    assert.equal(plan.eligible, true, name);
    assert.equal(plan.head, HEAD, name);
    assert.deepEqual(checks(plan), REQUIRED_MACOS, name);
  }
});

test("an approval given on another head, unproven, or withdrawn never tests a pull_request run's head", async () => {
  const cases = [
    // #3699: approved at 4c3b36a0; GitHub now reports it against 40fd1381, but its review run still records 4c3b36a0.
    ["an approval re-anchored from an earlier head", [reviewAt(250)], [reviewRun(253, OLDER)]],
    ["no run records the approval (GitHub made none)", [reviewAt(250)], []],
    ["two runs in its window disagree", [reviewAt(250)], [reviewRun(252, OLDER), reviewRun(253)]],
    ["the only run is another reviewer's", [reviewAt(250)], [reviewRun(253, HEAD, { actor: { login: "contributor" } })]],
    ["the only run is another pull request's", [reviewAt(250)], [reviewRun(253, HEAD, { pull_requests: [{ number: 8 }] })]],
    ["the only run is on another fork branch", [reviewAt(250)], [reviewRun(253, HEAD, { head_branch: "other" })]],
    ["the only run came more than a minute later", [reviewAt(250)], [reviewRun(311)]],
    ["the only run came after the reviewer's next review", [reviewAt(250), reviewAt(252, { id: 252, state: "COMMENTED" })], [reviewRun(253)]],
    ["the only run came before the approval", [reviewAt(250)], [reviewRun(249)]],
    ["an approval naming another commit", [reviewAt(250, { commit_id: OLDER })], [reviewRun(253)]],
    ["an approval from someone without write access", [reviewAt(250, { author_association: "CONTRIBUTOR" })], [reviewRun(253)]],
    ["the reviewer then requested changes", [reviewAt(250), reviewAt(260, { id: 260, state: "CHANGES_REQUESTED" })], [reviewRun(253), reviewRun(263)]],
    ["the approval was dismissed", [reviewAt(250, { state: "DISMISSED" })], [reviewRun(253)]],
    ["only a comment", [reviewAt(250, { state: "COMMENTED" })], [reviewRun(253)]],
    ["an approval with no submission time", [reviewAt(250, { submitted_at: undefined })], [reviewRun(253)]],
    ["no review at all", [], [reviewRun(253)]],
  ];
  for (const [name, reviews, runs] of cases) {
    const { f, result } = planPullRequest({ reviews, runs });
    const plan = await result;
    assert.equal(plan.eligible, false, name);
    assert.equal(plan.head, "", name);
    assert.deepEqual(checks(plan), [PLACEHOLDER_CHECK], name);
    assert.deepEqual(f.posts(), [], name);
  }
});

test("A, then B approved while the pull request conflicted, then A again, never tests A without a later run", async () => {
  // GitHub runs no pull_request workflow while a pull request has a merge conflict, so neither move made a run. B's
  // approval now reads as one of A, submitted after this run; its own review run still records B.
  const { f, result } = planPullRequest({ reviews: [reviewAt(250)], runs: [reviewRun(252, OLDER)] });
  const plan = await result;
  assert.deepEqual(checks(plan), [PLACEHOLDER_CHECK]);
  assert.match(plan.reason, new RegExp(`was given on ${OLDER}, not ${HEAD}`));
  assert.deepEqual(f.posts(), []);
});

test("an approval that can't be tied to the head doesn't hide another maintainer's approval that can", async () => {
  // Reviewer 1 approved B; GitHub now reports it against A. Reviewer 2 approved A, and its run records A.
  const second = reviewAt(250, { user: { id: 2, login: "other" } });
  for (const [name, runs] of [["reviewer 1's run records another head", [reviewRun(152, OLDER), reviewRun(253, HEAD, { actor: { login: "other" } })]],
    ["reviewer 1 has no run", [reviewRun(253, HEAD, { actor: { login: "other" } })]]]) {
    const plan = await planPullRequest({ reviews: [reviewAt(150), second], runs }).result;
    assert.deepEqual(checks(plan), REQUIRED_MACOS, name);
    assert.match(plan.reason, /approval 250/, name);
  }
});

test("a held run that another open pull request with the same branch could own leaves the approval untied", async () => {
  // Another held pull request (9) on the same branch name: its review run lists no pull request and names the base
  // repository, exactly like this one's would.
  const other = { number: 9, head: { ref: "feature", repo: { full_name: "contrib/openrig" } } };
  const ours = { number: 7, head: { ref: "feature", repo: { full_name: "contrib/openrig" } } };
  const onlyTheOther = await planPullRequest({ reviews: [reviewAt(250)], runs: [reviewRun(253)], openPulls: [ours, other] }).result;
  assert.deepEqual(checks(onlyTheOther), [PLACEHOLDER_CHECK]);
  assert.match(onlyTheOther.reason, /1 other pull request\(s\) used its branch/);
  const both = await planPullRequest({ reviews: [reviewAt(250)], runs: [reviewRun(252), reviewRun(253)], openPulls: [ours, other] }).result;
  assert.deepEqual(checks(both), [PLACEHOLDER_CHECK]);
});

test("a pull request on the same branch that was open when the run was created leaves it untied, even if it has closed since", async () => {
  const ours = { number: 7, head: { ref: "feature", repo: { full_name: "contrib/openrig" } }, created_at: "1970-01-01T00:01:00Z", updated_at: "1970-01-01T00:06:00Z" };
  const sibling = (created, closed) => ({ number: 9, head: { ref: "feature", repo: { full_name: "contrib/openrig" } },
    created_at: new Date(created * 1000).toISOString(), closed_at: new Date(closed * 1000).toISOString(), updated_at: new Date(closed * 1000).toISOString() });
  // The only run in the window is really #9's (a comment run, say); #9 closed at 300, after that run was created at 253.
  const closedSince = await planPullRequest({ reviews: [reviewAt(250)], runs: [reviewRun(253)], openPulls: [ours],
    allPulls: [sibling(100, 300), ours] }).result;
  assert.deepEqual(checks(closedSince), [PLACEHOLDER_CHECK]);
  assert.match(closedSince.reason, /1 other pull request\(s\) used its branch when it was created/);
  // A sibling closed before the run was created, or opened after it, couldn't own it.
  for (const [name, other] of [["closed before the run", sibling(100, 200)], ["opened after the run", sibling(260, 300)]]) {
    const plan = await planPullRequest({ reviews: [reviewAt(250)], runs: [reviewRun(253)], openPulls: [ours], allPulls: [other, ours] }).result;
    assert.deepEqual(checks(plan), REQUIRED_MACOS, name);
  }
});

test("a failed read of the pull requests that shared the branch tests nothing", async (t) => {
  const f = fixture({ current: prRun(200), reviews: [reviewAt(250)], runs: [reviewRun(253)] });
  const failing = async (path, method) => {
    if (path.startsWith("/pulls?state=all")) throw new Error("fixture pull request list unavailable");
    return f.api(path, method);
  };
  await assert.rejects(reconcileMacosPackageTests("pull_request", pullRequestEvent(), 200, failing, () => {}), /unavailable/);
  const { output, out } = await runPlanner(t, "pull_request", pullRequestEvent(), failing);
  assert.equal(output.eligible, "false");
  assert.deepEqual(JSON.parse(output.matrix).map(e => e.check), [PLACEHOLDER_CHECK]);
  assert.match(out, /no approval was read.*HTTP 503/);
});

test("a branch name another fork reuses leaves a held run's approval untied", async () => {
  const ours = { number: 7, head: { ref: "feature", repo: { full_name: "contrib/openrig" } } };
  const reused = { number: 9, head: { ref: "feature", repo: { full_name: "someone-else/openrig" } } };
  const plan = await planPullRequest({ reviews: [reviewAt(250)], runs: [reviewRun(253)], openPulls: [ours, reused] }).result;
  assert.deepEqual(checks(plan), [PLACEHOLDER_CHECK]);
  // A run that lists this pull request doesn't depend on the branch name.
  const listed = await planPullRequest({ reviews: [reviewAt(250)], runs: [reviewRun(253, HEAD, { pull_requests: [{ number: 7 }] })],
    openPulls: [ours, reused] }).result;
  assert.deepEqual(checks(listed), REQUIRED_MACOS);
});

test("a delayed run from the same reviewer's earlier review can't stand in for an approval's own run", async () => {
  // The reviewer commented at 230 and approved at 250; the comment's run, created late at 253, records the head.
  const close = [reviewAt(230, { id: 230, state: "COMMENTED" }), reviewAt(250)];
  const plan = await planPullRequest({ reviews: close, runs: [reviewRun(253)] }).result;
  assert.deepEqual(checks(plan), [PLACEHOLDER_CHECK]);
  assert.match(plan.reason, /within a minute of the same reviewer's previous review on this pull request; wait a minute, approve the current head again/);
  // An earlier review more than a minute before doesn't cloud it.
  const apart = [reviewAt(150, { id: 150, state: "COMMENTED" }), reviewAt(250)];
  assert.deepEqual(checks(await planPullRequest({ reviews: apart, runs: [reviewRun(151), reviewRun(253)] }).result), REQUIRED_MACOS);
});

test("the window for an approval's own run ends at a minute or at the reviewer's next review", () => {
  const reviews = [reviewAt(250), reviewAt(255, { id: 255, user: { id: 2, login: "other" } }), reviewAt(280, { id: 280, state: "COMMENTED" })];
  assert.deepEqual(reviewRunWindow(reviews, reviews[0]), { from: 250_000, to: 280_000, ambiguous: false });
  assert.deepEqual(reviewRunWindow([reviewAt(250)], reviewAt(250)), { from: 250_000, to: 310_000, ambiguous: false });
  assert.equal(reviewRunWindow([reviewAt(250)], reviewAt(250, { submitted_at: "not a time" })), undefined);
  // The same reviewer's previous review within the minute before: its run could be created late, inside this window.
  const close = [reviewAt(220, { id: 220, state: "COMMENTED" }), reviewAt(250)];
  assert.equal(reviewRunWindow(close, close[1]).ambiguous, true);
  const earlier = [reviewAt(150, { id: 150, state: "COMMENTED" }), reviewAt(250)];
  assert.equal(reviewRunWindow(earlier, earlier[1]).ambiguous, false);
  assert.deepEqual(approvalsOfHead([reviewAt(250)], OLDER), []);
});

test("a pull_request run whose head moved, or whose identity doesn't match, never tests", async () => {
  const moved = planPullRequest({ reviews: [reviewAt(250)], runs: [reviewRun(253)], head: OLDER });
  assert.deepEqual(checks(await moved.result), [PLACEHOLDER_CHECK]);
  const wrongEvent = fixture({ current: prRun(200, HEAD, { event: "pull_request_review" }), reviews: [reviewAt(250)], runs: [reviewRun(253)] });
  await assert.rejects(wrongEvent.plan(pullRequestEvent(), 200, "pull_request"), /identity/);
});

test("a head that moves away, is approved and comes back while the run plans reports the placeholder", async () => {
  // A, then B pushed and approved, then A again: GitHub can re-anchor B's approval to A. The first read sees the world
  // before that; every read after it sees the end state, where B's approval has its own run recording B.
  const runs = [], reviews = [];
  const f = fixture({ current: prRun(200), runs, reviews });
  let moved = false;
  const api = async (path, method) => {
    const result = await f.api(path, method);
    if (!moved && (path.startsWith("/pulls/7/reviews") || path.includes("created="))) {
      moved = true;
      runs.push(prRun(300, OLDER), reviewRun(352, OLDER), prRun(400, HEAD));
      reviews.push(reviewAt(350));
    }
    return result;
  };
  assert.deepEqual(checks(await reconcileMacosPackageTests("pull_request", pullRequestEvent(), 200, api, () => {})), [PLACEHOLDER_CHECK]);
  const settled = await planPullRequest({ reviews: [reviewAt(350)], runs: [prRun(300, OLDER), reviewRun(352, OLDER), prRun(400, HEAD)] }).result;
  assert.deepEqual(checks(settled), [PLACEHOLDER_CHECK]);
  assert.match(settled.reason, new RegExp(`was given on ${OLDER}, not ${HEAD}`));
});

test("other pull request activity makes no API call and tests nothing", async () => {
  for (const action of ["labeled", "edited", "closed", "ready_for_review"]) {
    const f = fixture({ current: prRun(200), reviews: [reviewAt(250)], runs: [reviewRun(253)] });
    const plan = await f.plan(pullRequestEvent({ action }), 200, "pull_request");
    assert.deepEqual(checks(plan), [PLACEHOLDER_CHECK], action); assert.deepEqual(f.calls, [], action);
  }
});

test("a fork's read-only token can't cancel older runs, and its approved head still tests", async () => {
  const refusal = "POST /actions/runs/10/cancel: HTTP 403: Resource not accessible by integration";
  const f = fixture({ current: prRun(200), runs: [prRun(10, OLDER, { status: "in_progress" }), reviewRun(253)], reviews: [reviewAt(250)], refusal });
  assert.deepEqual(checks(await f.plan(pullRequestEvent(), 200, "pull_request")), REQUIRED_MACOS);
  assert.deepEqual(f.posts().map(c => c.path), ["/actions/runs/10/cancel"]);
  assert.ok(f.logs.some(line => line.includes(refusal)));
  // Fix G: an approval run of the same head that already passed the CLI suite isn't reused: this pull_request run is now
  // the head's newest run, so it tests the CLI suite, as a repeat approval does.
  const reused = fixture({ current: prRun(200), runs: [reviewRun(253), run(20, HEAD, { status: "completed", conclusion: "success", pull_requests: [],
    head_repository: { full_name: "mvschwarz/openrig" }, head_branch: "feature", display_title: "macOS package tests PR #7" })],
  jobs: { 20: passedJobs() }, reviews: [reviewAt(250)] });
  assert.deepEqual(checks(await reused.plan(pullRequestEvent(), 200, "pull_request")), REQUIRED_MACOS);
});

async function runPlanner(t, eventName, event, handler) {
  const server = createServer(async (req, res) => {
    try { const result = await handler(req.url.replace("/repos/owner/repo", ""), req.method); res.writeHead(req.method === "POST" ? 202 : 200); res.end(JSON.stringify(result)); }
    catch (error) { res.writeHead(503, { "content-type": "text/plain" }); res.end(error.message); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const dir = tempDir(t, "ci-macos-pr-"), eventPath = path.join(dir, "event.json"), outputPath = path.join(dir, "output");
    writeFileSync(eventPath, JSON.stringify(event));
    const child = spawn(process.execPath, [path.join(ROOT, "scripts", "ci-macos-ready-plan.mjs")], { env: { PATH: process.env.PATH,
      GITHUB_EVENT_NAME: eventName, GITHUB_EVENT_PATH: eventPath, GITHUB_OUTPUT: outputPath,
      GITHUB_RUN_ID: "200", GITHUB_REPOSITORY: "owner/repo", GITHUB_TOKEN: "fixture-token", GITHUB_API_URL: `http://127.0.0.1:${server.address().port}` }, stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; child.stdout.on("data", d => { out += d; }); child.stderr.on("data", d => { out += d; });
    const code = await new Promise(resolve => child.on("close", resolve)); assert.equal(code, 0, out);
    const output = Object.fromEntries(readFileSync(outputPath, "utf8").trim().split("\n").map(line => {
      const at = line.indexOf("="); return [line.slice(0, at), line.slice(at + 1)];
    }));
    return { output, out };
  } finally { await new Promise(resolve => server.close(resolve)); }
}

test("the real planner entry point tests an approved pull_request head, and a failed read tests nothing", async (t) => {
  const approved = fixture({ current: prRun(200), reviews: [reviewAt(250)], runs: [reviewRun(253)] });
  const ok = await runPlanner(t, "pull_request", pullRequestEvent(), approved.api);
  assert.equal(ok.output.eligible, "true"); assert.equal(ok.output.head, HEAD);
  assert.deepEqual(JSON.parse(ok.output.matrix), MACOS_ENTRIES);
  // Unlike an approval event, a pull_request run has no approval of its own to fall back on.
  const failed = await runPlanner(t, "pull_request", pullRequestEvent(), async () => { throw new Error("fixture API unavailable"); });
  assert.equal(failed.output.eligible, "false"); assert.equal(failed.output.head, "");
  assert.deepEqual(JSON.parse(failed.output.matrix).map(e => e.check), [PLACEHOLDER_CHECK]);
  assert.match(failed.out, /::warning::.*no approval was read.*HTTP 503/);
});

// Fix G (#4552 at 5420268d): CodeRabbit's COMMENTED review 12 minutes after the approval started a newer run of this
// workflow on the same head, and its placeholder-only suite became the one GitHub's required checks read. A review run on
// a head with a standing maintainer approval tests the CLI suite; one on a head with none reports the placeholder.
const reviewEvent = (extra = {}) => approval({ review: { id: 30, state: "commented", author_association: "NONE", commit_id: HEAD, ...extra } });
const botComment = (seconds) => reviewAt(seconds, { id: seconds, user: { id: 9, login: "coderabbitai[bot]" }, state: "COMMENTED", author_association: "NONE" });
const sameRepoRun = (seconds, head = HEAD, extra = {}) => reviewRun(seconds, head, { pull_requests: [{ number: 7 }], conclusion: "success", ...extra });
const planReview = (options, event = reviewEvent()) => {
  const f = fixture({ current: run(200), ...options });
  return { f, result: f.plan(event, 200, "pull_request_review") };
};

test("a later review of an approved head tests the CLI suite again, so its run doesn't erase the approval's pass", async () => {
  for (const [name, reviews, runs, event] of [
    ["a bot's comment after the approval", [reviewAt(150), botComment(160)], [sameRepoRun(151)]],
    ["the approving maintainer's own later comment", [reviewAt(150), reviewAt(170, { id: 170, state: "COMMENTED" })], [sameRepoRun(151)]],
    ["another reviewer's requested changes", [reviewAt(150), reviewAt(170, { id: 170, user: { id: 3, login: "peer" }, state: "CHANGES_REQUESTED" })],
      [sameRepoRun(151)], reviewEvent({ state: "changes_requested", author_association: "COLLABORATOR" })],
    ["a non-counting approval", [reviewAt(150), reviewAt(170, { id: 170, user: { id: 4, login: "drive-by" }, author_association: "CONTRIBUTOR" })],
      [sameRepoRun(151)], reviewEvent({ state: "approved", author_association: "CONTRIBUTOR" })],
    ["the approval's own run failed", [reviewAt(150), botComment(160)], [sameRepoRun(151, HEAD, { conclusion: "failure" })]],
  ]) {
    const { f, result } = planReview({ reviews, runs }, event);
    const plan = await result;
    assert.equal(plan.eligible, true, name);
    assert.equal(plan.head, HEAD, name);
    assert.deepEqual(checks(plan), REQUIRED_MACOS, name);
    assert.deepEqual(f.posts(), [], name);
  }
});

test("a review of a head with no standing maintainer approval reports the placeholder and cancels nothing", async () => {
  for (const [name, reviews, runs, head] of [
    ["a bot's comment before any approval", [botComment(160)], []],
    ["an approval given on an earlier head", [reviewAt(150), botComment(160)], [sameRepoRun(151, OLDER)]],
    ["a dismissed approval", [reviewAt(150, { state: "DISMISSED" }), botComment(160)], [sameRepoRun(151)]],
    ["the approver then requested changes", [reviewAt(150), reviewAt(170, { id: 170, state: "CHANGES_REQUESTED" })], [sameRepoRun(151), sameRepoRun(171)]],
    ["the head moved after the review", [reviewAt(150), botComment(160)], [sameRepoRun(151)], OLDER],
  ]) {
    const { f, result } = planReview({ reviews, runs, ...(head ? { head } : {}) });
    const plan = await result;
    assert.equal(plan.eligible, false, name);
    assert.deepEqual(checks(plan), [PLACEHOLDER_CHECK], name);
    assert.deepEqual(f.posts(), [], name);
  }
});

test("a review run whose identity does not match stops before testing anything", async () => {
  const { result } = planReview({ reviews: [reviewAt(150)], runs: [sameRepoRun(151)], current: run(200, HEAD, { pull_requests: [] }) });
  await assert.rejects(result, /Run identity does not match/);
});
