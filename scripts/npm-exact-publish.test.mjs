// The approved-archive publisher (scripts/npm-exact-publish.mjs) is one release state machine. These tests
// drive it through a fake registry and a fake npm: an upload can be accepted but not served for a while (npm
// scans new versions before they are installable), a response can be lost, a package can be refused, and
// served bytes can differ from the approved bytes. No test reaches the network or a real registry.

import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import {
  PACKAGES, classifyPublish, compareVersions, digests, emptyLedger, planRelease, planUpload, readInputs,
  readTarEntries, runRelease, stageTag, validateInputs, verifyArchive, verifyTag, fetchVerify, ReleaseStop,
  uploadStatus, reserveRun, recordRun, main, NPM_CALL_MINUTES, MAX_OBSERVE_MINUTES, mergeLedgers,
} from "./npm-exact-publish.mjs";

const COMMIT = "a".repeat(40);
const TREE = "b".repeat(40);
const V = "0.7.28";
const PREV = "0.7.27";
const REPO = "mvschwarz/openrig";

// ---------- archive fixtures (a minimal ustar writer) ----------

function tarEntry(name, text) {
  const data = Buffer.from(text);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write("        ", 148);
  header[156] = 48;
  header.write("ustar\0", 257);
  header.write("00", 263);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return Buffer.concat([header, data, Buffer.alloc(Math.ceil(data.length / 512) * 512 - data.length)]);
}
const tgz = (entries) => gzipSync(Buffer.concat([...entries.map(([n, t]) => tarEntry(n, t)), Buffer.alloc(1024)]));
const stamp = (commit = COMMIT, dirty = false) =>
  `export const BUILD_INFO = {\n  semver: "${V}",\n  commit: "${commit}",\n  dirty: ${dirty},\n  builtAt: "2026-12-01T00:00:00Z",\n};\n`;

function cliArchive({ version = V, name = "@openrig/cli", commit = COMMIT, dirty = false, repo = `https://github.com/${REPO}`, extra = "" } = {}) {
  return tgz([
    ["package/package.json", JSON.stringify({ name, version, repository: { type: "git", url: repo } })],
    ["package/dist/build-info.js", stamp(commit, dirty)],
    ["package/daemon/dist/build-info.js", stamp(commit, dirty)],
    ["package/README.md", `OpenRig ${version}${extra}`],
  ]);
}
function acpArchive({ version = V, pin = V, repo = `https://github.com/${REPO}` } = {}) {
  return tgz([["package/package.json", JSON.stringify({
    name: "@openrig/acp", version, repository: { type: "git", url: repo, directory: "packages/acp" },
    dependencies: { "@openrig/cli": pin },
  })]]);
}

function inputsFor(cli, acp, overrides = {}) {
  const d = (buf) => { const x = digests(buf); return { sha256: x.sha256, integrity: x.integrity, size: x.size }; };
  return {
    repository: REPO, version: V, commit: COMMIT, tree: TREE, expectedPreviousLatest: PREV,
    stagingReleaseId: "777", retryAfterUnknown: "none", observeMinutes: 3, run: "100-1",
    packages: { cli: { ...d(cli), assetId: "11" }, acp: { ...d(acp), assetId: "12" } },
    ...overrides,
  };
}

// ---------- a fake registry and npm ----------

