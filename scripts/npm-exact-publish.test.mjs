// The approved-archive publisher (scripts/npm-exact-publish.mjs) is one release state machine. These tests
// drive it through a fake registry and a fake npm: an upload can be accepted but not served for a while (npm
// scans new versions before they are installable), a response can be lost, a package can be refused, and
// served bytes can differ from the approved bytes. No test reaches the network or a real registry.

import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
import {
  PACKAGES, classifyPublish, compareVersions, digests, emptyLedger, planRelease, planUpload, readInputs,
  readTarEntries, runRelease, stageTag, validateInputs, verifyArchive, verifyTag, fetchVerify, ReleaseStop,
  uploadStatus, reserveRun, recordRun, main, NPM_CALL_MINUTES, MAX_OBSERVE_MINUTES, mergeLedgers,
  validateLedger, observeSafely, registryClient, npmRunner, observePackage, REQUEST_TIMEOUT_MS, githubApi,
} from "./npm-exact-publish.mjs";

const COMMIT = "a".repeat(40);
const TREE = "b".repeat(40);
const V = "0.7.28";
const PREV = "0.7.27";
const REPO = "mvschwarz/openrig";

test("ledger upload sends only the selected buffer bytes", async () => {
  const api = githubApi({
    repository: REPO,
    token: undefined,
    fetchImpl: async (url, init) => {
      const request = new Request(url, init);
      assert.equal(request.method, "POST");
      assert.equal(await request.text(), '{"run":42}');
      return Response.json({ id: 42 });
    },
  });
  const bytes = Buffer.from('prefix{"run":42}suffix');
  assert.deepEqual(await api.uploadAsset("1", "ledger.json", bytes.subarray(6, -6)), { id: 42 });
});

// ---------- archive fixtures (a minimal ustar writer) ----------

function tarEntry(name, text, type = "0") {
  const data = Buffer.from(text);
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  header.write("0000644\0", 100);
  header.write("0000000\0", 108);
  header.write("0000000\0", 116);
  header.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("00000000000\0", 136);
  header.write("        ", 148);
  header.write(type, 156, 1, "latin1");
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
      if (!entry || entry.partial === "tarball") return null;
      calls.push(["tarball-served", name]);
      return entry.buf;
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
  // An install resolves ACP by the spec and then the CLI ACP pins exactly (the CLI's own latest tag plays no part).
  const servedEntry = (name, version) => {
    const entry = registry[name].versions[version];
    return entry && entry.pendingPolls === 0 && !entry.partial ? entry : null;
  };
  const behaviourInstall = { fail: new Set() };
  const install = (_npm, spec) => {
    calls.push(["install", spec]);
    const acpVersion = spec.endsWith("@latest") ? registry["@openrig/acp"].tags.latest : spec.split("@").at(-1);
    const cliVersion = servedEntry("@openrig/acp", acpVersion) ? acpVersion : null;
    const ok = !behaviourInstall.fail.has(spec) && Boolean(cliVersion && servedEntry("@openrig/cli", cliVersion)) && acpVersion === V;
    return { ok, detail: `${spec}: acp ${acpVersion}, cli ${cliVersion}` };
  };
  const verifyLatest = () => install(null, "@openrig/acp@latest");
  return { registry, client, npm, calls, behaviour, behaviourInstall, fail, archivesDir, now, sleep, install, verifyLatest, cli, acp, bytes };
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

// A PAX record is "<length> path=<value>\n", where <length> counts the whole record including its own digits.
function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let length = body.length + 1;
  while (String(length).length + body.length !== length) length = String(length).length + body.length;
  return `${length}${body}`;
}

