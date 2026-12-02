#!/usr/bin/env node
// Publish an already-approved pair of npm archives, @openrig/cli and @openrig/acp, exactly as approved.
//
// The archives are built and tested elsewhere; a release decision names their exact bytes (size, SHA-256,
// npm sha512 integrity), the source commit and tree, and the annotated tag. This script never builds, packs
// or edits an archive. It runs in four steps of .github/workflows/publish-npm.yml:
//
//   fetch-verify  read the two archives from the private staging draft release by asset id, check every
//                 identity the decision names, check the tag, and read this version's attempt ledger
//   plan          read the public registry and the ledger; say what is left to do for each package
//   run           the only step with npm publishing identity (OIDC): upload each package under a staging
//                 dist-tag, prove it is served, then move `latest` (CLI first) and remove the staging tag
//   record        append this run's outcome to the ledger on the staging draft
//
// Rules the state machine keeps:
// - ACP is uploaded only after the registry serves the approved CLI (version document, install metadata
//   and a full tarball GET whose bytes hash to the approved value).
// - An accepted or unknown upload followed by a 404 is "pending", never "absent". The run observes for a
//   bounded time and stops with the unresolved state recorded; it never republishes on its own. A deliberate
//   retry after an unknown response needs `retry_after_unknown=<cli|acp>` and is recorded as a retry.
// - Served bytes that differ from the approved bytes stop the release; nothing is overwritten.
// - `latest` moves only from the expected previous version (or is already the target). A newer `latest`
//   means an old replay and is refused. No other dist-tag is touched; the staging tag is removed only while
//   it still points at this version.
// - Provenance is off on every publish: npm would otherwise sign a statement naming this runner as the
//   builder of archives it did not build.

import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const REGISTRY = "https://registry.npmjs.org";
export const PACKAGES = [
  { key: "cli", name: "@openrig/cli", file: (version) => `openrig-cli-${version}.tgz` },
  { key: "acp", name: "@openrig/acp", file: (version) => `openrig-acp-${version}.tgz` },
];
const VERSION = /^\d+\.\d+\.\d+$/;
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const DIGITS = /^[1-9]\d*$/;

export class ReleaseStop extends Error {
  constructor(reason, detail) {
    super(`${reason}: ${detail}`);
    this.reason = reason;
    this.detail = detail;
  }
}

export const stageTag = (version) => `stage-${version}`;
export const ledgerPrefix = (version) => `npm-publish-ledger-${version}-`;

// ---------- inputs ----------

export function readInputs(env) {
  const get = (key) => String(env[`INPUT_${key.toUpperCase()}`] ?? "").trim();
  const pkg = (key) => ({
    sha256: get(`${key}_sha256`),
    integrity: get(`${key}_integrity`),
    size: Number(get(`${key}_size`)),
    assetId: get(`${key}_asset_id`),
  });
  const inputs = {
    repository: String(env.GITHUB_REPOSITORY ?? "").trim(),
    version: get("version"),
    commit: get("commit"),
    tree: get("tree"),
    expectedPreviousLatest: get("expected_previous_latest"),
    stagingReleaseId: get("staging_release_id"),
    retryAfterUnknown: get("retry_after_unknown") || "none",
    observeMinutes: Number(get("observe_minutes") || "45"),
    run: `${env.GITHUB_RUN_ID ?? "local"}-${env.GITHUB_RUN_ATTEMPT ?? "1"}`,
    packages: { cli: pkg("cli"), acp: pkg("acp") },
  };
  validateInputs(inputs);
  return inputs;
}