function world({ cli = cliArchive(), acp = acpArchive(), tags = {}, served = {}, scanPolls = 1 } = {}) {
  const registry = { "@openrig/cli": { versions: {}, tags: { latest: PREV, rc: "0.6.4-rc.1", ...(tags.cli ?? {}) } },
    "@openrig/acp": { versions: {}, tags: { latest: PREV, ...(tags.acp ?? {}) } } };
  const bytes = { "@openrig/cli": cli, "@openrig/acp": acp };
  for (const [name, buf] of Object.entries(served)) {
    registry[name].versions[V] = { buf, pendingPolls: 0 };
  }
  const calls = [];
  const observe = (name) => {
    const entry = registry[name].versions[V];
    if (!entry) return null;
    if (entry.pendingPolls > 0) { entry.pendingPolls--; return null; }
    return entry;
  };
  const tarballUrl = (name) => `https://registry.example/${name}/-/${V}.tgz`;
  // Faults: `fail[name]` = number of version-document reads that throw; an entry's `partial` = "meta" or
  // "tarball" serves the version document but not the rest.
  const fail = {};
  const client = {
    async versionDoc(name, version) {
      calls.push(["read", name, "doc"]);
      if (fail[name] > 0) { fail[name]--; throw new Error("registry returned 503"); }
      const entry = version === V ? observe(name) : null;
      return entry ? { dist: { integrity: digests(entry.buf).integrity, tarball: tarballUrl(name) } } : null;
    },
    async installMeta(name) {
      const entry = registry[name].versions[V];
      const listed = entry && entry.pendingPolls === 0 && entry.partial !== "meta";
      return { versions: listed ? { [V]: { dist: { integrity: digests(entry.buf).integrity } } } : {} };
    },
    async distTags(name) { return { ...registry[name].tags }; },
    async tarball(url) {
      const name = url.includes("@openrig/cli") ? "@openrig/cli" : "@openrig/acp";
      const entry = registry[name].versions[V];
      return entry && entry.partial !== "tarball" ? entry.buf : null;
    },
  };
  const behaviour = { publish: {}, rm: {} };
  const npm = {
    publish(file, tag) {
      const name = file.includes("openrig-cli") ? "@openrig/cli" : "@openrig/acp";
      calls.push(["publish", name, tag]);
      const mode = behaviour.publish[name]?.shift?.() ?? "ok";
      if (mode === "refuse") return { status: 1, stdout: "", stderr: "npm error code E401\nnpm error 401 Unauthorized - OIDC" };
      if (mode === "conflict") return { status: 1, stdout: "", stderr: "npm error code E403\nnpm error cannot publish over the previously published versions" };
      if (!registry[name].versions[V]) registry[name].versions[V] = { buf: readFileSync(file), pendingPolls: scanPolls };
      registry[name].tags[tag] = V;
      if (mode === "lost") return { status: null, stdout: "", stderr: "", error: "ETIMEDOUT" };
      if (mode === "accept-never-serve") { registry[name].versions[V].pendingPolls = 1e9; }
      if (mode === "killed") { registry[name].versions[V].pendingPolls = 1e9; throw new Error("runner lost after npm accepted the upload"); }
      return { status: 0, stdout: `+ ${name}@${V}`, stderr: "" };
    },
    distTagAdd(name, version, tag) { calls.push(["dist-tag-add", name, tag]); registry[name].tags[tag] = version; return { status: 0, stderr: "" }; },
    distTagRm(name, tag) {
      calls.push(["dist-tag-rm", name, tag]);
      const mode = behaviour.rm[name] ?? "ok";
      if (mode === "fail") return { status: 1, stderr: "npm error code E500" };
      delete registry[name].tags[tag];
      return mode === "lost" ? { status: null, stderr: "", error: "ETIMEDOUT" } : { status: 0, stderr: "" };
    },
  };
  const archivesDir = mkdtempSync(join(tmpdir(), "npm-exact-test-"));
  writeFileSync(join(archivesDir, `openrig-cli-${V}.tgz`), cli);
  writeFileSync(join(archivesDir, `openrig-acp-${V}.tgz`), acp);
  let clock = Date.parse("2026-12-03T00:00:00Z");
  const now = () => new Date(clock);
  const sleep = async (ms) => { clock += ms; };
  const install = (_npm, spec) => {
    calls.push(["install", spec]);
    const acpServed = registry["@openrig/acp"].versions[V]?.pendingPolls === 0;
    const cliServed = registry["@openrig/cli"].versions[V]?.pendingPolls === 0;
    const wantLatest = spec.endsWith("@latest");
    const acpVersion = wantLatest ? registry["@openrig/acp"].tags.latest : V;
    const cliVersion = wantLatest ? registry["@openrig/cli"].tags.latest : V;
    const ok = acpServed && cliServed && acpVersion === V && cliVersion === V;
    return { ok, detail: `${spec}: acp ${acpVersion}, cli ${cliVersion}` };
  };
  return { registry, client, npm, calls, behaviour, fail, archivesDir, now, sleep, install, cli, acp, bytes };
}

// Like the workflow, a run starts with this run's reservation of both packages (the reserve job's job).
const reserveBoth = (ledger, runId) => reserveRun({ ledger, inputs: { run: runId },
  plan: { packages: { cli: { upload: { action: "upload" } }, acp: { upload: { action: "upload" } } } } });
const run = (w, inputs, ledger = emptyLedger(V), persist = () => {}, { reserve = true } = {}) => {
  if (reserve && !ledger.runs.some((entry) => entry.run === inputs.run)) reserveBoth(ledger, inputs.run);
  return runRelease({
    inputs, registry: w.client, npm: w.npm, ledger, archivesDir: w.archivesDir, sleep: w.sleep, now: w.now,
    pollSeconds: 30, install: w.install, persist,
  });
};
const kinds = (calls, kind) => calls.filter((c) => c[0] === kind);

// ---------- inputs and archives ----------

test("inputs are read from INPUT_* variables and malformed values are refused before anything runs", () => {
  const cli = cliArchive(); const acp = acpArchive(); const good = inputsFor(cli, acp);
  const env = { GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: "5", GITHUB_RUN_ATTEMPT: "2",
    INPUT_VERSION: V, INPUT_COMMIT: COMMIT, INPUT_TREE: TREE, INPUT_EXPECTED_PREVIOUS_LATEST: PREV,
    INPUT_STAGING_RELEASE_ID: "777", INPUT_CLI_ASSET_ID: "11", INPUT_ACP_ASSET_ID: "12",
    INPUT_CLI_SIZE: String(good.packages.cli.size), INPUT_CLI_SHA256: good.packages.cli.sha256, INPUT_CLI_INTEGRITY: good.packages.cli.integrity,
    INPUT_ACP_SIZE: String(good.packages.acp.size), INPUT_ACP_SHA256: good.packages.acp.sha256, INPUT_ACP_INTEGRITY: good.packages.acp.integrity };
  const read = readInputs(env);
  assert.equal(read.run, "5-2");
  assert.equal(read.retryAfterUnknown, "none");
  assert.equal(read.observeMinutes, 45);
  for (const [key, value] of [["INPUT_COMMIT", "abc"], ["INPUT_VERSION", "v0.7.28"], ["INPUT_CLI_SHA256", "x"],
    ["INPUT_ACP_INTEGRITY", "sha1-abc"], ["INPUT_EXPECTED_PREVIOUS_LATEST", "0.7.29"], ["INPUT_RETRY_AFTER_UNKNOWN", "both"],
    ["INPUT_CLI_SIZE", "0"], ["INPUT_STAGING_RELEASE_ID", "draft"]]) {
    assert.throws(() => readInputs({ ...env, [key]: value }), ReleaseStop, key);
  }
});