test("the tar reader finds entries behind a PAX path header and a GNU long-name header", () => {
  const long = `package/${"d/".repeat(60)}x.json`;
  assert.ok(long.length > 100, "the name does not fit a ustar name field");
  const record = paxRecord("path", long);
  assert.equal(Number(record.split(" ")[0]), Buffer.byteLength(record));
  const pax = gzipSync(Buffer.concat([tarEntry("PaxHeader/x", record, "x"), tarEntry("short-pax", "{}"), Buffer.alloc(1024)]));
  assert.deepEqual(Object.keys(readTarEntries(pax, [long])), [long]);
  const gnu = gzipSync(Buffer.concat([tarEntry("././@LongLink", `${long}\0`, "L"), tarEntry("short-gnu", "{}"), Buffer.alloc(1024)]));
  assert.deepEqual(Object.keys(readTarEntries(gnu, [long])), [long]);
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
  const plan = await planRelease({ inputs: inputsFor(w.cli, w.acp), registry: w.client, ledger: emptyLedger(V), verifyLatest: w.verifyLatest });
  assert.equal(plan.complete, true);
  assert.equal(plan.needsRun, false);
  assert.equal(plan.latestInstall.ok, true);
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
  // The CLI's approved tarball was fetched and verified (served) before ACP was submitted.
  const acpUpload = w.calls.findIndex((c) => c[0] === "publish" && c[1] === "@openrig/acp");
  const cliServed = w.calls.findIndex((c) => c[0] === "tarball-served" && c[1] === "@openrig/cli");
  assert.ok(cliServed >= 0 && cliServed < acpUpload, "CLI served before ACP upload");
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

// ---------- review r3 (CodeRabbit dispositions) ----------

test("CR-F1: a failed or interrupted @latest proof stays unfinished and is re-proved without republishing", async () => {
  // Promoted both, then the @latest install failed: the run is not complete.
  const w = world();
  w.behaviourInstall.fail.add("@openrig/acp@latest");
  const first = await run(w, inputsFor(w.cli, w.acp));
  assert.equal(first.outcome, "stop-install");
  assert.equal(first.ledger.packages.acp.find((e) => e.kind === "install-exact").outcome, "ok");
  assert.equal(first.ledger.packages.acp.find((e) => e.kind === "install-latest").outcome, "failed");
  // Redispatch with both served and latest, stage tags still present from the cut-off run: the plan still has work.
  const plan = await planRelease({ inputs: inputsFor(w.cli, w.acp, { run: "101-1" }), registry: w.client, ledger: first.ledger, verifyLatest: w.verifyLatest });
  assert.equal(plan.complete, false);
  // With the stage tags gone (as after an interruption between promotion and proof), the plan itself re-proves.
  delete w.registry["@openrig/cli"].tags[stageTag(V)];
  delete w.registry["@openrig/acp"].tags[stageTag(V)];
  const failing = await planRelease({ inputs: inputsFor(w.cli, w.acp, { run: "102-1" }), registry: w.client, ledger: first.ledger, verifyLatest: w.verifyLatest });
  assert.equal(failing.complete, false);
  assert.equal(failing.needsRun, false);
  assert.match(failing.unfinished.join(), /@latest install proof failed/);
  const recorded = recordRun({ base: first.ledger, reserved: null, published: null, plan: failing, inputs: { run: "102-1" } });
  assert.equal(recorded.packages.acp.at(-1).kind, "install-latest");
  assert.equal(recorded.runs.at(-1).outcome, "latest-proof-unfinished");
  w.behaviourInstall.fail.delete("@openrig/acp@latest");
  const proved = await planRelease({ inputs: inputsFor(w.cli, w.acp, { run: "103-1" }), registry: w.client, ledger: recorded, verifyLatest: w.verifyLatest });
  assert.equal(proved.complete, true);
  assert.equal(kinds(w.calls, "publish").length, 2, "no republish while re-proving");
  // Without a proof function the plan never claims completion.
  const unproved = await planRelease({ inputs: inputsFor(w.cli, w.acp, { run: "104-1" }), registry: w.client, ledger: recorded });
  assert.equal(unproved.complete, false);
});

test("CR-F2: the publish call disables npm's transport retries; reads and installs keep theirs", () => {
  const seen = [];
  const npm = npmRunner({ spawn: (bin, args) => { seen.push(args); return { status: 0, stdout: "", stderr: "" }; }, env: {} });
  npm.publish("/x/openrig-cli-0.7.28.tgz", stageTag(V));
  npm.distTagAdd("@openrig/cli", V, "latest");
  npm.install("/tmp/x", `@openrig/acp@${V}`);
  assert.ok(seen[0].includes("--fetch-retries=0"));
  assert.ok(!seen[1].includes("--fetch-retries=0"));
  assert.ok(!seen[2].includes("--fetch-retries=0"));
});

test("CR-F3: only a real 404 reads as absent; a successful but malformed reply is unknown", async () => {
  const [cliPkg] = PACKAGES;
  const want = inputsFor(cliArchive(), acpArchive()).packages.cli;
  const reply = (status, body) => async () => ({ status, ok: status >= 200 && status < 300, json: async () => body });
  for (const body of [null, false, 0, [], {}, { dist: {} }, { dist: { integrity: 5 } }]) {
    const observation = await observeSafely(registryClient({ fetchImpl: reply(200, body) }), cliPkg, want, V);
    assert.equal(observation.state, "unknown", JSON.stringify(body));
    assert.equal(planUpload({ key: "cli", observation, ledger: emptyLedger(V), retryAfterUnknown: "none" }).action, "observe");
  }
  const unreadable = async () => ({ status: 200, ok: true, json: async () => { throw new SyntaxError("bad json"); } });
  assert.equal((await observeSafely(registryClient({ fetchImpl: unreadable }), cliPkg, want, V)).state, "unknown");
  const absent = await observeSafely(registryClient({ fetchImpl: reply(404, null) }), cliPkg, want, V);
  assert.equal(absent.state, "absent");
  assert.equal(planUpload({ key: "cli", observation: absent, ledger: emptyLedger(V), retryAfterUnknown: "none" }).attempt, "first");
  // Install metadata without versions is unknown too, not "partial".
  let call = 0;
  const docThenBadMeta = async () => (++call === 1
    ? { status: 200, ok: true, json: async () => ({ dist: { integrity: want.integrity, tarball: "https://r/x.tgz" } }) }
    : { status: 200, ok: true, json: async () => ({}) });
  assert.equal((await observeSafely(registryClient({ fetchImpl: docThenBadMeta }), cliPkg, want, V)).state, "unknown");
  // Every request carries a deadline.
  const signals = [];
  await registryClient({ fetchImpl: async (url, options) => { signals.push(options.signal); return { status: 404, ok: false }; } }).versionDoc("@openrig/cli", V);
  assert.ok(signals[0] instanceof AbortSignal);
});

test("CR-F4: a later refusal does not launder an earlier possibly-landed upload", () => {
  const ledger = emptyLedger(V);
  ledger.packages.cli.push({ run: "A", kind: "upload-intent", outcome: "intent" }, { run: "A", kind: "upload", outcome: "unknown" });
  ledger.packages.cli.push({ run: "B", kind: "upload-intent", outcome: "intent" }, { run: "B", kind: "upload", outcome: "refused" });
  assert.equal(uploadStatus(ledger, "cli"), "unknown");
  const absent = { state: "absent" };
  assert.equal(planUpload({ key: "cli", observation: absent, ledger, retryAfterUnknown: "none" }).action, "observe");
  assert.equal(planUpload({ key: "cli", observation: absent, ledger, retryAfterUnknown: "cli" }).attempt, "retry-after-unknown");
  // A missing-event reservation is uncertain too, and a later refusal does not clear it.
  const reserved = emptyLedger(V);
  reserveRun({ ledger: reserved, plan: { packages: { cli: { upload: { action: "upload" } } } }, inputs: { run: "A" } });
  reserved.packages.cli.push({ run: "B", kind: "upload", outcome: "refused" });
  assert.equal(uploadStatus(reserved, "cli"), "unknown");
  // Refusals alone remain eligible for the ordinary retry.
  const refusedOnly = emptyLedger(V);
  refusedOnly.packages.cli.push({ run: "A", kind: "upload", outcome: "refused" }, { run: "B", kind: "upload", outcome: "refused" });
  assert.equal(planUpload({ key: "cli", observation: absent, ledger: refusedOnly, retryAfterUnknown: "none" }).attempt, "after-refusal");
  // Served exact bytes resolve everything: nothing to upload.
  assert.equal(planUpload({ key: "cli", observation: { state: "served" }, ledger, retryAfterUnknown: "none" }).action, "none");
});

test("CR-F5: a ledger file missing required history stops the release, naming the file", async () => {
  const good = emptyLedger(V);
  validateLedger(good, V);
  const broken = [
    [{ version: V, runs: [] }, /has no packages/],
    [{ version: V, packages: { cli: [] }, runs: [] }, /has no acp history/],
    [{ version: V, packages: { cli: [], acp: [] } }, /has no runs/],
    [{ version: V, packages: { cli: [{ kind: "upload" }], acp: [] }, runs: [] }, /malformed cli event/],
    [{ version: V, packages: { cli: [{ kind: "upload", outcome: "unknown" }], acp: [] }, runs: [] }, /upload event with no run/],
    [{ version: V, packages: { cli: [], acp: [] }, runs: [{}] }, /malformed run entry/],
  ];
  for (const [ledger, pattern] of broken) assert.throws(() => validateLedger(ledger, V, "ledger x.json"), pattern);
  const cli = cliArchive(); const acp = acpArchive();
  const api = (assets, files) => ({
    async json(path) {
      if (path === "/releases/777") return { draft: true, assets: [
        { id: 11, name: `openrig-cli-${V}.tgz`, state: "uploaded" }, { id: 12, name: `openrig-acp-${V}.tgz`, state: "uploaded" }, ...assets] };
      if (path === `/git/ref/tags/v${V}`) return { object: { type: "tag", sha: "t".repeat(40) } };
      if (path.startsWith("/git/tags/")) return { object: { type: "commit", sha: COMMIT } };
      if (path === `/git/commits/${COMMIT}`) return { tree: { sha: TREE } };
      throw new Error(path);
    },
    async asset(id) { return files[id] ?? (String(id) === "11" ? cli : acp); },
  });
  const out = () => mkdtempSync(join(tmpdir(), "npm-exact-cr5-"));
  await assert.rejects(fetchVerify({ inputs: inputsFor(cli, acp), outDir: out(),
    api: api([{ id: 30, name: `npm-publish-ledger-${V}-1-1.json`, state: "uploaded" }], { 30: Buffer.from(JSON.stringify({ version: V, runs: [] })) }) }),
  /npm-publish-ledger-0\.7\.28-1-1\.json has no packages/);
  // N5: an empty starter asset from a failed upload is skipped, not a permanent stop.
  const skipped = await fetchVerify({ inputs: inputsFor(cli, acp), outDir: out(),
    api: api([{ id: 31, name: `npm-publish-ledger-${V}-2-1.json`, state: "starter" }], { 31: Buffer.alloc(0) }) });
  assert.deepEqual(skipped.ledger, emptyLedger(V));
  // R3-C-F1: only "starter" is skipped. A file in any other state is read: its uncertain history survives.
  const uncertain = emptyLedger(V);
  reserveBoth(uncertain, "50-1");
  for (const state of ["open", "uploading-something-new", null, 42]) {
    const read = await fetchVerify({ inputs: inputsFor(cli, acp, { run: "51-1" }), outDir: out(),
      api: api([{ id: 32, name: `npm-publish-ledger-${V}-50-1-reserve.json`, state }], { 32: Buffer.from(JSON.stringify(uncertain)) }) });
    assert.equal(uploadStatus(read.ledger, "cli", "51-1"), "unknown", `state ${state}`);
    assert.equal(planUpload({ key: "cli", observation: { state: "absent" }, ledger: read.ledger, retryAfterUnknown: "none" }).action, "observe");
  }
  // ...and a malformed body in an odd state is validated, stopping with the file named.
  await assert.rejects(fetchVerify({ inputs: inputsFor(cli, acp), outDir: out(),
    api: api([{ id: 33, name: `npm-publish-ledger-${V}-3-1.json`, state: "weird" }], { 33: Buffer.from("{}") }) }),
  /npm-publish-ledger-0\.7\.28-3-1\.json is for undefined/);
  // An uploaded valid file is preserved, and no ledger assets at all is still a usable first release.
  const preserved = await fetchVerify({ inputs: inputsFor(cli, acp, { run: "51-1" }), outDir: out(),
    api: api([{ id: 34, name: `npm-publish-ledger-${V}-50-1-reserve.json`, state: "uploaded" }], { 34: Buffer.from(JSON.stringify(uncertain)) }) });
  assert.equal(uploadStatus(preserved.ledger, "acp", "51-1"), "unknown");
  assert.deepEqual((await fetchVerify({ inputs: inputsFor(cli, acp), outDir: out(), api: api([], {}) })).ledger, emptyLedger(V));
});

test("CR-F3: correctly served metadata reads as served through the real registry client", async () => {
  const [cliPkg] = PACKAGES;
  const archive = cliArchive();
  const want = inputsFor(archive, acpArchive()).packages.cli;
  const tarballUrl = "https://r.example/@openrig/cli/-/cli-0.7.28.tgz";
  const routes = {
    [`https://r.example/@openrig%2fcli/${V}`]: { json: { name: "@openrig/cli", version: V, dist: { integrity: want.integrity, tarball: tarballUrl } } },
    "https://r.example/@openrig%2fcli": { json: { name: "@openrig/cli", versions: { [V]: { dist: { integrity: want.integrity, tarball: tarballUrl } } } } },
    "https://r.example/-/package/@openrig%2fcli/dist-tags": { json: { latest: V, rc: "0.6.4-rc.1" } },
    [tarballUrl]: { bytes: archive },
  };
  const fetchImpl = async (url) => {
    const route = routes[url];
    if (!route) return { status: 404, ok: false };
    return { status: 200, ok: true, json: async () => route.json, arrayBuffer: async () => route.bytes };
  };
  const client = registryClient({ registry: "https://r.example", fetchImpl });
  const observation = await observeSafely(client, cliPkg, want, V);
  assert.equal(observation.state, "served", observation.detail);
  assert.deepEqual(await client.distTags("@openrig/cli"), { latest: V, rc: "0.6.4-rc.1" });
  assert.equal(planUpload({ key: "cli", observation, ledger: emptyLedger(V), retryAfterUnknown: "none" }).action, "none");
});

test("CR-F2: a real npm publish against a failing registry submits exactly one PUT (npm's default would retry)", async (t) => {
  const npmCheck = spawnSync("npm", ["--version"], { encoding: "utf8" });
  if (npmCheck.status !== 0) { t.skip("npm is not on PATH"); return; }
  const work = mkdtempSync(join(tmpdir(), "npm-exact-put-"));
  const putLog = join(work, "puts.log");
  // The fake registry runs in its own process: npmRunner blocks this one while npm runs.
  const server = spawn(process.execPath, ["-e", `
    const http = require("node:http"); const fs = require("node:fs");
    const server = http.createServer((req, res) => {
      if (req.method === "PUT") fs.appendFileSync(${JSON.stringify(putLog)}, req.url + "\\n");
      req.resume();
      req.on("end", () => { res.writeHead(503, { "content-type": "application/json" }); res.end('{"error":"unavailable"}'); });
    });
    server.listen(0, "127.0.0.1", () => process.stdout.write(String(server.address().port) + "\\n"));
  `], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => server.kill());
  const port = await new Promise((resolve, reject) => {
    server.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
    server.once("exit", (code) => reject(new Error(`fake registry exited ${code}`)));
  });
  const registry = `http://127.0.0.1:${port}/`;
  const file = join(work, `openrig-cli-${V}.tgz`);
  writeFileSync(file, cliArchive());
  const userconfig = join(work, "npmrc");
  writeFileSync(userconfig, `//127.0.0.1:${port}/:_authToken=test-only-token\n`);
  const env = { ...process.env, npm_config_userconfig: userconfig, npm_config_cache: join(work, "cache"),
    npm_config_update_notifier: "false", npm_config_fetch_retry_mintimeout: "10", npm_config_fetch_retry_maxtimeout: "50" };
  for (const key of Object.keys(env)) if (/^(ACTIONS_ID_TOKEN|NODE_AUTH_TOKEN|NPM_TOKEN)/.test(key)) delete env[key];
  const ours = npmRunner({ env, registry }).publish(file, stageTag(V));
  assert.notEqual(ours.status, 0);
  const oursPuts = readFileSync(putLog, "utf8").trim().split("\n").length;
  assert.equal(oursPuts, 1, `npmRunner.publish submitted ${oursPuts} PUTs`);
  // The same publish without --fetch-retries=0 re-submits: the control can tell the difference.
  writeFileSync(putLog, "");
  spawnSync("npm", ["publish", file, "--access", "public", "--tag", stageTag(V), "--ignore-scripts", "--provenance=false",
    "--registry", registry], { encoding: "utf8", env: { ...env, NPM_CONFIG_PROVENANCE: "false" }, timeout: 120000 });
  const defaultPuts = readFileSync(putLog, "utf8").trim().split("\n").filter(Boolean).length;
  assert.ok(defaultPuts > 1, `npm's default submitted ${defaultPuts} PUT(s)`);
});

// ---------- review r5 (CodeRabbit, second read) ----------

test("CR2-F1: an accepted upload is never downgraded by a later observe-only reservation whose events were lost", async () => {
  // Run A uploads CLI; npm accepts it, but it is not yet served by the end of the run.
  const w = world();
  w.behaviour.publish["@openrig/cli"] = ["accept-never-serve"];
  const a = await run(w, inputsFor(w.cli, w.acp, { run: "A-1" }));
  assert.equal(a.outcome, "unresolved");
  const afterA = recordRun({ base: emptyLedger(V), reserved: null, published: a.ledger, plan: null, inputs: { run: "A-1" } });
  assert.equal(uploadStatus(afterA, "cli"), "accepted");
  // Run B plans CLI as observe, reserves it, then loses its publish events entirely.
  const planB = await planRelease({ inputs: inputsFor(w.cli, w.acp, { run: "B-1" }), registry: w.client, ledger: afterA });
  assert.equal(planB.packages.cli.upload.action, "observe");
  const reservedB = structuredClone(afterA);
  reserveRun({ ledger: reservedB, plan: planB, inputs: { run: "B-1" } });
  const afterB = recordRun({ base: afterA, reserved: reservedB, published: null, plan: planB, inputs: { run: "B-1" } });
  assert.equal(afterB.runs.find((r) => r.run === "B-1").events, "missing");
  assert.equal(uploadStatus(afterB, "cli", "C-1"), "accepted", "the lost observe-only run does not make the accepted upload uncertain");
  // Run C selects the explicit retry while the registry still reads absent: no republish.
  const absent = { state: "absent" };
  assert.equal(planUpload({ key: "cli", observation: absent, ledger: afterB, retryAfterUnknown: "cli", currentRun: "C-1" }).action, "observe");
  const c = await run(w, inputsFor(w.cli, w.acp, { run: "C-1", retryAfterUnknown: "cli" }), afterB);
  assert.equal(c.outcome, "unresolved");
  assert.equal(kinds(w.calls, "publish").length, 1, "only run A's upload was ever submitted");
});

test("CR2-F1: accepted outranks later unknown or refused; unknown-only history keeps the selected retry; served needs nothing", () => {
  const absent = { state: "absent" };
  const history = (...outcomes) => {
    const ledger = emptyLedger(V);
    outcomes.forEach((outcome, i) => ledger.packages.cli.push({ run: `r${i}`, kind: "upload", outcome }));
    return ledger;
  };
  for (const ledger of [history("accepted", "unknown"), history("accepted", "refused"), history("unknown", "conflict")]) {
    assert.notEqual(uploadStatus(ledger, "cli"), "unknown");
    assert.equal(planUpload({ key: "cli", observation: absent, ledger, retryAfterUnknown: "cli" }).action, "observe");
  }
  assert.equal(planUpload({ key: "cli", observation: absent, ledger: history("unknown"), retryAfterUnknown: "cli" }).attempt, "retry-after-unknown");
  const possiblyUploading = emptyLedger(V);
  reserveRun({ ledger: possiblyUploading, plan: { packages: { cli: { upload: { action: "upload" } } } }, inputs: { run: "r0" } });
  assert.equal(planUpload({ key: "cli", observation: absent, ledger: possiblyUploading, retryAfterUnknown: "cli", currentRun: "r1" }).attempt, "retry-after-unknown");
  assert.equal(planUpload({ key: "cli", observation: { state: "served" }, ledger: history("accepted"), retryAfterUnknown: "cli" }).action, "none");
});

test("CR2-N1: a present but malformed integrity is unknown; only a well-formed different integrity is divergent", async () => {
  const [cliPkg] = PACKAGES;
  const want = inputsFor(cliArchive(), acpArchive()).packages.cli;
  const other = "sha512-" + "A".repeat(86) + "==";
  const fake = ({ doc, entry }) => ({
    versionDoc: async () => doc,
    installMeta: async () => ({ versions: entry === undefined ? {} : { [V]: entry } }),
    tarball: async () => null,
    distTags: async () => ({}),
  });
  assert.equal((await observePackage(fake({ doc: { dist: {} } }), cliPkg, want, V)).state, "unknown");
  assert.equal((await observePackage(fake({ doc: { dist: { integrity: want.integrity, tarball: "t" } }, entry: {} }), cliPkg, want, V)).state, "unknown");
  assert.equal((await observePackage(fake({ doc: { dist: { integrity: want.integrity, tarball: "t" } }, entry: null }), cliPkg, want, V)).state, "unknown");
  assert.equal((await observePackage(fake({ doc: { dist: { integrity: want.integrity, tarball: "t" } } }), cliPkg, want, V)).state, "partial");
  assert.equal((await observePackage(fake({ doc: { dist: { integrity: other, tarball: "t" } } }), cliPkg, want, V)).state, "divergent");
  assert.equal((await observePackage(fake({ doc: { dist: { integrity: want.integrity, tarball: "t" } }, entry: { dist: { integrity: other } } }), cliPkg, want, V)).state, "divergent");
});

test("CR2-N2 and first use: the plan job's cap covers its worst path, and the setup names both packages and both permissions", () => {
  const text = readFileSync(join(import.meta.dirname, "..", ".github", "workflows", "publish-npm.yml"), "utf8");
  const doc = YAML.parse(text);
  const planWorst = 8 * (REQUEST_TIMEOUT_MS / 60000) + NPM_CALL_MINUTES;
  assert.ok(doc.jobs.plan["timeout-minutes"] > planWorst, `plan timeout ${doc.jobs.plan["timeout-minutes"]} exceeds ${planWorst}`);
  for (const needle of ["@openrig/cli", "@openrig/acp", "publish-npm.yml", "npm-publish", "`npm publish`", "`npm dist-tag`", "two days"]) {
    assert.ok(text.includes(needle), `first-use instructions mention ${needle}`);
  }
});

test("N6: a transient failed read during planning is waited out later, not a crash", async () => {
  const w = world();
  w.fail["@openrig/cli"] = 1;
  const plan = await planRelease({ inputs: inputsFor(w.cli, w.acp), registry: w.client, ledger: emptyLedger(V) });
  assert.equal(plan.packages.cli.observation.state, "unknown");
  assert.equal(plan.packages.cli.upload.action, "observe");
  assert.equal(plan.needsRun, true);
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