export function validateInputs(inputs) {
  const problems = [];
  const need = (ok, what) => { if (!ok) problems.push(what); };
  need(/^[\w.-]+\/[\w.-]+$/.test(inputs.repository), "repository is owner/name");
  need(VERSION.test(inputs.version), "version is X.Y.Z");
  need(HEX40.test(inputs.commit), "commit is a 40-hex SHA");
  need(HEX40.test(inputs.tree), "tree is a 40-hex SHA");
  need(VERSION.test(inputs.expectedPreviousLatest), "expected_previous_latest is X.Y.Z");
  need(VERSION.test(inputs.version) && VERSION.test(inputs.expectedPreviousLatest)
    && compareVersions(inputs.expectedPreviousLatest, inputs.version) < 0, "expected_previous_latest is older than version");
  need(DIGITS.test(inputs.stagingReleaseId), "staging_release_id is a number");
  need(["none", "cli", "acp"].includes(inputs.retryAfterUnknown), "retry_after_unknown is none, cli or acp");
  need(Number.isInteger(inputs.observeMinutes) && inputs.observeMinutes >= 1 && inputs.observeMinutes <= 180,
    "observe_minutes is 1-180");
  for (const { key } of PACKAGES) {
    const p = inputs.packages[key];
    need(HEX64.test(p.sha256), `${key}_sha256 is 64 hex`);
    need(INTEGRITY.test(p.integrity), `${key}_integrity is a sha512 integrity`);
    need(Number.isInteger(p.size) && p.size > 0, `${key}_size is a positive integer`);
    need(DIGITS.test(p.assetId), `${key}_asset_id is a number`);
  }
  if (problems.length) throw new ReleaseStop("bad-input", problems.join("; "));
}

export function compareVersions(a, b) {
  const pa = String(a).split("-")[0].split(".").map(Number);
  const pb = String(b).split("-")[0].split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  const ra = String(a).includes("-");
  const rb = String(b).includes("-");
  return ra === rb ? 0 : ra ? -1 : 1;
}

// ---------- archives ----------

export function digests(buffer) {
  return {
    size: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    integrity: `sha512-${createHash("sha512").update(buffer).digest("base64")}`,
  };
}

export function readTarEntries(tgz, wanted) {
  const tar = gunzipSync(tgz);
  const found = {};
  let offset = 0;
  let longName = null;
  let paxPath = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start, length) => header.subarray(start, start + length).toString("utf8").replace(/\0[\s\S]*$/, "");
    let name = field(0, 100);
    const prefix = field(345, 155);
    if (prefix) name = `${prefix}/${name}`;
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const type = header[156];
    const data = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 76 /* L */) { longName = data.toString("utf8").replace(/\0[\s\S]*$/, ""); continue; }
    if (type === 120 /* x */) { paxPath = data.toString("utf8").match(/\d+ path=([^\n]*)\n/)?.[1] ?? null; continue; }
    if (longName) { name = longName; longName = null; }
    if (paxPath) { name = paxPath; paxPath = null; }
    if ((type === 48 /* 0 */ || type === 0) && wanted.includes(name)) found[name] = Buffer.from(data);
  }
  return found;
}

const normalRepo = (url) => String(url ?? "").replace(/^git\+/, "").replace(/\.git$/, "").replace(/\/$/, "");