test("an approved archive passes; every identity mismatch is named", () => {
  const cli = cliArchive(); const acp = acpArchive(); const inputs = inputsFor(cli, acp);
  const [cliPkg, acpPkg] = PACKAGES;
  assert.deepEqual(verifyArchive(cliPkg, cli, inputs).problems, []);
  assert.deepEqual(verifyArchive(acpPkg, acp, inputs).problems, []);
  const byteChanged = Buffer.from(cli); byteChanged[byteChanged.length - 1] ^= 1;
  assert.match(verifyArchive(cliPkg, byteChanged, inputs).problems.join(), /sha256/);
  assert.match(verifyArchive(cliPkg, Buffer.concat([cli, Buffer.from([0])]), inputs).problems.join(), /size/);
  const check = (buf, pkg, pattern) => {
    const i = inputsFor(pkg.key === "cli" ? buf : cli, pkg.key === "acp" ? buf : acp);
    assert.match(verifyArchive(pkg, buf, i).problems.join(" | "), pattern);
  };
  check(cliArchive({ name: "@openrig/clix" }), cliPkg, /name @openrig\/clix/);
  check(cliArchive({ version: "0.7.29" }), cliPkg, /version 0\.7\.29/);
  check(cliArchive({ repo: "https://github.com/someone/fork" }), cliPkg, /repository/);
  check(cliArchive({ commit: "c".repeat(40) }), cliPkg, /does not name commit/);
  check(cliArchive({ dirty: true }), cliPkg, /dirty: false/);
  check(acpArchive({ pin: "^0.7.28" }), acpPkg, /dependency \^0\.7\.28, expected exactly 0\.7\.28/);
  check(acpArchive({ pin: "0.7.27" }), acpPkg, /expected exactly/);
});

test("the tar reader finds entries behind long-name and pax headers", () => {
  const long = `package/${"d/".repeat(60)}x.json`;
  const pax = tarEntry("PaxHeader", `${String(18 + long.length).padStart(3, "0")} path=${long}\n`);
  pax[156] = 120;
  const archive = gzipSync(Buffer.concat([pax, tarEntry("ignored-short-name", "{}"), Buffer.alloc(1024)]));
  assert.deepEqual(Object.keys(readTarEntries(archive, [long])), [long]);
});

test("the tag must be annotated, peel to the approved commit, and carry the approved tree", async () => {
  const api = (overrides = {}) => ({
    async json(path) {
      if (path === `/git/ref/tags/v${V}`) return { object: { type: overrides.refType ?? "tag", sha: "t".repeat(40) } };
      if (path.startsWith("/git/tags/")) return { object: { type: "commit", sha: overrides.peel ?? COMMIT } };
      if (path === `/git/commits/${COMMIT}`) return { tree: { sha: overrides.tree ?? TREE } };
      throw new Error(path);
    },
  });
  const inputs = { version: V, commit: COMMIT, tree: TREE };
  assert.equal((await verifyTag(api(), inputs)).tag, `v${V}`);
  await assert.rejects(verifyTag(api({ refType: "commit" }), inputs), /not an annotated tag/);
  await assert.rejects(verifyTag(api({ peel: "d".repeat(40) }), inputs), /peels to/);
  await assert.rejects(verifyTag(api({ tree: "e".repeat(40) }), inputs), /has tree/);
});

test("fetch-verify reads the draft by exact asset id and stops on any wrong staging input before npm", async () => {
  const cli = cliArchive(); const acp = acpArchive();
  const fakeApi = ({ draft = true, assets, serve = {} } = {}) => ({
    async json(path) {
      if (path === "/releases/777") return { draft, assets: assets ?? [
        { id: 11, name: `openrig-cli-${V}.tgz` }, { id: 12, name: `openrig-acp-${V}.tgz` }] };
      if (path === `/git/ref/tags/v${V}`) return { object: { type: "tag", sha: "t".repeat(40) } };
      if (path.startsWith("/git/tags/")) return { object: { type: "commit", sha: COMMIT } };
      if (path === `/git/commits/${COMMIT}`) return { tree: { sha: TREE } };
      throw new Error(path);
    },
    async asset(id) { return serve[id] ?? (id === "11" ? cli : acp); },
  });
  const outDir = () => mkdtempSync(join(tmpdir(), "npm-exact-fv-"));
  const inputs = inputsFor(cli, acp);
  const ok = await fetchVerify({ inputs, api: fakeApi(), outDir: outDir() });
  assert.equal(ok.ledger.version, V);
  await assert.rejects(fetchVerify({ inputs, api: fakeApi({ draft: false }), outDir: outDir() }), /not a draft/);
  await assert.rejects(fetchVerify({ inputs, api: fakeApi({ assets: [{ id: 12, name: `openrig-acp-${V}.tgz` }] }), outDir: outDir() }), /asset 11 is not on/);
  await assert.rejects(fetchVerify({ inputs, api: fakeApi({ assets: [{ id: 11, name: "other.tgz" }, { id: 12, name: `openrig-acp-${V}.tgz` }] }), outDir: outDir() }), /expected openrig-cli/);
  await assert.rejects(fetchVerify({ inputs, api: fakeApi({ serve: { 11: cliArchive({ extra: "!" }) } }), outDir: outDir() }), /sha256/);
});

// ---------- the release state machine ----------

test("already published with the approved bytes and latest (the 0.7.27 rehearsal shape): nothing to run, no npm write", async () => {
  const w = world({ tags: { cli: { latest: V }, acp: { latest: V } } });
  w.registry["@openrig/cli"].versions[V] = { buf: w.cli, pendingPolls: 0 };
  w.registry["@openrig/acp"].versions[V] = { buf: w.acp, pendingPolls: 0 };
  const plan = await planRelease({ inputs: inputsFor(w.cli, w.acp), registry: w.client, ledger: emptyLedger(V) });
  assert.equal(plan.complete, true);
  assert.equal(plan.needsRun, false);
  const result = await run(w, inputsFor(w.cli, w.acp));
  assert.equal(result.outcome, "complete");
  assert.equal(kinds(w.calls, "publish").length + kinds(w.calls, "dist-tag-add").length + kinds(w.calls, "dist-tag-rm").length, 0);
});

