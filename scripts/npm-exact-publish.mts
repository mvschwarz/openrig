#!/usr/bin/env node
// Publish an already-approved pair of npm archives, @openrig/cli and @openrig/acp, exactly as approved.
//
// The archives are built and tested elsewhere; a release decision names their exact bytes (size, SHA-256,
// npm sha512 integrity), the source commit and tree, and the annotated tag. This script never builds, packs
// or edits an archive. It runs in four steps of .github/workflows/publish-npm.yml:
//
//   fetch-verify  read the two archives from the private staging draft release by asset id, check every
//                 identity the decision names, check the tag, and merge every ledger file on the draft
//   plan          read the public registry and the ledger; say what is left to do for each package
//   reserve       before any npm identity exists, durably note on the draft that this run may upload
//   run           the only step with npm publishing identity (OIDC): upload each package under a staging
//                 dist-tag, prove it is served, then move `latest` (CLI first) and remove the staging tag;
//                 every event is written to disk before the next external call
//   record        append this run's outcome to the ledger on the staging draft
//
// Rules the state machine keeps:
// - ACP is uploaded only after the registry serves the approved CLI (version document, install metadata
//   and a full tarball GET whose bytes hash to the approved value).
// - Only an absent version (version document 404) with no possibly-landed attempt in the ledger reaches npm
//   publish. An accepted, unknown, reserved-but-unrecorded or intended-but-unrecorded upload is pending; so is
//   a partly served version or an unreadable registry. The run observes for a bounded time and stops with the
//   unresolved state recorded; it never republishes on its own. A deliberate retry after an unknown outcome
//   needs `retry_after_unknown=<cli|acp>` and is recorded as a retry.
// - Served bytes that differ from the approved bytes stop the release; nothing is overwritten.
// - `latest` moves only from the expected previous version (or is already the target). A newer `latest`
//   means an old replay and is refused. No other dist-tag is touched; the staging tag is removed only while
//   it still points at this version, and the run is complete only once a read-back shows it gone.
// - Provenance is off on every publish: npm would otherwise sign a statement naming this runner as the
//   builder of archives it did not build.

import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