export function verifyArchive(pkg, buffer, inputs) {
  const want = inputs.packages[pkg.key];
  const problems = [];
  const got = digests(buffer);
  if (got.size !== want.size) problems.push(`size ${got.size}, approved ${want.size}`);
  if (got.sha256 !== want.sha256) problems.push(`sha256 ${got.sha256}, approved ${want.sha256}`);
  if (got.integrity !== want.integrity) problems.push("sha512 integrity differs from the approved value");
  if (problems.length) return { ok: false, problems, digests: got };
  const entries = readTarEntries(buffer, [
    "package/package.json", "package/dist/build-info.js", "package/daemon/dist/build-info.js",
  ]);
  let manifest = null;
  try { manifest = JSON.parse(entries["package/package.json"]?.toString("utf8") ?? ""); } catch { /* reported below */ }
  if (!manifest) problems.push("package/package.json is missing or unreadable");
  else {
    if (manifest.name !== pkg.name) problems.push(`name ${manifest.name}, expected ${pkg.name}`);
    if (manifest.version !== inputs.version) problems.push(`version ${manifest.version}, expected ${inputs.version}`);
    const repo = normalRepo(typeof manifest.repository === "string" ? manifest.repository : manifest.repository?.url);
    if (repo !== `https://github.com/${inputs.repository}`) problems.push(`repository ${repo || "(none)"} is not ${inputs.repository}`);
    if (pkg.key === "acp" && manifest.dependencies?.["@openrig/cli"] !== inputs.version) {
      problems.push(`@openrig/cli dependency ${manifest.dependencies?.["@openrig/cli"]}, expected exactly ${inputs.version}`);
    }
  }
  if (pkg.key === "cli") {
    for (const stamp of ["package/dist/build-info.js", "package/daemon/dist/build-info.js"]) {
      const text = entries[stamp]?.toString("utf8") ?? "";
      if (!text.includes(`commit: "${inputs.commit}"`)) problems.push(`${stamp} does not name commit ${inputs.commit}`);
      if (!/dirty:\s*false/.test(text)) problems.push(`${stamp} does not say dirty: false`);
    }
  }
  return { ok: problems.length === 0, problems, digests: got };
}

// ---------- GitHub ----------