test("a fresh release uploads CLI to the staging tag, waits until it is served, only then uploads ACP, then promotes CLI before ACP", async () => {
  const w = world({ scanPolls: 3 });
  const result = await run(w, inputsFor(w.cli, w.acp));
  assert.equal(result.outcome, "complete", result.detail);
  const order = w.calls.filter((c) => ["publish", "dist-tag-add", "dist-tag-rm", "install"].includes(c[0]));
  assert.deepEqual(order, [
    ["publish", "@openrig/cli", stageTag(V)],
    ["publish", "@openrig/acp", stageTag(V)],
    ["install", `@openrig/acp@${V}`],
    ["dist-tag-add", "@openrig/cli", "latest"],
    ["dist-tag-add", "@openrig/acp", "latest"],
    ["install", "@openrig/acp@latest"],
    ["dist-tag-rm", "@openrig/cli", stageTag(V)],
    ["dist-tag-rm", "@openrig/acp", stageTag(V)],
  ]);
  const acpUpload = w.calls.findIndex((c) => c[0] === "publish" && c[1] === "@openrig/acp");
  const lastCliRead = w.calls.findLastIndex((c, i) => i < acpUpload && c[0] === "read" && c[1] === "@openrig/cli");
  assert.ok(lastCliRead > 0 && w.registry["@openrig/cli"].versions[V].pendingPolls === 0, "CLI was served before ACP upload");
  assert.equal(w.registry["@openrig/cli"].tags.rc, "0.6.4-rc.1", "rc is untouched");
  assert.equal(w.registry["@openrig/cli"].tags[stageTag(V)], undefined);
});

test("every publish call disables provenance and uses the staging tag, never latest", async () => {
  const seen = [];
  const { npmRunner } = await import("./npm-exact-publish.mjs");
  const npm = npmRunner({ spawn: (bin, args, options) => { seen.push({ args, env: options.env }); return { status: 0, stdout: "", stderr: "" }; }, env: {} });
  npm.publish("/x/openrig-cli-0.7.28.tgz", stageTag(V));
  assert.ok(seen[0].args.includes("--provenance=false"));
  assert.equal(seen[0].env.NPM_CONFIG_PROVENANCE, "false");
  assert.deepEqual(seen[0].args.slice(seen[0].args.indexOf("--tag"), seen[0].args.indexOf("--tag") + 2), ["--tag", stageTag(V)]);
  assert.ok(!seen[0].args.includes("latest"));
});

test("accepted but not served within the budget is recorded as unresolved and never republished; a later run resumes", async () => {
  const w = world();
  w.behaviour.publish["@openrig/cli"] = ["accept-never-serve"];
  const first = await run(w, inputsFor(w.cli, w.acp));
  assert.equal(first.outcome, "unresolved");
  assert.equal(kinds(w.calls, "publish").length, 1);
  assert.equal(first.ledger.packages.cli.at(-1).outcome, "accepted-not-served");
  assert.equal(kinds(w.calls, "publish").filter((c) => c[1] === "@openrig/acp").length, 0, "ACP is not submitted");
  // The registry finishes scanning; the next dispatch observes, does not upload CLI again, and continues.
  w.registry["@openrig/cli"].versions[V].pendingPolls = 0;
  const second = await run(w, inputsFor(w.cli, w.acp, { run: "101-1" }), first.ledger);
  assert.equal(second.outcome, "complete", second.detail);
  assert.equal(kinds(w.calls, "publish").filter((c) => c[1] === "@openrig/cli").length, 1);
});

test("a lost publish response is pending, not absent: observed, and republished only by a recorded deliberate retry", async () => {
  const w = world();
  w.behaviour.publish["@openrig/cli"] = ["lost"];
  w.registry["@openrig/cli"].versions[V] = undefined;
  // The lost upload did land, but stays unserved through this run.
  w.npm.publish = ((original) => (file, tag) => {
    const r = original(file, tag);
    if (file.includes("openrig-cli")) w.registry["@openrig/cli"].versions[V].pendingPolls = 1e9;
    return r;
  })(w.npm.publish);
  const first = await run(w, inputsFor(w.cli, w.acp));
  assert.equal(first.outcome, "unresolved");
  assert.equal(first.ledger.packages.cli.find((e) => e.kind === "upload").outcome, "unknown");
  assert.equal(first.ledger.packages.cli.at(-1).outcome, "unknown-not-served");
  const again = await run(w, inputsFor(w.cli, w.acp, { run: "101-1" }), first.ledger);
  assert.equal(again.outcome, "unresolved");
  assert.equal(kinds(w.calls, "publish").length, 1, "no automatic republish after the observation budget");
  const retried = await run(w, inputsFor(w.cli, w.acp, { run: "102-1", retryAfterUnknown: "cli" }), again.ledger);
  const uploads = retried.ledger.packages.cli.filter((e) => e.kind === "upload");
  assert.deepEqual(uploads.map((e) => e.attempt), ["first", "retry-after-unknown"]);
  assert.equal(kinds(w.calls, "publish").length, 2);
});