type PackageKey = "cli" | "acp";
type ReleasePackage = { key: PackageKey; name: string; file: (version: string) => string };
type ArchiveDigests = { size: number; sha256: string; integrity: string };
type ApprovedArchive = ArchiveDigests & { assetId: string };
type Inputs = ReturnType<typeof readInputs>;
type ApiOptions = { method?: string; accept?: string; body?: Buffer; contentType?: string };
type GitHubApi = ReturnType<typeof githubApi>;
type ReleaseAsset = { id: number; name: string; state?: string };
type TagObject = { object?: { type?: string; sha?: string } };
type DistTags = Record<string, string>;
type Registry = ReturnType<typeof registryClient>;
type Observation = {
  state: "absent" | "divergent" | "partial" | "served" | "unknown";
  detail: string;
};
type Event = { pkg?: PackageKey; kind: string; outcome: string; detail?: string; attempt?: string };
type LedgerEvent = Event & { at?: string; run?: string };
type LedgerRun = { run: string; at?: string; outcome?: string; detail?: string; reserved?: PackageKey[]; events?: string };
type Ledger = { version: string; packages: Record<PackageKey, LedgerEvent[]> & Record<string, LedgerEvent[]>; runs: LedgerRun[] };
type InstallResult = { ok: boolean; detail: string };
type ReleasePlan = Awaited<ReturnType<typeof planRelease>>;
type Npm = ReturnType<typeof npmRunner>;
type CommandResult = { status: number | null; stdout?: string | null; stderr?: string | null };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const REGISTRY = "https://registry.npmjs.org";
export const PACKAGES: readonly ReleasePackage[] = [
  { key: "cli", name: "@openrig/cli", file: (version: string) => `openrig-cli-${version}.tgz` },
  { key: "acp", name: "@openrig/acp", file: (version: string) => `openrig-acp-${version}.tgz` },
];
const VERSION = /^\d+\.\d+\.\d+$/;
const HEX40 = /^[0-9a-f]{40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const DIGITS = /^[1-9]\d*$/;

export class ReleaseStop extends Error {
  readonly reason: string;
  readonly detail: string;

  constructor(reason: string, detail: string) {
    super(`${reason}: ${detail}`);
    this.reason = reason;
    this.detail = detail;
  }
}

export const stageTag = (version: string) => `stage-${version}`;
export const ledgerPrefix = (version: string) => `npm-publish-ledger-${version}-`;

// ---------- inputs ----------

export function readInputs(env: NodeJS.ProcessEnv) {
  const get = (key: string) => String(env[`INPUT_${key.toUpperCase()}`] ?? "").trim();
  const pkg = (key: PackageKey) => ({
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

export function validateInputs(inputs: Inputs) {
  const problems: string[] = [];
  const need = (ok: boolean, what: string) => { if (!ok) problems.push(what); };
  need(/^[\w.-]+\/[\w.-]+$/.test(inputs.repository), "repository is owner/name");
  need(VERSION.test(inputs.version), "version is X.Y.Z");
  need(HEX40.test(inputs.commit), "commit is a 40-hex SHA");
  need(HEX40.test(inputs.tree), "tree is a 40-hex SHA");
  need(VERSION.test(inputs.expectedPreviousLatest), "expected_previous_latest is X.Y.Z");
  need(VERSION.test(inputs.version) && VERSION.test(inputs.expectedPreviousLatest)
    && compareVersions(inputs.expectedPreviousLatest, inputs.version) < 0, "expected_previous_latest is older than version");
  need(DIGITS.test(inputs.stagingReleaseId), "staging_release_id is a number");
  need(["none", "cli", "acp"].includes(inputs.retryAfterUnknown), "retry_after_unknown is none, cli or acp");
  need(Number.isInteger(inputs.observeMinutes) && inputs.observeMinutes >= 1 && inputs.observeMinutes <= MAX_OBSERVE_MINUTES,
    `observe_minutes is 1-${MAX_OBSERVE_MINUTES}`);
  for (const { key } of PACKAGES) {
    const p = inputs.packages[key];
    need(HEX64.test(p.sha256), `${key}_sha256 is 64 hex`);
    need(INTEGRITY.test(p.integrity), `${key}_integrity is a sha512 integrity`);
    need(Number.isInteger(p.size) && p.size > 0, `${key}_size is a positive integer`);
    need(DIGITS.test(p.assetId), `${key}_asset_id is a number`);
  }
  if (problems.length) throw new ReleaseStop("bad-input", problems.join("; "));
}

export function compareVersions(a: string, b: string) {
  const pa = String(a).split("-")[0]!.split(".").map(Number);
  const pb = String(b).split("-")[0]!.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  const ra = String(a).includes("-");
  const rb = String(b).includes("-");
  return ra === rb ? 0 : ra ? -1 : 1;
}

// ---------- archives ----------

export function digests(buffer: Buffer): ArchiveDigests {
  return {
    size: buffer.length,
    sha256: createHash("sha256").update(buffer).digest("hex"),
    integrity: `sha512-${createHash("sha512").update(buffer).digest("base64")}`,
  };
}

export function readTarEntries(tgz: Buffer, wanted: readonly string[]) {
  const tar = gunzipSync(tgz);
  const found: Record<string, Buffer> = {};
  let offset = 0;
  let longName = null;
  let paxPath = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (start: number, length: number) => header.subarray(start, start + length).toString("utf8").replace(/\0[\s\S]*$/, "");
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

const normalRepo = (url: unknown) => String(url ?? "").replace(/^git\+/, "").replace(/\.git$/, "").replace(/\/$/, "");

export function verifyArchive(pkg: ReleasePackage, buffer: Buffer, inputs: Inputs) {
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
  let manifest: unknown = null;
  try { manifest = JSON.parse(entries["package/package.json"]?.toString("utf8") ?? ""); } catch { /* reported below */ }
  if (!isObject(manifest)) problems.push("package/package.json is missing or unreadable");
  else {
    if (manifest.name !== pkg.name) problems.push(`name ${manifest.name}, expected ${pkg.name}`);
    if (manifest.version !== inputs.version) problems.push(`version ${manifest.version}, expected ${inputs.version}`);
    const repo = normalRepo(typeof manifest.repository === "string" ? manifest.repository : isObject(manifest.repository) ? manifest.repository.url : undefined);
    if (repo !== `https://github.com/${inputs.repository}`) problems.push(`repository ${repo || "(none)"} is not ${inputs.repository}`);
    const cliDependency = isObject(manifest.dependencies) ? manifest.dependencies["@openrig/cli"] : undefined;
    if (pkg.key === "acp" && cliDependency !== inputs.version) {
      problems.push(`@openrig/cli dependency ${cliDependency}, expected exactly ${inputs.version}`);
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

export function githubApi({ token, repository, fetchImpl = fetch }: { token: string | undefined; repository: string; fetchImpl?: typeof fetch }) {
  const base = `https://api.github.com/repos/${repository}`;
  const headers = { authorization: `Bearer ${token}`, "x-github-api-version": "2022-11-28" };
  async function call(path: string, { method = "GET", accept = "application/vnd.github+json", body, contentType }: ApiOptions = {}) {
    const url = path.startsWith("https://") ? path : `${base}${path}`;
    return fetchImpl(url, {
      method, body: body === undefined ? undefined : new Uint8Array(body), redirect: "manual",
      headers: { ...headers, accept, ...(contentType ? { "content-type": contentType } : {}) },
    });
  }
  async function json<T>(path: string, options?: ApiOptions): Promise<T> {
    const response = await call(path, options);
    if (!response.ok) throw new ReleaseStop("github", `${options?.method ?? "GET"} ${path} returned ${response.status}`);
    return (await response.json()) as T;
  }
  async function asset(id: string | number) {
    const first = await call(`/releases/assets/${id}`, { accept: "application/octet-stream" });
    // The asset redirects to a signed storage URL; follow it without our token.
    const response = [301, 302, 303, 307, 308].includes(first.status)
      ? await fetchImpl(first.headers.get("location")!, { redirect: "follow" })
      : first;
    if (!response.ok) throw new ReleaseStop("github", `asset ${id} download returned ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }
  async function uploadAsset(releaseId: string, name: string, buffer: Buffer): Promise<unknown> {
    const response = await call(
      `https://uploads.github.com/repos/${repository}/releases/${releaseId}/assets?name=${encodeURIComponent(name)}`,
      { method: "POST", body: buffer, contentType: "application/json" },
    );
    if (!response.ok) throw new ReleaseStop("github", `ledger upload returned ${response.status}`);
    return response.json();
  }
  return { call, json, asset, uploadAsset };
}

export async function verifyTag(api: GitHubApi, { version, commit, tree }: Pick<Inputs, "version" | "commit" | "tree">) {
  const tag = `v${version}`;
  const ref = await api.json<TagObject>(`/git/ref/tags/${tag}`);
  if (ref.object?.type !== "tag") throw new ReleaseStop("tag", `${tag} is not an annotated tag`);
  const tagObject = await api.json<TagObject>(`/git/tags/${ref.object.sha}`);
  if (tagObject.object?.type !== "commit" || tagObject.object?.sha !== commit) {
    throw new ReleaseStop("tag", `${tag} peels to ${tagObject.object?.sha}, approved ${commit}`);
  }
  const commitObject = await api.json<{ tree?: { sha?: string } }>(`/git/commits/${commit}`);
  if (commitObject.tree?.sha !== tree) throw new ReleaseStop("tag", `commit ${commit} has tree ${commitObject.tree?.sha}, approved ${tree}`);
  return { tag, tagObject: ref.object.sha };
}

export async function fetchVerify({ inputs, api, outDir, log = () => {} }: { inputs: Inputs; api: GitHubApi; outDir: string; log?: (line: string) => void }) {
  const release = await api.json<{ draft?: boolean; assets?: ReleaseAsset[] }>(`/releases/${inputs.stagingReleaseId}`);
  if (release.draft !== true) throw new ReleaseStop("staging", `release ${inputs.stagingReleaseId} is not a draft`);
  mkdirSync(outDir, { recursive: true });
  const verified: Partial<Record<PackageKey, ArchiveDigests>> = {};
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
  // Read every ledger file on the draft and merge them: a later, staler file can never hide an earlier
  // reservation or attempt.
  const ledgerAssets = (release.assets ?? [])
    .filter((entry) => entry.name.startsWith(ledgerPrefix(inputs.version)))
    .sort((a, b) => a.id - b.id);
  const ledgers = [];
  for (const entry of ledgerAssets) {
    // GitHub leaves an empty "starter" asset when an upload fails part-way; that known state never held history
    // and is the only one skipped. Every other state is read and validated, so nothing is dropped unread.
    if (entry.state === "starter") {
      log(`skipped ledger ${entry.name}: incomplete upload (state starter)`);
      continue;
    }
    let parsed: unknown;
    try { parsed = JSON.parse((await api.asset(entry.id)).toString("utf8")); }
    catch (error) { throw new ReleaseStop("ledger", `ledger ${entry.name} is unreadable: ${errorMessage(error)}`); }
    validateLedger(parsed, inputs.version, `ledger ${entry.name}`);
    ledgers.push(parsed);
  }
  const ledger = mergeLedgers(inputs.version, ledgers);
  writeFileSync(join(outDir, "ledger.json"), `${JSON.stringify(ledger, null, 2)}\n`);
  writeFileSync(join(outDir, "verified.json"), `${JSON.stringify({ inputs, verified, tag }, null, 2)}\n`);
  return { verified, tag, ledger };
}

// ---------- registry ----------

// Registry reads. Only a real HTTP 404 means "not there"; any other failure, an unreadable body, or a successful
// reply whose shape is wrong throws, which the callers read as unknown. Each request has its own deadline.
export const REQUEST_TIMEOUT_MS = 120 * 1000;
const NOT_FOUND = Symbol("404");
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export function registryClient({ fetchImpl = fetch, registry = REGISTRY, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const path = (name: string) => name.replaceAll("/", "%2f");
  const get = (url: string, accept = "application/json") =>
    fetchImpl(url, { headers: { accept, "cache-control": "no-cache" }, signal: AbortSignal.timeout(timeoutMs) });
  async function json(url: string, accept?: string) {
    const response = await get(url, accept);
    if (response.status === 404) return NOT_FOUND;
    if (!response.ok) throw new Error(`registry ${url} returned ${response.status}`);
    let body: unknown;
    try { body = await response.json(); } catch { throw new Error(`registry ${url} returned unreadable JSON`); }
    if (!isObject(body)) throw new Error(`registry ${url} returned a malformed document`);
    return body;
  }
  return {
    async versionDoc(name: string, version: string) {
      const doc = await json(`${registry}/${path(name)}/${version}`);
      if (doc === NOT_FOUND) return null;
      if (!isObject(doc.dist) || typeof doc.dist.integrity !== "string") throw new Error(`${name}@${version} document has no dist.integrity`);
      return doc as { dist: { integrity: string; tarball?: unknown } };
    },
    async installMeta(name: string) {
      const meta = await json(`${registry}/${path(name)}`, "application/vnd.npm.install-v1+json");
      if (meta === NOT_FOUND) return null;
      if (!isObject(meta.versions)) throw new Error(`${name} install metadata has no versions`);
      return meta as { versions: Record<string, unknown> };
    },
    async distTags(name: string): Promise<DistTags> {
      const tags = await json(`${registry}/-/package/${path(name)}/dist-tags`);
      if (tags === NOT_FOUND) return {};
      if (!Object.values(tags).every((value) => typeof value === "string")) throw new Error(`${name} dist-tags are malformed`);
      return tags as DistTags;
    },
    async tarball(url: string) {
      const response = await get(url, "application/octet-stream");
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`registry ${url} returned ${response.status}`);
      return Buffer.from(await response.arrayBuffer());
    },
  };
}

// The registry states a package can be in, as far as one observation can tell:
//   served    the version document, the install metadata and the full tarball all carry the approved bytes
//   divergent something the registry serves for this version differs from the approved bytes
//   partial   the version document carries the approved integrity but the rest is not served yet
//   absent    the version document is 404 (which is also what a pending, still-scanning upload looks like)
//   unknown   a read failed or returned something unreadable; nothing can be concluded
export async function observePackage(registry: Registry, pkg: ReleasePackage, want: ApprovedArchive, version: string): Promise<Observation> {
  const doc = await registry.versionDoc(pkg.name, version);
  if (!doc) return { state: "absent", detail: "version document 404" };
  // A present entry without a readable integrity is malformed (unknown); only a well-formed, different integrity
  // is divergent.
  if (typeof doc.dist?.integrity !== "string") return { state: "unknown", detail: "version document has no readable integrity" };
  if (doc.dist.integrity !== want.integrity) return { state: "divergent", detail: `version document integrity ${doc.dist.integrity}` };
  const meta = await registry.installMeta(pkg.name);
  const entry = meta?.versions?.[version];
  if (entry === undefined) return { state: "partial", detail: "install metadata does not list the version yet" };
  if (!isObject(entry) || !isObject(entry.dist) || typeof entry.dist.integrity !== "string") return { state: "unknown", detail: "install metadata entry has no readable integrity" };
  if (entry.dist.integrity !== want.integrity) return { state: "divergent", detail: `install metadata integrity ${entry.dist.integrity}` };
  if (typeof doc.dist?.tarball !== "string") return { state: "unknown", detail: "version document names no tarball" };
  const buffer = await registry.tarball(doc.dist.tarball);
  if (!buffer) return { state: "partial", detail: "tarball 404" };
  const got = digests(buffer);
  if (got.sha256 !== want.sha256 || got.size !== want.size) {
    return { state: "divergent", detail: `served tarball sha256 ${got.sha256}, ${got.size} bytes` };
  }
  return { state: "served", detail: `served tarball sha256 ${got.sha256}` };
}

export async function observeSafely(registry: Registry, pkg: ReleasePackage, want: ApprovedArchive, version: string): Promise<Observation> {
  try { return await observePackage(registry, pkg, want, version); }
  catch (error) { return { state: "unknown", detail: `registry read failed: ${errorMessage(error)}` }; }
}

// ---------- ledger and plan ----------

// The ledger is this version's durable record, kept as JSON assets on the staging draft. Per package it holds:
//   reservation   written by the reserve job, before the publish job can start: this run may upload
//   upload-intent written by the publish job just before it calls npm publish
//   upload        the publish call's outcome: accepted, unknown, conflict or refused
// Each run also has a `runs` entry; `events: "captured"` means the publish job's own event file was saved, so a
// reservation with no upload-intent in that run really means no upload was started.
export const emptyLedger = (version: string): Ledger => ({ version, packages: { cli: [], acp: [] }, runs: [] });

// Merge ledger files into one history: every distinct event from every file, in time order, and for each run the
// strongest knowledge of its publish events (captured > missing > pending > none).
const EVENTS_RANK: Record<string, number> = { none: 0, pending: 1, missing: 2, captured: 3 };
const ATTEMPT_KINDS = new Set(["reservation", "upload-intent", "upload"]);

// A ledger file must carry everything needed to read attempt history; a file that lacks it stops the release
// (naming the file) rather than reading as empty history.
export function validateLedger(ledger: unknown, version: string, label = "ledger"): asserts ledger is Ledger {
  const bad = (why: string): never => { throw new ReleaseStop("ledger", `${label} ${why}`); };
  if (!isObject(ledger)) return bad("is not an object");
  if (ledger.version !== version) bad(`is for ${ledger.version}, not ${version}`);
  if (!isObject(ledger.packages)) return bad("has no packages");
  for (const { key } of PACKAGES) if (!Array.isArray(ledger.packages[key])) bad(`has no ${key} history`);
  if (!Array.isArray(ledger.runs)) return bad("has no runs");
  for (const [key, events] of Object.entries(ledger.packages)) {
    if (!Array.isArray(events)) return bad(`has a malformed ${key} history`);
    for (const event of events as unknown[]) {
      if (!isObject(event) || typeof event.kind !== "string" || typeof event.outcome !== "string") return bad(`has a malformed ${key} event`);
      if (ATTEMPT_KINDS.has(event.kind) && typeof event.run !== "string") bad(`has a ${key} ${event.kind} event with no run`);
    }
  }
  for (const run of ledger.runs) if (!isObject(run) || typeof run.run !== "string") bad("has a malformed run entry");
}

export function mergeLedgers(version: string, ledgers: readonly unknown[]) {
  const merged = emptyLedger(version);
  const seen = new Set();
  for (const ledger of ledgers) {
    validateLedger(ledger, version, "a ledger file");
    for (const [key, events] of Object.entries(ledger.packages ?? {})) {
      for (const event of events ?? []) {
        const id = `${key} ${JSON.stringify(event)}`;
        if (seen.has(id)) continue;
        seen.add(id);
        (merged.packages[key] ??= []).push(event);
      }
    }
    for (const run of ledger.runs ?? []) {
      const existing = merged.runs.find((entry) => entry.run === run.run);
      if (!existing) { merged.runs.push({ ...run }); continue; }
      const keep = (existing.events === undefined ? 0 : EVENTS_RANK[existing.events] ?? 0) >= (run.events === undefined ? 0 : EVENTS_RANK[run.events] ?? 0) ? existing.events : run.events;
      Object.assign(existing, run, { events: keep });
    }
  }
  for (const events of Object.values(merged.packages)) {
    events.sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")));
  }
  return merged;
}

// The package's last upload attempt, reading every run in order. An intent or reservation whose outcome was
// never recorded is "unknown": the upload may have happened. The current run's own reservation is not an
// earlier attempt.
export function uploadStatus(ledger: Ledger, key: PackageKey, currentRun: string | null = null) {
  const byRun = new Map<string, { reserved?: boolean; intent?: boolean; outcome?: string }>();
  for (const event of ledger.packages[key] ?? []) {
    if (!["reservation", "upload-intent", "upload"].includes(event.kind)) continue;
    if (event.kind === "reservation" && event.run === currentRun) continue;
    const attempt = byRun.get(event.run!) ?? {};
    if (event.kind === "reservation") attempt.reserved = true;
    if (event.kind === "upload-intent") attempt.intent = true;
    if (event.kind === "upload") attempt.outcome = event.outcome;
    byRun.set(event.run!, attempt);
  }
  const captured = new Set((ledger.runs ?? []).filter((run) => run.events === "captured").map((run) => run.run));
  // The strongest evidence wins, whatever its order: an upload npm accepted, or a conflict (the version already
  // exists), outranks any later uncertainty, which outranks a refusal. So a later lost or uncaptured run can never
  // turn "accepted" back into an "unknown" that an explicit retry could act on, and a later refusal says nothing
  // about an earlier attempt that may have landed. Only refusals alone read as "refused".
  let landed = null;
  let unknown = false;
  let refused = false;
  for (const [run, attempt] of byRun) {
    const status = attempt.outcome
      ?? (attempt.intent ? "unknown" : attempt.reserved && !captured.has(run) ? "unknown" : null);
    if (status === "accepted" || status === "conflict") landed = status;
    else if (status === "unknown") unknown = true;
    else if (status === "refused") refused = true;
  }
  return landed ?? (unknown ? "unknown" : refused ? "refused" : null);
}

// Only an absent version with no possibly-landed attempt, or an explicitly selected retry, reaches npm publish.
export function planUpload({ key, observation, ledger, retryAfterUnknown, currentRun = null }: { key: PackageKey; observation: Observation; ledger: Ledger; retryAfterUnknown: string; currentRun?: string | null }) {
  if (observation.state === "divergent") return { action: "stop" as const, reason: "divergent", detail: observation.detail };
  if (observation.state === "served") return { action: "none" as const };
  if (observation.state !== "absent") return { action: "observe" as const, pendingFrom: observation.state };
  const last = uploadStatus(ledger, key, currentRun);
  if (!last) return { action: "upload" as const, attempt: "first" };
  if (last === "refused") return { action: "upload" as const, attempt: "after-refusal" };
  if (last === "unknown" && retryAfterUnknown === key) return { action: "upload" as const, attempt: "retry-after-unknown" };
  return { action: "observe" as const, pendingFrom: last };
}

// verifyLatest: the consumer proof `npm install @openrig/acp@latest` resolving both packages at this version. It
// runs here, with no permissions, whenever nothing else is left, so a release whose proof failed or was cut off
// stays unfinished (and is re-proved on the next dispatch) instead of reading as complete.
export async function planRelease({ inputs, registry, ledger, verifyLatest = null }: { inputs: Inputs; registry: Registry; ledger: Ledger; verifyLatest?: (() => InstallResult) | null }) {
  const packages: Partial<Record<PackageKey, { observation: Observation; upload: ReturnType<typeof planUpload>; latest: string | null; promote: string; cleanup: string }>> = {};
  for (const pkg of PACKAGES) {
    const observation = await observeSafely(registry, pkg, inputs.packages[pkg.key], inputs.version);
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
  let latestInstall: InstallResult | null = null;
  if (stops.length === 0 && !remaining) {
    latestInstall = verifyLatest ? verifyLatest() : { ok: false, detail: "no @latest install proof was run" };
  }
  const unfinished = latestInstall && !latestInstall.ok ? [`@latest install proof failed: ${latestInstall.detail}`] : [];
  return {
    packages, stops, unfinished, latestInstall,
    needsRun: stops.length === 0 && remaining,
    complete: stops.length === 0 && !remaining && latestInstall?.ok === true,
  };
}

// ---------- npm ----------

// "refused" only for npm's own refusal codes, where the registry answered and wrote nothing. Anything ambiguous
// (a lost connection, a timeout, an unrecognised failure) is "unknown": the upload may have landed.
export function classifyPublish(result: CommandResult) {
  if (result.status === 0) return "accepted";
  const text = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (/EPUBLISHCONFLICT|cannot publish over|previously published/i.test(text)) return "conflict";
  if (/npm (?:error|ERR!) code (?:E401|E403|ENEEDAUTH|EOTP|E400|E404|E422)\b/.test(text)) return "refused";
  return "unknown";
}

// Each npm call is capped so the publish job's timeout covers the worst path (see NPM_CALL_MINUTES in the workflow test).
export const NPM_CALL_MINUTES = 10;
export const MAX_OBSERVE_MINUTES = 60;

export function npmRunner({ spawn = spawnSync, npmBin = "npm", env = process.env, registry = REGISTRY } = {}) {
  const run = (args: string[]) => {
    const result = spawn(npmBin, args, {
      encoding: "utf8",
      env: { ...env, NPM_CONFIG_PROVENANCE: "false" },
      timeout: NPM_CALL_MINUTES * 60 * 1000,
    });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", error: (result.error as NodeJS.ErrnoException | undefined)?.code ?? null };
  };
  return {
    // --fetch-retries=0: npm's transport would otherwise re-send the publish PUT on 408/429/5xx, so one recorded
    // attempt could be several writes. Recovery belongs to observation and the explicit retry input instead.
    publish: (file: string, tag: string) => run(["publish", file, "--access", "public", "--tag", tag, "--ignore-scripts",
      "--provenance=false", "--fetch-retries=0", "--registry", registry]),
    distTagAdd: (name: string, version: string, tag: string) => run(["dist-tag", "add", `${name}@${version}`, tag, "--registry", registry]),
    distTagRm: (name: string, tag: string) => run(["dist-tag", "rm", name, tag, "--registry", registry]),
    install: (prefix: string, spec: string) => run(["install", "--prefix", prefix, "--no-save", "--ignore-scripts", "--no-audit",
      "--no-fund", "--cache", join(prefix, ".npm-cache"), "--registry", registry, spec]),
  };
}

export function installCheck(npm: Pick<Npm, "install">, spec: string, expectVersion: string, { mkdtemp = () => mkdtempSync(join(tmpdir(), "npm-exact-install-")) } = {}) {
  const prefix = mkdtemp();
  const result = npm.install(prefix, spec);
  const version = (name: string): unknown => {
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
  pollSeconds = 30, log = () => {}, install = installCheck, persist = () => {} }: { inputs: Inputs; registry: Registry; npm: Npm; ledger: Ledger; archivesDir: string; sleep: (ms: number) => Promise<void>; now?: () => Date; pollSeconds?: number; log?: (line: string) => void; install?: typeof installCheck; persist?: (ledger: Ledger) => void }) {
  const events: LedgerEvent[] = [];
  // Every event is persisted as soon as it is recorded, before the next external call, so a run that is killed
  // part-way still leaves what it did (or was about to do) for the next dispatch to read.
  const runEntry = () => {
    let entry = ledger.runs.find((run) => run.run === inputs.run);
    if (!entry) { entry = { run: inputs.run }; ledger.runs.push(entry); }
    return entry;
  };
  const record = (event: Event) => {
    const entry = { at: now().toISOString(), run: inputs.run, ...event };
    events.push(entry);
    if (event.pkg) (ledger.packages[event.pkg] ??= []).push(entry);
    persist(ledger);
    log(`${event.pkg ?? "release"} ${event.kind} ${event.outcome}${event.detail ? `: ${event.detail}` : ""}`);
  };
  const finish = (outcome: string, detail = "") => {
    Object.assign(runEntry(), { at: now().toISOString(), outcome, detail, events: "captured" });
    persist(ledger);
    return { outcome, detail, events, ledger };
  };

  const tagsBefore: Partial<Record<PackageKey, DistTags>> = {};
  for (const pkg of PACKAGES) {
    try { tagsBefore[pkg.key] = await registry.distTags(pkg.name); }
    catch (error) { return finish("unresolved", `${pkg.name} dist-tags unreadable before any upload: ${errorMessage(error)}`); }
  }
  // Refuse before any upload when latest could not be promoted: an old replay or an unexpected predecessor.
  for (const pkg of PACKAGES) {
    const latest = tagsBefore[pkg.key]!.latest;
    if (latest === inputs.version || latest === inputs.expectedPreviousLatest) continue;
    const reason = latest && compareVersions(latest, inputs.version) > 0 ? "old-replay" : "unexpected-latest";
    record({ pkg: pkg.key, kind: "precheck", outcome: `refused-${reason}`, detail: `latest is ${latest}` });
    return finish(`stop-${reason}`, `${pkg.name} latest is ${latest}; expected ${inputs.expectedPreviousLatest} or ${inputs.version}`);
  }

  for (const pkg of PACKAGES) {
    const want = inputs.packages[pkg.key];
    const deadline = now().getTime() + inputs.observeMinutes * 60 * 1000;
    // An unreadable registry tells us nothing: keep reading until the state is known or the budget ends.
    let observation = await observeSafely(registry, pkg, want, inputs.version);
    while (observation.state === "unknown" && now().getTime() < deadline) {
      await sleep(Math.min(pollSeconds * 1000, Math.max(0, deadline - now().getTime())));
      observation = await observeSafely(registry, pkg, want, inputs.version);
    }
    const decision = planUpload({ key: pkg.key, observation, ledger, retryAfterUnknown: inputs.retryAfterUnknown, currentRun: inputs.run });
    if (decision.action === "stop") {
      record({ pkg: pkg.key, kind: "observe", outcome: "divergent", detail: decision.detail });
      return finish("stop-divergent", `${pkg.name}: ${decision.detail}`);
    }
    if (observation.state === "unknown") {
      record({ pkg: pkg.key, kind: "observe", outcome: "registry-unknown", detail: observation.detail });
      return finish("unresolved", `${pkg.name} registry state unknown for ${inputs.observeMinutes} min; nothing uploaded`);
    }
    if (decision.action === "upload") {
      const reservedHere = (ledger.packages[pkg.key] ?? [])
        .some((event) => event.kind === "reservation" && event.run === inputs.run);
      if (!reservedHere) {
        record({ pkg: pkg.key, kind: "observe", outcome: "unreserved", detail: observation.detail });
        return finish("unresolved", `${pkg.name} needs an upload this run did not reserve; dispatch again so the plan reserves it`);
      }
      const file = join(archivesDir, pkg.file(inputs.version));
      const check = verifyArchive(pkg, readFileSync(file), inputs);
      if (!check.ok) return finish("stop-archive", `${pkg.name}: ${check.problems.join("; ")}`);
      record({ pkg: pkg.key, kind: "upload-intent", outcome: "intent", attempt: decision.attempt, detail: stageTag(inputs.version) });
      const result = npm.publish(file, stageTag(inputs.version));
      const outcome = classifyPublish(result);
      const tail = `${result.stderr}`.trim().split("\n").slice(-3).join(" | ").slice(0, 400);
      record({ pkg: pkg.key, kind: "upload", outcome, attempt: decision.attempt, detail: `exit ${result.status}${tail ? `: ${tail}` : ""}` });
      if (outcome === "refused") return finish("stop-refused", `${pkg.name} upload refused; earlier packages keep their recorded state`);
    }
    while (observation.state !== "served" && observation.state !== "divergent" && now().getTime() < deadline) {
      await sleep(Math.min(pollSeconds * 1000, Math.max(0, deadline - now().getTime())));
      observation = await observeSafely(registry, pkg, want, inputs.version);
    }
    if (observation.state === "divergent") {
      record({ pkg: pkg.key, kind: "observe", outcome: "divergent", detail: observation.detail });
      return finish("stop-divergent", `${pkg.name}: ${observation.detail}`);
    }
    if (observation.state !== "served") {
      const pending = uploadStatus(ledger, pkg.key, inputs.run) ?? observation.state;
      record({ pkg: pkg.key, kind: "observe", outcome: `${pending}-not-served`, detail: observation.detail });
      return finish("unresolved", `${pkg.name} ${pending} but not served after ${inputs.observeMinutes} min; no republish`);
    }
    record({ pkg: pkg.key, kind: "observe", outcome: "served", detail: observation.detail });
    if (pkg.key === "acp") {
      const exact = install(npm, `@openrig/acp@${inputs.version}`, inputs.version);
      record({ pkg: "acp", kind: "install-exact", outcome: exact.ok ? "ok" : "failed", detail: exact.detail });
      if (!exact.ok) return finish("stop-install", exact.detail);
    }
  }

  for (const pkg of PACKAGES) {
    let latest;
    try { latest = (await registry.distTags(pkg.name)).latest; }
    catch (error) { return finish("unresolved", `${pkg.name} dist-tags unreadable before promotion: ${errorMessage(error)}`); }
    if (latest === inputs.version) {
      record({ pkg: pkg.key, kind: "promote", outcome: "already-latest" });
      continue;
    }
    if (latest !== inputs.expectedPreviousLatest) {
      const reason = latest && compareVersions(latest, inputs.version) > 0 ? "old-replay" : "unexpected-latest";
      record({ pkg: pkg.key, kind: "promote", outcome: `refused-${reason}`, detail: `latest is ${latest}` });
      return finish(`stop-${reason}`, `${pkg.name} latest is ${latest}; expected ${inputs.expectedPreviousLatest} or ${inputs.version}`);
    }
    record({ pkg: pkg.key, kind: "promote-intent", outcome: "intent" });
    const result = npm.distTagAdd(pkg.name, inputs.version, "latest");
    let readBack;
    try { readBack = (await registry.distTags(pkg.name)).latest; } catch { readBack = undefined; }
    record({ pkg: pkg.key, kind: "promote", outcome: readBack === inputs.version ? "promoted" : "unconfirmed",
      detail: `exit ${result.status}, latest now ${readBack ?? "unreadable"}` });
    if (readBack !== inputs.version) return finish("unresolved", `${pkg.name} latest move not confirmed (reads ${readBack ?? "unreadable"})`);
  }

  const latestInstall = install(npm, "@openrig/acp@latest", inputs.version);
  record({ pkg: "acp", kind: "install-latest", outcome: latestInstall.ok ? "ok" : "failed", detail: latestInstall.detail });
  if (!latestInstall.ok) return finish("stop-install", latestInstall.detail);

  // Remove only this release's staging pointer, and say what actually happened: removed, not removed or unknown.
  const tag = stageTag(inputs.version);
  const cleanupProblems = [];
  for (const pkg of PACKAGES) {
    let current;
    try { current = (await registry.distTags(pkg.name))[tag]; }
    catch (error) { cleanupProblems.push(`${pkg.name} ${tag} unreadable: ${errorMessage(error)}`); continue; }
    if (current === undefined) continue;
    if (current !== inputs.version) {
      record({ pkg: pkg.key, kind: "cleanup", outcome: "left", detail: `${tag} points at ${current}` });
      continue;
    }
    const result = npm.distTagRm(pkg.name, tag);
    let after;
    try { after = (await registry.distTags(pkg.name))[tag]; } catch { after = "unreadable"; }
    const outcome = after === undefined ? "removed" : after === inputs.version ? "not-removed" : after === "unreadable" ? "unknown" : "left";
    record({ pkg: pkg.key, kind: "cleanup", outcome, detail: `exit ${result.status}, ${tag} now ${after ?? "absent"}` });
    if (outcome === "not-removed" || outcome === "unknown") cleanupProblems.push(`${pkg.name} ${tag} ${outcome}`);
  }
  if (cleanupProblems.length) return finish("unresolved", `staging tag cleanup: ${cleanupProblems.join("; ")}`);

  const changed = [];
  for (const pkg of PACKAGES) {
    let after;
    try { after = await registry.distTags(pkg.name); }
    catch (error) { return finish("unresolved", `${pkg.name} dist-tags unreadable after the release: ${errorMessage(error)}`); }
    const ignore = new Set(["latest", tag]);
    for (const name of new Set([...Object.keys(tagsBefore[pkg.key]!), ...Object.keys(after)])) {
      if (!ignore.has(name) && tagsBefore[pkg.key]![name] !== after[name]) changed.push(`${pkg.name} ${name}: ${tagsBefore[pkg.key]![name]} -> ${after[name]}`);
    }
  }
  if (changed.length) return finish("unexpected-tag-change", changed.join("; "));
  return finish("complete");
}

// The reserve job: before the publish job can start, durably note that this run may upload each package that is
// not already served (the plan's upload or observe choices: the registry can change between plan and run). If the
// publish job is then killed, or its own record is lost, the next dispatch still sees a possible attempt
// (unknown) instead of an empty history. The run refuses to upload any package this note does not cover.
export function reserveRun({ ledger, plan, inputs, now = () => new Date() }: { ledger: Ledger; plan: ReleasePlan; inputs: Inputs; now?: () => Date }) {
  const at = now().toISOString();
  const reserved: PackageKey[] = [];
  for (const pkg of PACKAGES) {
    const action = plan.packages?.[pkg.key]?.upload?.action;
    if (action !== "upload" && action !== "observe") continue;
    (ledger.packages[pkg.key] ??= []).push({ at, run: inputs.run, pkg: pkg.key, kind: "reservation", outcome: "reserved" });
    reserved.push(pkg.key);
  }
  ledger.runs.push({ run: inputs.run, at, outcome: "reserved", reserved, events: "pending" });
  return reserved;
}

// The record job: the publish job's event file is either present (captured, up to its last persisted event) or
// missing (the job never ran, or its runner was lost). Mark which, so a reservation is read correctly later.
export function recordRun({ base, reserved, published, plan, inputs, reserveRan = false, now = () => new Date() }: { base: Ledger; reserved?: Ledger | null; published?: Ledger | null; plan?: ReleasePlan | null; inputs: Inputs; reserveRan?: boolean; now?: () => Date }) {
  // If the reserve job wrote a reservation but neither its ledger nor the publish job's events can be read here,
  // writing anything would be a guess. The draft's reservation stays the authority; record nothing.
  if (reserveRan && !reserved && !published) {
    throw new ReleaseStop("ledger", `run ${inputs.run} reserved uploads but its ledger artifacts are unavailable; nothing recorded, the draft's reservation stands`);
  }
  const ledger = published ?? reserved ?? base;
  const entry = ledger.runs.find((run) => run.run === inputs.run);
  if (entry) {
    if (published) entry.events = "captured";
    else if (entry.events === "pending") { entry.events = "missing"; entry.outcome = "publish-events-missing"; }
  } else {
    ledger.runs.push({ run: inputs.run, at: now().toISOString(), events: "none",
      outcome: plan?.complete ? "already-complete" : plan?.stops?.length ? "plan-stop"
        : plan?.unfinished?.length ? "latest-proof-unfinished" : "no-publish-run",
      detail: [...(plan?.stops ?? []), ...(plan?.unfinished ?? [])].join("; ") });
  }
  if (plan?.latestInstall) {
    ledger.packages.acp.push({ at: now().toISOString(), run: inputs.run, pkg: "acp", kind: "install-latest",
      outcome: plan.latestInstall.ok ? "ok" : "failed", detail: `plan: ${plan.latestInstall.detail}` });
  }
  return ledger;
}

// ---------- command line ----------

function summary(lines: string[]) {
  const text = `${lines.filter(Boolean).join("\n")}\n`;
  process.stdout.write(text);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
}

function output(key: string, value: string) {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
}

const readJson = <T,>(file: string): T => JSON.parse(readFileSync(file, "utf8"));
const readJsonIf = <T,>(file: string): T | null => (existsSync(file) ? readJson<T>(file) : null);
const writeJson = (file: string, value: unknown) => writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);

export async function main(argv = process.argv.slice(2), env = process.env) {
  const [command] = argv;
  const dir = env.NPM_EXACT_DIR || "npm-exact";
  const inputs = readInputs(env);
  const api = () => githubApi({ token: env.GH_TOKEN, repository: inputs.repository });
  if (command === "fetch-verify") {
    const lines: string[] = [];
    await fetchVerify({ inputs, api: api(), outDir: dir, log: (line) => lines.push(`- ${line}`) });
    summary([`### Verified approved archives for ${inputs.version}`, ...lines]);
    return 0;
  }
  if (command === "plan") {
    const ledger = readJson<Ledger>(join(dir, "ledger.json"));
    const plan = await planRelease({ inputs, registry: registryClient(), ledger,
      verifyLatest: () => installCheck(npmRunner({ env }), "@openrig/acp@latest", inputs.version) });
    writeJson(join(dir, "plan.json"), plan);
    output("needs_run", String(plan.needsRun));
    summary([`### Plan for ${inputs.version}`,
      ...Object.entries(plan.packages).map(([key, p]) =>
        `- ${key}: registry ${p.observation.state} (${p.observation.detail}); upload ${p.upload.action}; latest ${p.latest}; promote ${p.promote}; staging tag ${p.cleanup}`),
      plan.latestInstall ? `- @latest install proof: ${plan.latestInstall.ok ? "ok" : "FAILED"} (${plan.latestInstall.detail})` : "",
      plan.complete ? "- Already complete: both packages are served with the approved bytes, latest, and the @latest install proof passed; nothing to publish." : "",
      plan.unfinished.length ? `- UNFINISHED: ${plan.unfinished.join("; ")} (re-proved on the next dispatch; nothing is republished)` : "",
      plan.stops.length ? `- STOP: ${plan.stops.join("; ")}` : ""]);
    return plan.stops.length || plan.unfinished.length ? 1 : 0;
  }
  if (command === "reserve") {
    const ledger = readJson<Ledger>(join(dir, "ledger.json"));
    const plan = readJson<ReleasePlan>(join(dir, "plan.json"));
    const reserved = reserveRun({ ledger, plan, inputs });
    const name = `${ledgerPrefix(inputs.version)}${inputs.run}-reserve.json`;
    await api().uploadAsset(inputs.stagingReleaseId, name, Buffer.from(`${JSON.stringify(ledger, null, 2)}\n`));
    writeJson(join(dir, "ledger.reserved.json"), ledger);
    summary([`### Reserved ${reserved.join(", ") || "no uploads"} for run ${inputs.run}: ${name}`]);
    return 0;
  }
  if (command === "run") {
    const ledger = readJson<Ledger>(join(dir, "ledger.reserved.json"));
    // A re-run of failed jobs reuses an earlier attempt's artifacts. Refuse before any npm call: dispatch again
    // (or re-run all jobs) so fetch-verify reads the current ledger.
    if (!ledger.runs.some((run) => run.run === inputs.run && run.outcome === "reserved")) {
      throw new ReleaseStop("rerun", `no reservation for run ${inputs.run}; re-run all jobs or dispatch again`);
    }
    const outFile = join(dir, "ledger.out.json");
    const result = await runRelease({
      inputs, registry: registryClient(), npm: npmRunner({ env }), ledger, archivesDir: dir,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      log: (line) => process.stdout.write(`${line}\n`),
      persist: (current) => writeJson(outFile, current),
    });
    summary([`### Publish run ${inputs.run}: ${result.outcome}`, result.detail ? `- ${result.detail}` : "",
      ...result.events.map((e) => `- ${e.pkg ?? ""} ${e.kind} ${e.outcome}${e.attempt ? ` (${e.attempt})` : ""}${e.detail ? `: ${e.detail}` : ""}`)]);
    return result.outcome === "complete" ? 0 : 1;
  }
  if (command === "record") {
    const ledger = recordRun({
      base: readJson(join(dir, "ledger.json")),
      reserved: readJsonIf(join(dir, "ledger.reserved.json")),
      published: readJsonIf(join(dir, "ledger.out.json")),
      plan: readJsonIf(join(dir, "plan.json")),
      inputs,
      reserveRan: env.RESERVE_RESULT === "success",
    });
    const name = `${ledgerPrefix(inputs.version)}${inputs.run}.json`;
    await api().uploadAsset(inputs.stagingReleaseId, name, Buffer.from(`${JSON.stringify(ledger, null, 2)}\n`));
    summary([`### Ledger recorded: ${name}`]);
    return 0;
  }
  throw new ReleaseStop("usage", "command is fetch-verify, plan, reserve, run or record");
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    process.stderr.write(`${error instanceof ReleaseStop ? error.message : error.stack}\n`);
    process.exitCode = 1;
  });
}