export function githubApi({ token, repository, fetchImpl = fetch }) {
  const base = `https://api.github.com/repos/${repository}`;
  const headers = { authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" };
  async function call(path, { method = "GET", accept = "application/vnd.github+json", body, contentType } = {}) {
    const url = path.startsWith("https://") ? path : `${base}${path}`;
    return fetchImpl(url, {
      method, body, redirect: "manual",
      headers: { ...headers, accept, ...(contentType ? { "content-type": contentType } : {}) },
    });
  }
  async function json(path, options) {
    const response = await call(path, options);
    if (!response.ok) throw new ReleaseStop("github", `${options?.method ?? "GET"} ${path} returned ${response.status}`);
    return response.json();
  }
  async function asset(id) {
    const first = await call(`/releases/assets/${id}`, { accept: "application/octet-stream" });
    // The asset redirects to a signed storage URL; follow it without our token.
    const response = [301, 302, 303, 307, 308].includes(first.status)
      ? await fetchImpl(first.headers.get("location"), { redirect: "follow" })
      : first;
    if (!response.ok) throw new ReleaseStop("github", `asset ${id} download returned ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }
  async function uploadAsset(releaseId, name, buffer) {
    const response = await call(
      `https://uploads.github.com/repos/${repository}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`,
      { method: "POST", body: buffer, contentType: "application/json" },
    );
    if (!response.ok) throw new ReleaseStop("github", `ledger upload returned ${response.status}`);
    return response.json();
  }
  return { call, json, asset, uploadAsset };
}

export async function verifyTag(api, { version, commit, tree }) {
  const tag = `v${version}`;
  const ref = await api.json(`/git/ref/tags/${tag}`);
  if (ref.object?.type !== "tag") throw new ReleaseStop("tag", `${tag} is not an annotated tag`);
  const tagObject = await api.json(`/git/tags/${ref.object.sha}`);
  if (tagObject.object?.type !== "commit" || tagObject.object?.sha !== commit) {
    throw new ReleaseStop("tag", `${tag} peels to ${tagObject.object?.sha}, approved ${commit}`);
  }
  const commitObject = await api.json(`/git/commits/${commit}`);
  if (commitObject.tree?.sha !== tree) throw new ReleaseStop("tag", `commit ${commit} has tree ${commitObject.tree?.sha}, approved ${tree}`);
  return { tag, tagObject: ref.object.sha };
}

export async function fetchVerify({ inputs, api, outDir, log = () => {} }) {
  const release = await api.json(`/releases/${inputs.stagingReleaseId}`);
  if (release.draft !== true) throw new ReleaseStop("staging", `release ${inputs.stagingReleaseId} is not a draft`);
  mkdirSync(outDir, { recursive: true });
  const verified = {};
  for (const pkg of PACKAGES) {
    const want = inputs.packages[pkg.key];
    const asset = (release.assets ?? []).find((entry) => String(entry.id) === want.assetId);
    if (!asset) throw new ReleaseStop("staging", `asset ${want.assetId} is not on staging draft ${inputs.stagingReleaseId}`);
    if (asset.name !== pkg.file(inputs.version)) throw new ReleaseStop("staging", `asset ${want.assetId} is ${asset.name}, expected ${pkg.file(inputs.version)}`);
    const buffer = await api.asset(want.assetId);
    const check = verifyArchive(pkg, buffer, inputs);
    if (!check.ok) throw new ReleaseStop("archive", `${pkg.name}: ${check.problems.join("; ")}`);
    writeFileSync(join(outDir, pkg.file(inputs.version)), buffer);
    verified[pkg.key] = check.digests;
    log(`${pkg.name} ${inputs.version}: ${check.digests.size} bytes, sha256 ${check.digests.sha256}, identity checks passed`);
  }
  const tag = await verifyTag(api, inputs);
  log(`${tag.tag}: annotated ${tag.tagObject}, peels to ${inputs.commit}, tree ${inputs.tree}`);
  const ledgerAssets = (release.assets ?? [])
    .filter((entry) => entry.name.startsWith(ledgerPrefix(inputs.version)))
    .sort((a, b) => a.id - b.id);
  const latest = ledgerAssets.at(-1);
  const ledger = latest ? JSON.parse((await api.asset(latest.id)).toString("utf8")) : emptyLedger(inputs.version);
  if (ledger.version !== inputs.version) throw new ReleaseStop("ledger", `ledger ${latest?.name} is for ${ledger.version}`);
  writeFileSync(join(outDir, "ledger.json"), `${JSON.stringify(ledger, null, 2)}\n`);
  writeFileSync(join(outDir, "verified.json"), `${JSON.stringify({ inputs, verified, tag }, null, 2)}\n`);
  return { verified, tag, ledger };
}

// ---------- registry ----------

export function registryClient({ fetchImpl = fetch, registry = REGISTRY } = {}) {
  const path = (name) => name.replace("/", "%2f");
  const get = (url, accept = "application/json") =>
    fetchImpl(url, { headers: { accept, "cache-control": "no-cache" } });
  async function json(url, accept) {
    const response = await get(url, accept);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`registry ${url} returned ${response.status}`);
    return response.json();
  }
  return {
    versionDoc: (name, version) => json(`${registry}/${path(name)}/${version}`),
    installMeta: (name) => json(`${registry}/${path(name)}`, "application/vnd.npm.install-v1+json"),
    distTags: async (name) => (await json(`${registry}/-/package/${path(name)}/dist-tags`)) ?? {},
    async tarball(url) {
      const response = await get(url, "application/octet-stream");
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`registry ${url} returned ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    },
  };
}

// served: the version document, the install metadata and the full tarball all carry the approved bytes.
export async function observePackage(registry, pkg, want, version) {
  const doc = await registry.versionDoc(pkg.name, version);
  if (!doc) return { state: "not-served", detail: "version document 404" };
  if (doc.dist?.integrity !== want.integrity) return { state: "divergent", detail: `version document integrity ${doc.dist?.integrity}` };
  const meta = await registry.installMeta(pkg.name);
  const entry = meta?.versions?.[version];
  if (!entry) return { state: "not-served", detail: "install metadata does not list the version yet" };
  if (entry.dist?.integrity !== want.integrity) return { state: "divergent", detail: `install metadata integrity ${entry.dist?.integrity}` };
  const buffer = await registry.tarball(doc.dist.tarball);
  if (!buffer) return { state: "not-served", detail: "tarball 404" };
  const got = digests(buffer);
  if (got.sha256 !== want.sha256 || got.size !== want.size) {
    return { state: "divergent", detail: `served tarball sha256 ${got.sha256}, ${got.size} bytes` };
  }
  return { state: "served", detail: `served tarball sha256 ${got.sha256}` };
}

async function observeSafely(registry, pkg, want, version) {
  try { return await observePackage(registry, pkg, want, version); }
  catch (error) { return { state: "not-served", detail: `registry read failed: ${error.message}` }; }
}

// ---------- ledger and plan ----------

export const emptyLedger = (version) => ({ version, packages: { cli: [], acp: [] }, runs: [] });

const UPLOAD_OUTCOMES = new Set(["accepted", "unknown", "conflict", "refused"]);
export const lastUpload = (ledger, key) => [...(ledger.packages[key] ?? [])].reverse()
  .find((event) => event.kind === "upload" && UPLOAD_OUTCOMES.has(event.outcome));

export function planUpload({ key, observation, ledger, retryAfterUnknown }) {
  if (observation.state === "divergent") return { action: "stop", reason: "divergent", detail: observation.detail };
  if (observation.state === "served") return { action: "none" };
  const last = lastUpload(ledger, key);
  if (!last) return { action: "upload", attempt: "first" };
  if (last.outcome === "refused") return { action: "upload", attempt: "after-refusal" };
  if (last.outcome === "unknown" && retryAfterUnknown === key) return { action: "upload", attempt: "retry-after-unknown" };
  return { action: "observe", pendingFrom: last.outcome };
}

export async function planRelease({ inputs, registry, ledger }) {
  const packages = {};
  for (const pkg of PACKAGES) {
    const observation = await observePackage(registry, pkg, inputs.packages[pkg.key], inputs.version);
    const tags = await registry.distTags(pkg.name);
    const upload = planUpload({ key: pkg.key, observation, ledger, retryAfterUnknown: inputs.retryAfterUnknown });
    const latest = tags.latest;
    let promote = "none";
    if (latest !== inputs.version) {
      if (latest === inputs.expectedPreviousLatest) promote = "needed";
      else if (latest && compareVersions(latest, inputs.version) > 0) promote = "refuse-old-replay";
      else promote = "refuse-unexpected-latest";
    }
    const cleanup = tags[stageTag(inputs.version)] === inputs.version ? "needed" : "none";
    packages[pkg.key] = { observation, upload, latest: latest ?? null, promote, cleanup };
  }
  const stops = Object.entries(packages)
    .filter(([, p]) => p.upload.action === "stop" || p.promote.startsWith("refuse"))
    .map(([key, p]) => `${key}: ${p.upload.action === "stop" ? `divergent (${p.upload.detail})` : p.promote}`);
  const remaining = Object.values(packages)
    .some((p) => p.upload.action !== "none" || p.promote === "needed" || p.cleanup === "needed");
  return { packages, stops, needsRun: stops.length === 0 && remaining, complete: stops.length === 0 && !remaining };
}

// ---------- npm ----------

export function classifyPublish(result) {
  if (result.status === 0) return "accepted";
  const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (/EPUBLISHCONFLICT|cannot publish over|previously published/i.test(text)) return "conflict";
  if (/E401|E403|ENEEDAUTH|EOTP|E400|E404|E422|OIDC|not authorized|forbidden|unauthorized/i.test(text)) return "refused";
  return "unknown";
}

export function npmRunner({ spawn = spawnSync, npmBin = "npm", env = process.env } = {}) {
  const run = (args) => {
    const result = spawn(npmBin, args, {
      encoding: "utf8",
      env: { ...env, NPM_CONFIG_PROVENANCE: "false" },
      timeout: 20 * 60 * 1000,
    });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: result.error?.code ?? null };
  };
  return {
    publish: (file, tag) => run(["publish", file, "--access", "public", "--tag", tag, "--ignore-scripts",
      "--provenance=false", "--registry", REGISTRY]),
    distTagAdd: (name, version, tag) => run(["dist-tag", "add", `${name}@${version}`, tag, "--registry", REGISTRY]),
    distTagRm: (name, tag) => run(["dist-tag", "rm", name, tag, "--registry", REGISTRY]),
    install: (prefix, spec) => run(["install", "--prefix", prefix, "--no-save", "--ignore-scripts", "--no-audit",
      "--no-fund", "--cache", join(prefix, ".npm-cache"), "--registry", REGISTRY, spec]),
  };
}

export function installCheck(npm, spec, expectVersion, { mkdtemp = () => mkdtempSync(join(tmpdir(), "npm-exact-install-")) } = {}) {
  const prefix = mkdtemp();
  const result = npm.install(prefix, spec);
  const version = (name) => {
    try { return JSON.parse(readFileSync(join(prefix, "node_modules", ...name.split("/"), "package.json"), "utf8")).version; }
    catch { return null; }
  };
  const acp = version("@openrig/acp");
  const cli = version("@openrig/cli");
  const ok = result.status === 0 && acp === expectVersion && cli === expectVersion;
  return { ok, detail: `${spec}: exit ${result.status}, acp ${acp}, cli ${cli}` };
}

// ---------- run ----------

export async function runRelease({ inputs, registry, npm, ledger, archivesDir, sleep, now = () => new Date(),
  pollSeconds = 30, log = () => {}, install = installCheck }) {
  const events = [];
  const record = (event) => {
    const entry = { at: now().toISOString(), run: inputs.run, ...event };
    events.push(entry);
    if (event.pkg) (ledger.packages[event.pkg] ??= []).push(entry);
    log(`${event.pkg ?? "release"} ${event.kind} ${event.outcome}${event.detail ? `: ${event.detail}` : ""}`);
  };
  const finish = (outcome, detail = "") => {
    const summary = { run: inputs.run, at: now().toISOString(), outcome, detail };
    ledger.runs.push(summary);
    return { outcome, detail, events, ledger };
  };
  const tagsBefore = {};
  for (const pkg of PACKAGES) tagsBefore[pkg.key] = await registry.distTags(pkg.name);
  // Refuse before any upload when latest could not be promoted: an old replay or an unexpected predecessor.
  for (const pkg of PACKAGES) {
    const latest = tagsBefore[pkg.key].latest;
    if (latest === inputs.version || latest === inputs.expectedPreviousLatest) continue;
    const reason = latest && compareVersions(latest, inputs.version) > 0 ? "old-replay" : "unexpected-latest";
    record({ pkg: pkg.key, kind: "precheck", outcome: `refused-${reason}`, detail: `latest is ${latest}` });
    return finish(`stop-${reason}`, `${pkg.name} latest is ${latest}; expected ${inputs.expectedPreviousLatest} or ${inputs.version}`);
  }

  for (const pkg of PACKAGES) {
    const want = inputs.packages[pkg.key];
    let observation = await observeSafely(registry, pkg, want, inputs.version);
    const upload = planUpload({ key: pkg.key, observation, ledger, retryAfterUnknown: inputs.retryAfterUnknown });
    if (upload.action === "stop") {
      record({ pkg: pkg.key, kind: "observe", outcome: "divergent", detail: upload.detail });
      return finish("stop-divergent", `${pkg.name}: ${upload.detail}`);
    }
    if (upload.action === "upload") {
      const file = join(archivesDir, pkg.file(inputs.version));
      const check = verifyArchive(pkg, readFileSync(file), inputs);
      if (!check.ok) return finish("stop-archive", `${pkg.name}: ${check.problems.join("; ")}`);
      record({ pkg: pkg.key, kind: "upload-intent", outcome: "intent", attempt: upload.attempt, detail: stageTag(inputs.version) });
      const result = npm.publish(file, stageTag(inputs.version));
      const outcome = classifyPublish(result);
      const tail = `${result.stderr}`.trim().split("\n").slice(-3).join(" | ").slice(0, 400);
      record({ pkg: pkg.key, kind: "upload", outcome, attempt: upload.attempt, detail: `exit ${result.status}${tail ? `: ${tail}` : ""}` });
      if (outcome === "refused") return finish("stop-refused", `${pkg.name} upload refused; earlier packages keep their recorded state`);
    }
    if (observation.state !== "served") {
      const deadline = now().getTime() + inputs.observeMinutes * 60 * 1000;
      for (;;) {
        observation = await observeSafely(registry, pkg, want, inputs.version);
        if (observation.state !== "not-served" || now().getTime() >= deadline) break;
        await sleep(pollSeconds * 1000);
      }
      if (observation.state === "divergent") {
        record({ pkg: pkg.key, kind: "observe", outcome: "divergent", detail: observation.detail });
        return finish("stop-divergent", `${pkg.name}: ${observation.detail}`);
      }
      if (observation.state !== "served") {
        const pending = lastUpload(ledger, pkg.key)?.outcome ?? "unknown";
        record({ pkg: pkg.key, kind: "observe", outcome: `${pending}-not-served`, detail: observation.detail });
        return finish("unresolved", `${pkg.name} ${pending} but not served after ${inputs.observeMinutes} min; no republish`);
      }
      record({ pkg: pkg.key, kind: "observe", outcome: "served", detail: observation.detail });
    }
    if (pkg.key === "acp") {
      const exact = install(npm, `@openrig/acp@${inputs.version}`, inputs.version);
      record({ pkg: "acp", kind: "install-check", outcome: exact.ok ? "ok" : "failed", detail: exact.detail });
      if (!exact.ok) return finish("stop-install", exact.detail);
    }
  }

  for (const pkg of PACKAGES) {
    const tags = await registry.distTags(pkg.name);
    const latest = tags.latest;
    if (latest === inputs.version) {
      record({ pkg: pkg.key, kind: "promote", outcome: "already-latest" });
      continue;
    }
    if (latest !== inputs.expectedPreviousLatest) {
      const reason = latest && compareVersions(latest, inputs.version) > 0 ? "old-replay" : "unexpected-latest";
      record({ pkg: pkg.key, kind: "promote", outcome: `refused-${reason}`, detail: `latest is ${latest}` });
      return finish(`stop-${reason}`, `${pkg.name} latest is ${latest}; expected ${inputs.expectedPreviousLatest} or ${inputs.version}`);
    }
    const result = npm.distTagAdd(pkg.name, inputs.version, "latest");
    const readBack = (await registry.distTags(pkg.name)).latest;
    record({ pkg: pkg.key, kind: "promote", outcome: readBack === inputs.version ? "promoted" : "unconfirmed",
      detail: `exit ${result.status}, latest now ${readBack}` });
    if (readBack !== inputs.version) return finish("unresolved", `${pkg.name} latest move not confirmed (reads ${readBack})`);
  }

  const latestInstall = install(npm, "@openrig/acp@latest", inputs.version);
  record({ pkg: "acp", kind: "install-check", outcome: latestInstall.ok ? "ok" : "failed", detail: latestInstall.detail });
  if (!latestInstall.ok) return finish("stop-install", latestInstall.detail);

  for (const pkg of PACKAGES) {
    const tags = await registry.distTags(pkg.name);
    const current = tags[stageTag(inputs.version)];
    if (current === undefined) continue;
    if (current !== inputs.version) {
      record({ pkg: pkg.key, kind: "cleanup", outcome: "left", detail: `${stageTag(inputs.version)} points at ${current}` });
      continue;
    }
    const result = npm.distTagRm(pkg.name, stageTag(inputs.version));
    record({ pkg: pkg.key, kind: "cleanup", outcome: result.status === 0 ? "removed" : "failed", detail: `exit ${result.status}` });
  }

  const changed = [];
  for (const pkg of PACKAGES) {
    const after = await registry.distTags(pkg.name);
    const ignore = new Set(["latest", stageTag(inputs.version)]);
    for (const tag of new Set([...Object.keys(tagsBefore[pkg.key]), ...Object.keys(after)])) {
      if (!ignore.has(tag) && tagsBefore[pkg.key][tag] !== after[tag]) changed.push(`${pkg.name} ${tag}: ${tagsBefore[pkg.key][tag]} -> ${after[tag]}`);
    }
  }
  if (changed.length) return finish("unexpected-tag-change", changed.join("; "));
  return finish("complete");
}

// ---------- command line ----------

function summary(lines) {
  const text = `${lines.join("\n")}\n`;
  process.stdout.write(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
}

function output(key, value) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [command] = argv;
  const dir = env.NPM_EXACT_DIR || "npm-exact";
  const inputs = readInputs(env);
  if (command === "fetch-verify") {
    const api = githubApi({ token: env.GH_TOKEN, repository: inputs.repository });
    const lines = [];
    await fetchVerify({ inputs, api, outDir: dir, log: (line) => lines.push(`- ${line}`) });
    summary([`### Verified approved archives for ${inputs.version}`, ...lines]);
    return 0;
  }
  if (command === "plan") {
    const ledger = readJson(join(dir, "ledger.json"));
    const plan = await planRelease({ inputs, registry: registryClient(), ledger });
    writeFileSync(join(dir, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`);
    output("needs_run", String(plan.needsRun));
    summary([`### Plan for ${inputs.version}`,
      ...Object.entries(plan.packages).map(([key, p]) =>
        `- ${key}: registry ${p.observation.state} (${p.observation.detail}); upload ${p.upload.action}; latest ${p.latest}; promote ${p.promote}; staging tag ${p.cleanup}`),
      plan.complete ? "- Already complete: both packages are served with the approved bytes and latest; nothing to publish." : "",
      plan.stops.length ? `- STOP: ${plan.stops.join("; ")}` : ""]);
    return plan.stops.length ? 1 : 0;
  }
  if (command === "run") {
    const ledger = readJson(join(dir, "ledger.json"));
    const result = await runRelease({
      inputs, registry: registryClient(), npm: npmRunner({ env }), ledger, archivesDir: dir,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: (line) => process.stdout.write(`${line}\n`),
    });
    writeFileSync(join(dir, "ledger.out.json"), `${JSON.stringify(result.ledger, null, 2)}\n`);
    summary([`### Publish run ${inputs.run}: ${result.outcome}`, result.detail ? `- ${result.detail}` : "",
      ...result.events.map((e) => `- ${e.pkg ?? ""} ${e.kind} ${e.outcome}${e.attempt ? ` (${e.attempt})` : ""}${e.detail ? `: ${e.detail}` : ""}`)]);
    return result.outcome === "complete" ? 0 : 1;
  }
  if (command === "record") {
    const updated = join(dir, "ledger.out.json");
    const ledger = existsSync(updated) ? readJson(updated) : readJson(join(dir, "ledger.json"));
    const planned = existsSync(join(dir, "plan.json")) ? readJson(join(dir, "plan.json")) : null;
    if (!existsSync(updated)) ledger.runs.push({ run: inputs.run, at: new Date().toISOString(),
      outcome: planned?.complete ? "already-complete" : planned?.stops?.length ? "plan-stop" : "no-publish-run",
      detail: planned?.stops?.join("; ") ?? "" });
    const api = githubApi({ token: env.GH_TOKEN, repository: inputs.repository });
    const name = `${ledgerPrefix(inputs.version)}${inputs.run}.json`;
    await api.uploadAsset(inputs.stagingReleaseId, name, Buffer.from(`${JSON.stringify(ledger, null, 2)}\n`));
    summary([`### Ledger recorded: ${name}`]);
    return 0;
  }
  throw new ReleaseStop("usage", "command is fetch-verify, plan, run or record");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`${error instanceof ReleaseStop ? error.message : error.stack}\n`);
    process.exitCode = 1;
  });
}