test("a publish conflict means the version already exists: it is observed, not treated as absent", () => {
  assert.equal(classifyPublish({ status: 1, stderr: "npm error code E403 You cannot publish over the previously published versions" }), "conflict");
  assert.equal(classifyPublish({ status: 1, stderr: "npm error code E401\nnpm error 401 Unauthorized" }), "refused");
  assert.equal(classifyPublish({ status: 1, stderr: "npm error code EOTP" }), "refused");
  assert.equal(classifyPublish({ status: null, stderr: "", error: "ETIMEDOUT" }), "unknown");
  assert.equal(classifyPublish({ status: 1, stderr: "npm error code ECONNRESET" }), "unknown");
  assert.equal(classifyPublish({ status: 0 }), "accepted");
  // Free text that merely mentions auth is ambiguous: it may have landed, so it is unknown, not refused.
  assert.equal(classifyPublish({ status: 1, stderr: "npm error OIDC token exchange failed: socket hang up" }), "unknown");
  assert.equal(classifyPublish({ status: 1, stderr: "something forbidden happened" }), "unknown");
  const ledger = emptyLedger(V);
  ledger.packages.cli.push({ kind: "upload", outcome: "conflict" });
  assert.equal(planUpload({ key: "cli", observation: { state: "absent" }, ledger, retryAfterUnknown: "cli" }).action, "observe");
});

test("CLI-only completion: a rerun skips CLI and finishes ACP", async () => {
  const w = world();
  w.registry["@openrig/cli"].versions[V] = { buf: w.cli, pendingPolls: 0 };
  const ledger = emptyLedger(V);
  ledger.packages.cli.push({ kind: "upload", outcome: "accepted" });
  const result = await run(w, inputsFor(w.cli, w.acp), ledger);
  assert.equal(result.outcome, "complete", result.detail);
  assert.deepEqual(kinds(w.calls, "publish"), [["publish", "@openrig/acp", stageTag(V)]]);
});

test("an ACP auth refusal after CLI completed keeps CLI's state and promotes nothing", async () => {
  const w = world();
  w.behaviour.publish["@openrig/acp"] = ["refuse"];
  const result = await run(w, inputsFor(w.cli, w.acp));
  assert.equal(result.outcome, "stop-refused");
  assert.equal(result.ledger.packages.cli.at(-1).outcome, "served");
  assert.equal(result.ledger.packages.acp.find((e) => e.kind === "upload").outcome, "refused");
  assert.equal(kinds(w.calls, "dist-tag-add").length, 0);
  assert.equal(w.registry["@openrig/cli"].tags.latest, PREV);
  // A later dispatch (or the Mac fallback after reconciling) needs only ACP.
  const plan = await planRelease({ inputs: inputsFor(w.cli, w.acp), registry: w.client, ledger: result.ledger });
  assert.equal(plan.packages.cli.upload.action, "none");
  assert.equal(plan.packages.acp.upload.action, "upload");
  assert.equal(plan.packages.acp.upload.attempt, "after-refusal");
});

test("promotion interrupted between packages: a rerun moves only ACP's latest", async () => {
  const w = world({ tags: { cli: { latest: V, [stageTag(V)]: V }, acp: { [stageTag(V)]: V } } });
  w.registry["@openrig/cli"].versions[V] = { buf: w.cli, pendingPolls: 0 };
  w.registry["@openrig/acp"].versions[V] = { buf: w.acp, pendingPolls: 0 };
  const result = await run(w, inputsFor(w.cli, w.acp));
  assert.equal(result.outcome, "complete", result.detail);
  assert.deepEqual(kinds(w.calls, "dist-tag-add"), [["dist-tag-add", "@openrig/acp", "latest"]]);
  assert.equal(kinds(w.calls, "publish").length, 0);
});

test("an old replay after a newer release is refused: latest never moves backwards", async () => {
  const w = world({ tags: { cli: { latest: "0.7.29" }, acp: { latest: "0.7.29" } } });
  w.registry["@openrig/cli"].versions[V] = { buf: w.cli, pendingPolls: 0 };
  w.registry["@openrig/acp"].versions[V] = { buf: w.acp, pendingPolls: 0 };
  const plan = await planRelease({ inputs: inputsFor(w.cli, w.acp), registry: w.client, ledger: emptyLedger(V) });
  assert.equal(plan.needsRun, false);
  assert.match(plan.stops.join(), /refuse-old-replay/);
  const result = await run(w, inputsFor(w.cli, w.acp));
  assert.equal(result.outcome, "stop-old-replay");
  assert.equal(kinds(w.calls, "dist-tag-add").length, 0);
  assert.equal(w.registry["@openrig/cli"].tags.latest, "0.7.29");
});

test("an unexpected latest (neither the predecessor nor this version) is refused", async () => {
  const w = world({ tags: { cli: { latest: "0.7.25" } } });
  const result = await run(w, inputsFor(w.cli, w.acp));
  assert.equal(result.outcome, "stop-unexpected-latest");
  assert.equal(kinds(w.calls, "dist-tag-add").length + kinds(w.calls, "publish").length, 0, "refused before any upload");
});

test("served bytes that differ from the approved bytes stop the release (local divergent fixture, never published)", async () => {
  const divergent = cliArchive({ extra: " (different bytes, same name and version)" });
  const w = world();
  w.registry["@openrig/cli"].versions[V] = { buf: divergent, pendingPolls: 0 };
  const plan = await planRelease({ inputs: inputsFor(w.cli, w.acp), registry: w.client, ledger: emptyLedger(V) });
  assert.match(plan.stops.join(), /divergent/);
  assert.equal(plan.needsRun, false);
  const result = await run(w, inputsFor(w.cli, w.acp));
  assert.equal(result.outcome, "stop-divergent");
  assert.equal(kinds(w.calls, "publish").length + kinds(w.calls, "dist-tag-add").length, 0);
});

