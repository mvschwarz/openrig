// Decides whether a run of the review-ready macOS workflow tests the macOS package suites, and for which head.
//
// The two macOS package suites (daemon, cli) are required checks, but they run only for a head a maintainer has
// approved, not for every push during review rounds. The approval is a pull_request_review event whose review
// names the commit it approved (`review.commit_id`); the suites run only when that commit is still the pull
// request's head. A push after the approval leaves the new head without these checks, so it can't merge until a
// maintainer approves the new head, and readiness for one commit never applies to another.
//
// A first-time contributor's review run is held by GitHub until a maintainer approves it, and GitHub's approval
// endpoint refuses a review run. Their pull_request run is held too, but it can be approved. So a pull_request run
// also tests the head, but only when a maintainer's approval was given on that head, read live. A review's commit_id
// can't show that, because GitHub re-anchors it to a moved head. The approval's own pull_request_review run can: GitHub
// records the head at submission on it, even while it holds the run.
//
// The matrix is never empty and no entry is ever skipped by a job-level condition, because GitHub reports a skipped
// job as successful and that would satisfy a required check without a test. When the event isn't an approval of the
// current head, the matrix holds one placeholder entry whose check name is not a required context. A manual run tests
// the suites under names that aren't required either, so only an approval of the current head reports the required ones.
//
// Every review run queues by PR and head without replacing pending runs. The live planner discards stale events and
// cancels only older review runs for this PR's obsolete heads.
//
// GitHub's required checks read only the latest check suite of each workflow on a commit, and every workflow run has its
// own suite. So any later run of this workflow on a head (a comment review, requested changes, a repeat approval) would
// erase the required pair an approval run passed if it reported only the placeholder. Such a run therefore tests the head
// itself whenever a maintainer's approval of that head stands, read live as a pull_request run reads it, and never reuses
// an earlier run's pass; with no such approval there is no required result for its placeholder to replace.

import { appendFileSync, existsSync, readFileSync, realpathSync } from "node:fs";

type Repository = { full_name?: string };
type PullRequest = {
  number?: number; state?: string; updated_at?: string; created_at?: string; closed_at?: string | null;
  head?: { sha?: string; ref?: string; repo?: Repository };
};
type Review = {
  id?: number; state?: string; author_association?: string; commit_id?: string; submitted_at?: string;
  user?: { id?: number; login?: string };
};
type WorkflowEvent = { action?: string; review?: Review; pull_request?: PullRequest; repository?: Repository };
type WorkflowRun = {
  id: number; workflow_id: number; event: string; head_sha: string; head_branch: string;
  head_repository?: Repository; pull_requests?: { number: number }[]; display_title?: string;
  created_at: string; actor?: { login?: string }; run_number: number; status: string; run_attempt: number;
};
type Api = (path: string, method?: "GET" | "POST") => Promise<unknown>;

export const MACOS_ENTRIES = [
  { package: "daemon", os: "macos-latest", check: "package-tests (daemon)" },
  { package: "cli", os: "macos-latest", check: "package-tests (cli)" },
];
export const MANUAL_ENTRIES = [
  { package: "daemon", os: "macos-latest", check: "macOS manual run (daemon)" },
  { package: "cli", os: "macos-latest", check: "macOS manual run (cli)" },
];
export const PLACEHOLDER_CHECK = "review-ready macOS (not triggered)";
const COUNTING_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const SHA = /^[0-9a-f]{40}$/;
const PULL_REQUEST_ACTIONS = new Set(["opened", "synchronize", "reopened"]);
const RUN_EVENTS = ["pull_request_review", "pull_request"];
const DECISIVE = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

const placeholder = (reason: string) => ({ eligible: false, reason, head: "",
  matrix: [{ package: "none", os: "ubuntu-latest", check: PLACEHOLDER_CHECK }] });

export function planMacosPackageTests(eventName: string, event?: WorkflowEvent | null) {
  if (eventName === "workflow_dispatch") {
    // A manual run tests the dispatched branch as it is, under names no required check uses.
    return { eligible: false, reason: "manual run under non-required names", head: "", matrix: MANUAL_ENTRIES };
  }
  // The payload holds no approval; reconcileMacosPackageTests reads it live.
  if (eventName === "pull_request") return placeholder("a pull_request run tests the head only on a maintainer approval read live");
  if (eventName !== "pull_request_review") return placeholder(`event ${eventName || "(none)"} doesn't run the macOS suites`);
  if (event?.action !== "submitted") return placeholder(`review action ${event?.action ?? "(none)"} isn't a submitted review`);
  const review = event.review ?? {};
  const head = event.pull_request?.head?.sha;
  if (String(review.state ?? "").toLowerCase() !== "approved") return placeholder(`review state ${review.state ?? "(none)"} isn't an approval`);
  if (!COUNTING_ASSOCIATIONS.has(review.author_association!)) {
    return placeholder(`an approval from ${review.author_association ?? "(unknown)"} doesn't count toward merging`);
  }
  if (!SHA.test(String(review.commit_id ?? "")) || !SHA.test(String(head ?? ""))) return placeholder("the approved commit or the head is missing");
  if (review.commit_id !== head) return placeholder(`the approval names ${review.commit_id}, but the head is now ${head}`);
  return { eligible: true, reason: `approval of the current head ${head}`, head: head!, matrix: MACOS_ENTRIES };
}