test("the staging tag is removed only while it points at this version", async () => {
  const w = world({ tags: { cli: { latest: V, [stageTag(V)]: "0.7.28-other" }, acp: { latest: V, [stageTag(V)]: V } } });
  w.registry["@openrig/cli"].versions[V] = { buf: w.cli, pendingPolls: 0 };
  w.registry["@openrig/acp"].versions[V] = { buf: w.acp, pendingPolls: 0 };
  const result = await run(w, inputsFor(w.cli, w.acp));
  assert.deepEqual(kinds(w.calls, "dist-tag-rm"), [["dist-tag-rm", "@openrig/acp", stageTag(V)]]);
  assert.equal(result.ledger.packages.cli.find((e) => e.kind === "cleanup").outcome, "left");
});

// ---------- review r0: durability across interruption (F1) ----------

test("a run killed after npm accepted the upload leaves a persisted intent; the next dispatch observes, never uploads as first", async () => {
  const w = world();
  w.behaviour.publish["@openrig/cli"] = ["killed"];
  let persisted = null;
  const ledger = emptyLedger(V);
  reserveRun({ ledger, plan: { packages: { cli: { upload: { action: "upload" } }, acp: { upload: { action: "upload" } } } },
    inputs: { run: "100-1" } });
  await assert.rejects(run(w, inputsFor(w.cli, w.acp), ledger, (current) => { persisted = structuredClone(current); }), /runner lost/);
  assert.equal(persisted.packages.cli.at(-1).kind, "upload-intent", "the intent was on disk before npm was called");
  // The record job finds the event file (captured up to the kill); the registry still returns 404.
  const recorded = recordRun({ base: emptyLedger(V), reserved: ledger, published: persisted, plan: null, inputs: { run: "100-1" } });
  assert.equal(uploadStatus(recorded, "cli"), "unknown");
  const plan = await planRelease({ inputs: inputsFor(w.cli, w.acp, { run: "101-1" }), registry: w.client, ledger: recorded });
  assert.equal(plan.packages.cli.upload.action, "observe");
  // ACP was reserved, but the captured event file shows its upload never started: that reservation is released.
  assert.equal(uploadStatus(recorded, "acp"), null);
  const again = await run(w, inputsFor(w.cli, w.acp, { run: "101-1" }), recorded);
  assert.equal(again.outcome, "unresolved");
  assert.equal(kinds(w.calls, "publish").length, 1, "no second upload without the explicit retry");
});

test("a lost publish-job event file leaves the reservation standing as a possible attempt", async () => {
  const w = world();
  const ledger = emptyLedger(V);
  reserveRun({ ledger, plan: { packages: { cli: { upload: { action: "upload" } }, acp: { upload: { action: "none" } } } },
    inputs: { run: "100-1" } });
  // The runner was lost: no event file reached the record job.
  const recorded = recordRun({ base: emptyLedger(V), reserved: structuredClone(ledger), published: null, plan: null, inputs: { run: "100-1" } });
  assert.equal(recorded.runs.at(-1).events, "missing");
  assert.equal(uploadStatus(recorded, "cli"), "unknown");
  assert.equal(uploadStatus(recorded, "acp"), null, "ACP was never reserved");
  const plan = await planRelease({ inputs: inputsFor(w.cli, w.acp, { run: "101-1" }), registry: w.client, ledger: recorded });
  assert.equal(plan.packages.cli.upload.action, "observe");
  // Only the deliberate retry may upload again, and it is recorded as one.
  const retried = await run(w, inputsFor(w.cli, w.acp, { run: "102-1", retryAfterUnknown: "cli" }), recorded);
  assert.equal(retried.ledger.packages.cli.find((e) => e.kind === "upload").attempt, "retry-after-unknown");
});

test("a re-run of failed jobs refuses before npm: its artifacts carry no reservation for the new attempt", async () => {
  const cli = cliArchive(); const acp = acpArchive(); const i = inputsFor(cli, acp);
  const dir = mkdtempSync(join(tmpdir(), "npm-exact-rerun-"));
  const ledger = emptyLedger(V);
  reserveRun({ ledger, plan: { packages: { cli: { upload: { action: "upload" } } } }, inputs: { run: "900-1" } });
  writeFileSync(join(dir, "ledger.reserved.json"), JSON.stringify(ledger));
  const env = { NPM_EXACT_DIR: dir, GITHUB_REPOSITORY: REPO, GITHUB_RUN_ID: "900", GITHUB_RUN_ATTEMPT: "2",
    INPUT_VERSION: V, INPUT_COMMIT: COMMIT, INPUT_TREE: TREE, INPUT_EXPECTED_PREVIOUS_LATEST: PREV, INPUT_STAGING_RELEASE_ID: "777",
    INPUT_CLI_ASSET_ID: "11", INPUT_CLI_SIZE: String(i.packages.cli.size), INPUT_CLI_SHA256: i.packages.cli.sha256, INPUT_CLI_INTEGRITY: i.packages.cli.integrity,
    INPUT_ACP_ASSET_ID: "12", INPUT_ACP_SIZE: String(i.packages.acp.size), INPUT_ACP_SHA256: i.packages.acp.sha256, INPUT_ACP_INTEGRITY: i.packages.acp.integrity };
  await assert.rejects(main(["run"], env), /no reservation for run 900-2/);
});

// ---------- review r1: the durable reservation cannot be hidden or bypassed ----------

test("a stale newer ledger file on the draft cannot hide an earlier reservation (fetch-verify merges every file)", async () => {
  const w = world();
  const reserved = emptyLedger(V);
  reserveBoth(reserved, "100-1");
  // The record job lost both artifacts and (before this fix) uploaded the stale base ledger as a newer asset.
  const stale = recordRun({ base: emptyLedger(V), reserved: null, published: null, plan: null, inputs: { run: "100-1" } });
  const files = { 20: reserved, 21: stale };
  const api = {
    async json(path) {
      if (path === "/releases/777") return { draft: true, assets: [
        { id: 11, name: `openrig-cli-${V}.tgz` }, { id: 12, name: `openrig-acp-${V}.tgz` },
        { id: 20, name: `npm-publish-ledger-${V}-100-1-reserve.json` }, { id: 21, name: `npm-publish-ledger-${V}-100-1.json` }] };
      if (path === `/git/ref/tags/v${V}`) return { object: { type: "tag", sha: "t".repeat(40) } };
      if (path.startsWith("/git/tags/")) return { object: { type: "commit", sha: COMMIT } };
      if (path === `/git/commits/${COMMIT}`) return { tree: { sha: TREE } };
      throw new Error(path);
    },
    async asset(id) {
      if (files[id]) return Buffer.from(JSON.stringify(files[id]));
      return id === "11" ? w.cli : w.acp;
    },
  };
  const { ledger } = await fetchVerify({ inputs: inputsFor(w.cli, w.acp, { run: "101-1" }), api, outDir: mkdtempSync(join(tmpdir(), "npm-exact-merge-")) });
  assert.equal(uploadStatus(ledger, "cli", "101-1"), "unknown");
  assert.equal(uploadStatus(ledger, "acp", "101-1"), "unknown");
  const plan = await planRelease({ inputs: inputsFor(w.cli, w.acp, { run: "101-1" }), registry: w.client, ledger });
  assert.equal(plan.packages.cli.upload.action, "observe");
  const next = await run(w, inputsFor(w.cli, w.acp, { run: "101-1" }), ledger);
  assert.equal(next.outcome, "unresolved");
  assert.equal(kinds(w.calls, "publish").length, 0, "no automatic upload without the selected retry");
});