const ACTIVE = ["queued", "in_progress", "waiting", "pending", "requested"];

// The maintainers' approvals GitHub now reports against `head`: each reviewer's latest decisive review, if it's one.
// Reviews come in chronological order. Which head each was given on is a separate question, asked of each on its
// own, so an approval that can't be tied to the head never hides another that can.
export function approvalsOfHead(reviews: readonly Review[], head: string) {
  const latest = new Map<number, Review>();
  for (const review of reviews) {
    const state = String(review?.state ?? "").toUpperCase();
    if (DECISIVE.has(state) && review.user?.id != null) latest.set(review.user.id, { ...review, state });
  }
  return [...latest.values()].filter(review => review.state === "APPROVED" && COUNTING_ASSOCIATIONS.has(review.author_association!)
    && review.commit_id === head);
}

// A heuristic, not a GitHub latency guarantee or proof. An approval's own run created later than this (or never)
// leaves it untied, and an earlier review's run created more than this late could still be the only candidate.
export const REVIEW_RUN_WINDOW_MS = 60_000;

// When the approval's own pull_request_review run was created: from its submission, for a minute or until the same
// reviewer's next review on this pull request, whichever comes first. A previous review by the same reviewer within
// the minute before makes it ambiguous, because that review's run could be created late, inside this window.
export function reviewRunWindow(reviews: readonly Review[], approved: Review) {
  const from = Date.parse(approved?.submitted_at!);
  if (!Number.isFinite(from)) return undefined;
  const at = reviews.findIndex(review => review.id === approved.id);
  const mine = (review: Review) => review.user?.id === approved.user?.id;
  const next = reviews.slice(at + 1).find(mine);
  const previous = reviews.slice(0, Math.max(at, 0)).filter(mine).at(-1);
  const nextAt = Date.parse(next?.submitted_at!), previousAt = Date.parse(previous?.submitted_at!);
  return { from, to: Math.min(from + REVIEW_RUN_WINDOW_MS, Number.isFinite(nextAt) ? nextAt : Infinity),
    ambiguous: !!previous && !(previousAt < from - REVIEW_RUN_WINDOW_MS) };
}