test("record refuses to write when the reserve job ran but its ledger cannot be read", () => {
  assert.throws(() => recordRun({ base: emptyLedger(V), reserved: null, published: null, plan: null,
    inputs: { run: "100-1" }, reserveRan: true }), /nothing recorded, the draft's reservation stands/);
});

test("merging keeps the strongest knowledge of a run's events", () => {
  const a = emptyLedger(V); a.runs.push({ run: "100-1", events: "captured", outcome: "complete" });
  const b = emptyLedger(V); b.runs.push({ run: "100-1", events: "none", outcome: "no-publish-run" });
  assert.equal(mergeLedgers(V, [a, b]).runs[0].events, "captured");
  assert.equal(mergeLedgers(V, [b, a]).runs[0].events, "captured");
  assert.throws(() => mergeLedgers(V, [{ ...a, version: "0.7.27" }]), /not 0\.7\.28/);
});

test("the reservation covers every package not already served, and the run never uploads an unreserved one", async () => {
  // The plan saw CLI partly served (observe) and ACP absent (upload): both are reserved.
  const ledger = emptyLedger(V);
  assert.deepEqual(reserveRun({ ledger, inputs: { run: "100-1" },
    plan: { packages: { cli: { upload: { action: "observe" } }, acp: { upload: { action: "upload" } } } } }), ["cli", "acp"]);
  // A run whose reservation somehow lacks CLI refuses CLI's upload instead of making it.
  const w = world();
  const partial = emptyLedger(V);
  reserveRun({ ledger: partial, inputs: { run: "100-1" }, plan: { packages: { acp: { upload: { action: "upload" } } } } });
  const result = await run(w, inputsFor(w.cli, w.acp), partial, () => {}, { reserve: false });
  assert.equal(result.outcome, "unresolved");
  assert.match(result.detail, /did not reserve/);
  assert.equal(kinds(w.calls, "publish").length, 0);
});

// ---------- review r0: unknown or partial registry state is pending, never permission (F2) ----------

test("an unreadable registry before upload uploads nothing and ends unresolved", async () => {
  const w = world();
  w.fail["@openrig/cli"] = 1e9;
  const result = await run(w, inputsFor(w.cli, w.acp));
  assert.equal(result.outcome, "unresolved");
  assert.match(result.detail, /registry state unknown/);
  assert.equal(kinds(w.calls, "publish").length, 0);
});

test("a transient registry failure is waited out, then the known state decides", async () => {
  const w = world();
  w.fail["@openrig/cli"] = 2;
  const result = await run(w, inputsFor(w.cli, w.acp));
  assert.equal(result.outcome, "complete", result.detail);
  assert.equal(kinds(w.calls, "publish").filter((c) => c[1] === "@openrig/cli").length, 1);
});

for (const partial of ["meta", "tarball"]) {
  test(`a version document present with the ${partial === "meta" ? "install metadata missing" : "tarball 404"} and an empty ledger is pending, not absent`, async () => {
    const w = world();
    w.registry["@openrig/cli"].versions[V] = { buf: w.cli, pendingPolls: 0, partial };
    const plan = await planRelease({ inputs: inputsFor(w.cli, w.acp), registry: w.client, ledger: emptyLedger(V) });
    assert.equal(plan.packages.cli.upload.action, "observe");
    const result = await run(w, inputsFor(w.cli, w.acp));
    assert.equal(result.outcome, "unresolved");
    assert.equal(kinds(w.calls, "publish").length, 0);
    // Serving catches up: the next dispatch continues without uploading CLI.
    delete w.registry["@openrig/cli"].versions[V].partial;
    const next = await run(w, inputsFor(w.cli, w.acp, { run: "101-1" }), result.ledger);
    assert.equal(next.outcome, "complete", next.detail);
    assert.deepEqual(kinds(w.calls, "publish"), [["publish", "@openrig/acp", stageTag(V)]]);
  });
}

// ---------- review r0: cleanup reports its real outcome (F3) ----------

test("a staging-tag removal that did not take leaves the run unresolved", async () => {
  const w = world();
  w.behaviour.rm["@openrig/acp"] = "fail";
  const result = await run(w, inputsFor(w.cli, w.acp));
  assert.equal(result.outcome, "unresolved");
  assert.match(result.detail, /@openrig\/acp stage-0\.7\.28 not-removed/);
  assert.equal(result.ledger.packages.acp.find((e) => e.kind === "cleanup").outcome, "not-removed");
});

test("a lost removal response whose effect is confirmed by read-back completes", async () => {
  const w = world();
  w.behaviour.rm["@openrig/cli"] = "lost";
  const result = await run(w, inputsFor(w.cli, w.acp));
  assert.equal(result.outcome, "complete", result.detail);
  assert.equal(result.ledger.packages.cli.find((e) => e.kind === "cleanup").outcome, "removed");
});

test("registry reads escape every slash in a scoped name", async () => {
  const { registryClient } = await import("./npm-exact-publish.mjs");
  const urls = [];
  const client = registryClient({ registry: "https://r.example", fetchImpl: async (url) => { urls.push(url); return { status: 404, ok: false }; } });
  await client.versionDoc("@openrig/cli", V);
  await client.distTags("@openrig/cli");
  assert.deepEqual(urls, [`https://r.example/@openrig%2fcli/${V}`, "https://r.example/-/package/@openrig%2fcli/dist-tags"]);
});

test("versions compare numerically and a prerelease sorts below its release", () => {
  assert.ok(compareVersions("0.7.10", "0.7.9") > 0);
  assert.ok(compareVersions("0.6.4-rc.1", "0.6.4") < 0);
  assert.equal(compareVersions("0.7.28", "0.7.28"), 0);
  assert.throws(() => validateInputs({ ...inputsFor(cliArchive(), acpArchive()), expectedPreviousLatest: V }), /older than version/);
});

// ---------- the workflow keeps its permissions apart ----------

test("only the publish job has npm identity; it is bound to the npm-publish environment and runs from main only", () => {
  const doc = YAML.parse(readFileSync(join(import.meta.dirname, "..", ".github", "workflows", "publish-npm.yml"), "utf8"));
  assert.deepEqual(Object.keys(doc.on), ["workflow_dispatch"]);
  assert.deepEqual(doc.permissions, {});
  assert.equal(doc.concurrency.group, "npm-publish");
  assert.equal(doc.concurrency["cancel-in-progress"], false);
  for (const [id, job] of Object.entries(doc.jobs)) {
    assert.match(String(job.if), /github\.ref == 'refs\/heads\/main'/, `${id} runs only from main`);
    const idToken = job.permissions?.["id-token"];
    if (id === "publish") {
      assert.equal(idToken, "write");
      assert.equal(job.environment, "npm-publish");
      assert.deepEqual(job.permissions, { "id-token": "write", contents: "read" });
      assert.match(String(job.if), /needs\.plan\.outputs\.needs_run == 'true'/);
      const steps = job.steps.map((s) => String(s.run ?? ""));
      assert.ok(steps.some((s) => /npm@11\.21\.3/.test(s)), "pins an npm that supports OIDC dist-tag");
      assert.ok(!job.steps.some((s) => s.with?.["registry-url"]), "no registry-url: no token placeholder in .npmrc");
    } else {
      assert.equal(idToken, undefined, `${id} has no npm identity`);
      assert.equal(job.environment, undefined, `${id} is not in the publish environment`);
    }
    for (const step of job.steps) {
      if (step.uses?.startsWith("actions/checkout@")) assert.equal(step.with?.["persist-credentials"], false, `${id} checkout`);
      assert.doesNotMatch(String(step.run ?? ""), /\$\{\{/, `${id} run steps read inputs from env, not expressions`);
    }
  }
  assert.deepEqual(doc.jobs.plan.permissions, {});
  // The reserve job writes the draft before npm identity exists, and publish cannot start without it.
  assert.deepEqual(doc.jobs.reserve.permissions, { contents: "write" });
  assert.deepEqual(doc.jobs.publish.needs, ["plan", "reserve"]);
  assert.ok(doc.jobs.record.needs.includes("reserve") && doc.jobs.record.needs.includes("publish"));
  // The publish job's cap covers its worst path: two observations plus eight capped npm calls
  // (two uploads, two installs, two promotions, two cleanups).
  const worst = 2 * MAX_OBSERVE_MINUTES + 8 * NPM_CALL_MINUTES;
  assert.ok(doc.jobs.publish["timeout-minutes"] > worst, `publish timeout ${doc.jobs.publish["timeout-minutes"]} exceeds ${worst}`);
  assert.match(doc.on.workflow_dispatch.inputs.observe_minutes.description, new RegExp(`1-${MAX_OBSERVE_MINUTES}`));
});

test("the current run's own reservation is not an earlier attempt", () => {
  const ledger = emptyLedger(V);
  reserveRun({ ledger, plan: { packages: { cli: { upload: { action: "upload" } } } }, inputs: { run: "100-1" } });
  assert.equal(uploadStatus(ledger, "cli", "100-1"), null);
  assert.equal(uploadStatus(ledger, "cli", "101-1"), "unknown");
  assert.equal(planUpload({ key: "cli", observation: { state: "absent" }, ledger, retryAfterUnknown: "none", currentRun: "100-1" }).attempt, "first");
});