// Kept in this workflow's planner: GitHub's native per-head queue owns ordering, not another scheduler.
export async function reconcileMacosPackageTests(eventName: string, event: WorkflowEvent, runId: string | undefined, api: Api, log = console.log) {
  let plan = planMacosPackageTests(eventName, event);
  const prShape = SHA.test(String(event?.pull_request?.head?.sha ?? "")) && Number.isSafeInteger(event?.pull_request?.number);
  const pullRequestRun = eventName === "pull_request" && PULL_REQUEST_ACTIONS.has(event?.action!) && prShape;
  // Any other submitted review (a comment, requested changes, a non-counting or stale approval) reads the head's
  // approvals live, as a pull_request run does: its run is the workflow's newest on the head.
  const reviewRun = eventName === "pull_request_review" && event?.action === "submitted" && !plan.eligible && prShape;
  const readsApprovals = pullRequestRun || reviewRun;
  // Other pull request activity and manual runs make no API calls.
  if (!plan.eligible && !readsApprovals) return plan;
  const head = plan.eligible ? plan.head : event.pull_request!.head!.sha!;
  const number = event.pull_request!.number;
  const current = await api(`/actions/runs/${runId}`) as WorkflowRun;
  // Fork runs may omit pull_requests. The current event binds its own run; peers also need the PR-number title this
  // workflow gives a run it starts: one fork branch can open PRs against different bases. A held run carries the
  // pull request's own title instead, and unmarked legacy peers stay unknown too.
  const forkRepo = event.pull_request!.head?.repo?.full_name;
  const fromFork = !!forkRepo && !!event.repository?.full_name && forkRepo !== event.repository.full_name;
  const isThisPR = (run: WorkflowRun) => run.workflow_id === current.workflow_id && RUN_EVENTS.includes(run.event)
    && (run.pull_requests?.some(pr => pr.number === number) || (fromFork && !run.pull_requests?.length
      // Review runs can name the workflow's base repository even when the approved head lives in a fork.
      && [forkRepo, event.repository!.full_name].includes(run.head_repository?.full_name)
      && run.head_branch === event.pull_request!.head!.ref
      && (run.id === current.id || run.display_title === `macOS package tests PR #${number}`)));
  if (!isThisPR(current) || current.event !== eventName || current.head_sha !== head) {
    throw new Error("Run identity does not match the approved PR head");
  }
  const live = async () => await api(`/pulls/${number}`) as PullRequest;
  const isCurrent = (pr: PullRequest) => pr.state === "open" && pr.head?.sha === head;
  if (!isCurrent(await live())) return placeholder("the approved event is no longer the open PR's current head");
  async function list<T>(path: string, field?: string): Promise<T[]> {
    const values: T[] = [];
    for (let page = 1; ; page++) {
      const result = await api(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
      const items = field ? (result as Record<string, T[]>)[field]! : result as T[];
      values.push(...items);
      if (items.length < 100) return values;
    }
  }
  const runsOf = async (query: string) => (await Promise.all(RUN_EVENTS.map(runEvent =>
    list<WorkflowRun>(`/actions/workflows/${current.workflow_id}/runs?event=${runEvent}&${query}`, "workflow_runs")))).flat();
  if (readsApprovals) {
    const reviews = await list<Review>(`/pulls/${number}/reviews`);
    const approvals = approvalsOfHead(reviews, head);
    if (!approvals.length) return placeholder(`no maintainer approval of ${head} is on record; approve the head, then approve or re-run this run`);
    const seconds = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
    let openPulls: PullRequest[] | undefined; // read once, only when a held run has to be told apart from another pull request's
    // Other pull requests on this branch name that were open at `at`: those open now, and those updated since (a pull
    // request closed after `at` was updated then too), created by `at` and not closed before it. A failed read throws,
    // and a pull_request run then tests nothing.
    async function sameBranchAt(ref: string, at: number) {
      openPulls ??= await list<PullRequest>("/pulls?state=open");
      const seen = new Map(openPulls.map(pr => [pr.number, pr]));
      for (let page = 1; ; page++) {
        const batch = await api(`/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`) as PullRequest[];
        for (const pr of batch) seen.set(pr.number, pr);
        if (batch.length < 100 || Date.parse(batch.at(-1)?.updated_at!) < at) break;
      }
      return [...seen.values()].filter(pr => pr.number !== number && pr.head?.ref === ref
        && !(Date.parse(pr.created_at!) > at) && !(Date.parse(pr.closed_at!) < at));
    }
    // The approval's own review run, matched on what GitHub sets: the reviewer, the time and this pull request. A held
    // fork run lists no pull request and carries the pull request's title, so its branch binds it, and only when no
    // other pull request used that branch name when the run was created. Anything ambiguous leaves the approval untied.
    // The minute is a heuristic, not proof: a run created more than a minute late, whether the approval's own or an
    // earlier review's, falls outside what it rules out.
    async function tie(approved: Review) {
      const window = reviewRunWindow(reviews, approved);
      if (!window) return `approval ${approved.id} has no submission time`;
      if (window.ambiguous) {
        return `approval ${approved.id} came within a minute of the same reviewer's previous review on this pull request; wait a minute, approve the current head again, then approve or re-run this run`;
      }
      const range = `${seconds(window.from)}..${seconds(Math.min(window.to, window.from + REVIEW_RUN_WINDOW_MS))}`;
      const runs = (await list<WorkflowRun>(`/actions/workflows/${current.workflow_id}/runs?event=pull_request_review&created=${encodeURIComponent(range)}`,
        "workflow_runs")).filter(run => {
        const created = Date.parse(run.created_at);
        return run.workflow_id === current.workflow_id && run.event === "pull_request_review" && run.actor?.login === approved.user?.login
          && created >= window.from && created < window.to
          && (run.pull_requests?.some(pr => pr.number === number) || (fromFork && !run.pull_requests?.length
            && [forkRepo, event.repository!.full_name].includes(run.head_repository?.full_name)
            && run.head_branch === event.pull_request!.head!.ref));
      });
      if (runs.length !== 1) {
        return runs.length ? `approval ${approved.id} has ${runs.length} candidate review runs` : `no run records the head approval ${approved.id} was given on`;
      }
      const own = runs[0]!;
      if (!own.pull_requests?.length) {
        const others = await sameBranchAt(own.head_branch, Date.parse(own.created_at));
        if (others.length) {
          return `approval ${approved.id}'s run lists no pull request, and ${others.length} other pull request(s) used its branch when it was created`;
        }
      }
      return own.head_sha === head ? { own } : `approval ${approved.id} was given on ${own.head_sha}, not ${head}`;
    }
    const untied = [];
    for (const approved of approvals) {
      const result = await tie(approved);
      if (typeof result === "string") { untied.push(result); continue; }
      plan = { eligible: true, reason: `approval ${approved.id}, given on the current head ${head} (run ${result.own.id})`, head, matrix: MACOS_ENTRIES };
      break;
    }
    if (!plan.eligible) return placeholder(`${untied.join("; ")}. To tie an approval, approve the current head, then approve or re-run this run`);
  } else {
    const review = await api(`/pulls/${number}/reviews/${event.review!.id}`) as Review;
    if (!planMacosPackageTests(eventName, { ...event, review }).eligible) return placeholder("the triggering approval no longer counts");
  }
  // Never cancel a later run, even if this planner was delayed or its old attempt was rerun after a newer approval.
  const obsolete = (run: WorkflowRun) => isThisPR(run) && Number.isSafeInteger(run.id) && Number.isSafeInteger(run.run_number)
    && SHA.test(run.head_sha) && run.run_number < current.run_number && run.head_sha !== plan.head
    && ACTIVE.includes(run.status);
  const visited = new Set();
  for (const status of ACTIVE) {
    for (const run of await runsOf(`status=${status}`)) {
      if (!obsolete(run) || visited.has(run.id)) continue;
      visited.add(run.id);
      const target = await api(`/actions/runs/${run.id}`) as WorkflowRun; // latest attempt, not an earlier attempt's status
      if (!obsolete(target)) continue;
      if (!isCurrent(await live())) return placeholder("the PR head moved while obsolete runs were being reconciled");
      try {
        const result = await api(`/actions/runs/${target.id}/cancel`, "POST") as { status: number };
        log(`Cancellation accepted: run ${target.id}, attempt ${target.run_attempt}, obsolete head ${target.head_sha}: HTTP ${result.status}`);
      } catch (error) {
        // A refusal is evidence, never permission to force-cancel or suppress the new head's suites.
        log(`::warning::Could not cancel obsolete run ${target.id}: ${(error as Error).message}`);
      }
    }
  }
  // No pass is reused: this run's suite is now the head's latest, so a placeholder here would erase an earlier pass.
  // Native queue:max keeps it waiting behind the run before it on this head.
  if (!isCurrent(await live())) return placeholder("the PR head moved before its suites were admitted");
  return plan;
}

export function githubApi(repository: string | undefined, token: string | undefined, apiUrl = "https://api.github.com", request = fetch) {
  if (!token) throw new Error("GITHUB_TOKEN is required for live macOS planning");
  return async (path: string, method: "GET" | "POST" = "GET"): Promise<unknown> => {
    const response = await request(`${apiUrl}/repos/${repository}${path}`, { method,
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10" },
      signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`${method} ${path}: HTTP ${response.status}: ${await response.text()}`);
    return method === "POST" ? { status: response.status } : response.json();
  };
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.filename === realpathSync(process.argv[1])) {
  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  const event = process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")) : {};
  const initial = planMacosPackageTests(eventName, event);
  let plan = initial;
  if (initial.eligible || eventName === "pull_request" || eventName === "pull_request_review") {
    try {
      plan = await reconcileMacosPackageTests(eventName, event, process.env.GITHUB_RUN_ID,
        githubApi(process.env.GITHUB_REPOSITORY, process.env.GITHUB_TOKEN, process.env.GITHUB_API_URL));
    } catch (error) {
      // For an approval event, reconciliation saves runner time, so a failed read must not remove its suite coverage.
      // A pull_request run, or any other review's run, tests only on an approval it read, so a failed read leaves the head
      // untested: a maintainer's next approval of the head runs the suites again.
      console.warn(`::warning::macOS reconciliation stopped; ${initial.eligible ? "using the plain suite plan"
        : "no approval was read, so the required suites don't run"}: ${(error as Error).message}`);
    }
  }
  const lines = [`eligible=${plan.eligible}`, `head=${plan.head}`, `matrix=${JSON.stringify(plan.matrix)}`];
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  const summary = plan.eligible ? `Required macOS package suites run: ${plan.reason}.` : `Required macOS package suites not run: ${plan.reason}.`;
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  console.log(summary);
}
