import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { findPackage } from "./build-studio-release.mjs";

const SCRIPT = fileURLToPath(new URL("./build-studio-release.mjs", import.meta.url));
const skip = process.platform === "win32" && "the fixtures need executable modes and links";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

// Stand-ins for the SDK's release reader and archive check, enough for the generator's read-back of a fixture. The real SDK's
// own code reads the same output in the last test, when that package is installed.
const READER = `import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
export function readRelease(file) {
  const resolved = fs.realpathSync(file), bytes = fs.readFileSync(resolved), descriptor = JSON.parse(bytes);
  if (descriptor.schema !== "openrig.release/v0") throw Error("schema must be openrig.release/v0");
  return { descriptor, file: resolved, dir: path.dirname(resolved), sha256: sha256(bytes) };
}
export function lockedFile(release, ref) {
  const file = path.join(release.dir, ref.file), bytes = fs.readFileSync(file);
  if (sha256(bytes) !== ref.sha256 || (ref.bytes !== undefined && ref.bytes !== bytes.length)) throw Error("Digest/length mismatch: " + ref.file);
  return { file, bytes };
}
export function readBaseline(release, component) {
  const files = {};
  for (const line of lockedFile(release, component.vendorBaseline).bytes.toString("utf8").trimEnd().split("\\n")) {
    const [, digest, name] = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
    files[name] = digest;
  }
  return files;
}
`;
const REFUSING_READER = `export function readRelease() { throw Error("release needs an exact version/id"); }
export function lockedFile() {}
export function readBaseline() {}
`;
const ARCHIVE_CHECK = "let s = \"\"; process.stdin.on(\"data\", (d) => { s += d; }).on(\"end\", () => { JSON.parse(s); console.log(\"{}\"); });\n";

function fixture(t, { pins = {}, inputs: edit = () => {}, reader = READER } = {}) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "studio-release-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (file, text, mode = 0o644) => {
    const at = path.join(root, file);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.writeFileSync(at, text);
    fs.chmodSync(at, mode);
  };
  const sdk = "node_modules/@openrig/studio", apps = "node_modules/@openrig/studio-apps";
  put("packages/cli/package.json", JSON.stringify({
    name: "cli-fixture", version: "1.0.0", dependencies: { "@openrig/studio": "1.4.0", "@openrig/studio-apps": "2.1.0", ...pins },
  }));
  put(`${sdk}/package.json`, JSON.stringify({
    name: "@openrig/studio", version: "1.4.0", license: "Apache-2.0", dependencies: { semver: "7.0.0" }, bundleDependencies: ["semver"],
  }));
  put(`${sdk}/LICENSE`, "license fixture\n");
  put(`${sdk}/lib/releases/manifest.mjs`, reader);
  put(`${sdk}/tools/release-artifact.mjs`, ARCHIVE_CHECK);
  put(`${sdk}/tools/start.sh`, "#!/bin/sh\necho start\n", 0o755);
  put(`${sdk}/node_modules/semver/package.json`, JSON.stringify({ name: "semver", version: "7.0.0", bin: { semver: "bin/semver.js" } }));
  put(`${sdk}/node_modules/semver/bin/semver.js`, "#!/usr/bin/env node\n", 0o755);
  // npm links a bundled dependency's bin here at install time; it isn't one of the package's files.
  fs.mkdirSync(path.join(root, sdk, "node_modules/.bin"));
  fs.symlinkSync("../semver/bin/semver.js", path.join(root, sdk, "node_modules/.bin/semver"));
  put(`${apps}/package.json`, JSON.stringify({ name: "@openrig/studio-apps", version: "2.1.0", license: "Apache-2.0" }));
  put(`${apps}/NOTICE`, "notice fixture\n");
  put(`${apps}/apps/notes/app.json`, JSON.stringify({ id: "notes" }));
  put(`${apps}/apps/notes/app/notes.html`, "<p>notes</p>\n");
  put(`${apps}/providers/notes-store/provider.json`, "{}\n");
  // Over 64 KiB, so its archive takes more than one stored gzip block.
  put(`${apps}/apps/notes/app/notes.wasm`, Buffer.alloc(150_000, 7));
  // Longer than a ustar name's 100 bytes, so the header's prefix field carries part of it.
  put(`${apps}/providers/notes-store/${"deep/".repeat(25)}index.mjs`, "export {};\n");
  const inputs = {
    release: { upgradeFrom: [], customerOwned: ["studio.json", "extensions", "project", "data"] },
    sdk: { package: "@openrig/studio", rev: "0123456789abcdef0123456789abcdef01234567" },
    apps: {
      package: "@openrig/studio-apps", rev: "abcdef0", apps: ["notes"],
      requires: { studioSdk: ">=1.0.0 <2.0.0" }, runtime: { openrigCore: ">=1.0.0" },
    },
  };
  edit(inputs);
  put("inputs.json", JSON.stringify(inputs));
  const run = (out) => spawnSync(process.execPath, [SCRIPT, "--out", path.join(root, out), "--core-version", "1.0.0",
    "--inputs", path.join(root, "inputs.json"), "--cli-package", path.join(root, "packages/cli/package.json")], { encoding: "utf8" });
  return { root, sdk: path.join(root, sdk), apps: path.join(root, apps), inputs, run };
}

function built(f, out = "out") {
  const result = f.run(out);
  assert.equal(result.status, 0, result.stderr);
  return path.join(f.root, out);
}

/** Every file under `root` (links are reported, never followed): relative path -> [mode, sha256]. */
function tree(root, skipBin = false) {
  const files = {};
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const file = rel ? `${rel}/${entry.name}` : entry.name, at = path.join(root, file);
      if (skipBin && entry.name === ".bin" && path.posix.basename(rel) === "node_modules") continue;
      if (entry.isDirectory()) walk(file);
      else files[file] = entry.isFile() ? [fs.statSync(at).mode & 0o777, sha256(fs.readFileSync(at))] : ["link"];
    }
  };
  walk("");
  return files;
}

/** The archive's gzip header and every tar header, read back field by field. */
function readArchive(file) {
  const gz = fs.readFileSync(file), tar = zlib.gunzipSync(gz), entries = [];
  const field = (h, at, length) => {
    const bytes = h.subarray(at, at + length), end = bytes.indexOf(0);
    return bytes.subarray(0, end < 0 ? length : end).toString("utf8");
  };
  let at = 0;
  for (; at + 512 <= tar.length; ) {
    const h = tar.subarray(at, at + 512);
    if (h.every((byte) => byte === 0)) break;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : h[i];
    const size = parseInt(field(h, 124, 12), 8), prefix = field(h, 345, 155);
    entries.push({
      path: prefix ? `${prefix}/${field(h, 0, 100)}` : field(h, 0, 100), type: field(h, 156, 1),
      mode: parseInt(field(h, 100, 8), 8), uid: parseInt(field(h, 108, 8), 8), gid: parseInt(field(h, 116, 8), 8),
      mtime: parseInt(field(h, 136, 12), 8), uname: field(h, 265, 32), gname: field(h, 297, 32),
      magic: h.subarray(257, 265).toString("latin1"), linkname: field(h, 157, 100),
      checksumOk: parseInt(field(h, 148, 8), 8) === sum, bytes: tar.subarray(at + 512, at + 512 + size),
    });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return { gz, entries, trailer: tar.subarray(at) };
}

const manifestOf = (file) => fs.readFileSync(file, "utf8").trimEnd().split("\n").map((line) => {
  const [, digest, name] = /^([0-9a-f]{64}) {2}(.+)$/.exec(line);
  return [name, digest];
});

test("two runs over the same packages give byte-identical folders", { skip }, (t) => {
  const f = fixture(t);
  const a = tree(built(f, "a")), b = tree(built(f, "b"));
  assert.ok(Object.keys(a).length > 10);
  assert.deepEqual(a, b);
});

test("each archive holds exactly its package's regular files, in its manifest, with normalized headers", { skip }, (t) => {
  const f = fixture(t), out = built(f), release = JSON.parse(fs.readFileSync(path.join(out, "release.json"), "utf8"));
  for (const [id, source] of [["studioSdk", f.sdk], ["studioApps", f.apps]]) {
    const c = release.components[id], files = tree(source, true);
    const { gz, entries, trailer } = readArchive(path.join(out, c.artifact.file));
    assert.equal(gz[3], 0, "gzip flags: no name, comment or extra field");
    assert.deepEqual([...gz.subarray(4, 8)], [0, 0, 0, 0], "gzip header mtime 0");
    assert.equal(gz[9], 0xff, "gzip header OS byte fixed");
    assert.ok(trailer.length >= 1024 && trailer.every((byte) => byte === 0), "two zero blocks end the archive");
    const paths = entries.map((e) => e.path);
    assert.deepEqual(paths, [...paths].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y))), "entries sorted");
    assert.deepEqual(paths.toSorted(), Object.keys(files).toSorted(), "every package file once, nothing else");
    assert.ok(!paths.some((p) => p.includes(".bin")), "npm's bin links are not package files");
    assert.deepEqual(manifestOf(path.join(out, c.vendorBaseline.file)), entries.map((e) => [e.path, sha256(e.bytes)]));
    for (const e of entries) {
      const expected = { type: "0", uid: 0, gid: 0, mtime: 0, uname: "", gname: "", magic: "ustar\u000000", linkname: "", checksumOk: true };
      assert.deepEqual(Object.fromEntries(Object.keys(expected).map((k) => [k, e[k]])), expected, e.path);
      assert.equal(e.mode, files[e.path][0], `${e.path} keeps its source mode`);
      assert.ok(e.mode === 0o644 || e.mode === 0o755, e.path);
    }
  }
  const modes = Object.fromEntries(readArchive(path.join(out, release.components.studioSdk.artifact.file)).entries.map((e) => [e.path, e.mode]));
  assert.deepEqual([modes["tools/start.sh"], modes["node_modules/semver/bin/semver.js"], modes.LICENSE], [0o755, 0o755, 0o644]);
  assert.ok(readArchive(path.join(out, release.components.studioApps.artifact.file)).entries.some((e) => Buffer.byteLength(e.path) > 100));
  assert.deepEqual(tree(path.join(out, "sdk")), tree(f.sdk, true), "sdk/ is the installed SDK, file for file and mode for mode");
});

// The descriptor locks each archive's sha256, so the archive's bytes must not depend on the build machine's zlib: Node's bundled zlib
// and Homebrew Node's system zlib compressed the same tar differently, and two builds of one release id carried two descriptors.
test("each archive is its tar in stored gzip blocks, read back here with no inflater, so no build machine's zlib changes its bytes", { skip }, (t) => {
  const f = fixture(t), out = built(f), release = JSON.parse(fs.readFileSync(path.join(out, "release.json"), "utf8"));
  for (const id of ["studioSdk", "studioApps"]) {
    const gz = fs.readFileSync(path.join(out, release.components[id].artifact.file));
    assert.deepEqual([...gz.subarray(0, 10)], [0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff], "gzip header: deflate, no flags, mtime 0, no hint, OS unknown");
    const data = [];
    let at = 10, final = false;
    while (!final) {
      assert.equal(gz[at] & 0b110, 0, `${id}: block at ${at} is stored (BTYPE 00), not compressed`);
      final = (gz[at] & 1) === 1;
      const length = gz.readUInt16LE(at + 1);
      assert.equal(gz.readUInt16LE(at + 3), ~length & 0xffff, "NLEN is LEN's complement");
      data.push(gz.subarray(at + 5, at + 5 + length));
      at += 5 + length;
    }
    const tar = Buffer.concat(data);
    assert.equal(gz.length, at + 8, "the trailer follows the last block");
    assert.equal(gz.readUInt32LE(at), zlib.crc32(tar), "CRC-32");
    assert.equal(gz.readUInt32LE(at + 4), tar.length, "ISIZE");
    assert.deepEqual(tar, zlib.gunzipSync(gz), "any gunzip reads the same tar");
  }
});

// Exact key lists and whole-object comparisons: a field the inputs don't give (a hook, a starting config) fails here.
test("release.json carries the packages and inputs, and nothing else", { skip }, (t) => {
  const f = fixture(t), out = built(f);
  const d = JSON.parse(fs.readFileSync(path.join(out, "release.json"), "utf8"));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, "payload.json"), "utf8")),
    { sdkRoot: "sdk", uiEntry: "../../../studio/server/host.mjs", releaseDescriptor: "release.json" });
  assert.deepEqual(Object.keys(d), ["schema", "release", "compatibility", "components", "customerOwned", "migrations"]);
  assert.equal(d.schema, "openrig.release/v0");
  assert.equal(d.release, "1.0.0");
  assert.deepEqual(d.compatibility, { upgradeFrom: [], adoptUnversioned: false });
  assert.deepEqual(d.customerOwned, f.inputs.release.customerOwned);
  assert.deepEqual(d.migrations, []);
  assert.deepEqual(Object.keys(d.components), ["studioSdk", "studioApps"]);
  const locked = (file) => ({ file, sha256: sha256(fs.readFileSync(path.join(out, file))), bytes: fs.statSync(path.join(out, file)).size });
  assert.deepEqual(d.components.studioSdk, {
    name: "@openrig/studio", version: "1.4.0", artifact: locked("openrig-studio-1.4.0.tar.gz"),
    source: { repo: "openrig-studio", rev: f.inputs.sdk.rev }, interfaces: { studioContract: "v1.0" },
    vendorBaseline: { file: "SDK-MANIFEST.sha256", sha256: locked("SDK-MANIFEST.sha256").sha256 }, license: "Apache-2.0",
  });
  assert.deepEqual(d.components.studioApps, {
    name: "@openrig/studio-apps", version: "2.1.0", artifact: locked("openrig-studio-apps-2.1.0.tar.gz"),
    source: { repo: "openrig-studio-apps", rev: f.inputs.apps.rev }, license: "Apache-2.0",
    requires: { studioSdk: ">=1.0.0 <2.0.0", studioContract: "v1.0" },
    vendorBaseline: { file: "MANIFEST.sha256", sha256: locked("MANIFEST.sha256").sha256 },
    apps: ["notes"], runtime: { openrigCore: ">=1.0.0" },
  });
});

for (const [name, setup, refusal] of [
  ["a package that isn't installed", { remove: "node_modules/@openrig/studio-apps" }, /@openrig\/studio-apps isn't installed/],
  ["an installed version other than the pin", { pins: { "@openrig/studio-apps": "2.1.1" } }, /2\.1\.0 is installed, but .* pins 2\.1\.1/],
  ["a pin that is a range", { pins: { "@openrig/studio": "^1.4.0" } }, /must pin @openrig\/studio to an exact version/],
  ["a source revision still a placeholder", { inputs: (i) => { i.sdk.rev = "TODO-the-sdk-source-commit"; } }, /sdk\.rev must be the package's source commit/],
  ["a link inside a package", { link: "node_modules/@openrig/studio-apps/apps/notes/latest.html" }, /latest\.html is a link or special file/],
  ["a listed app the package doesn't carry", { inputs: (i) => { i.apps.apps.push("absent"); } }, /lists app absent/],
  ["the SDK's validator refusing the descriptor", { reader: REFUSING_READER }, /The Studio SDK refused release\.json: release needs an exact version/],
]) {
  test(`refuses ${name}, and writes nothing`, { skip }, (t) => {
    const f = fixture(t, setup);
    if (setup.remove) fs.rmSync(path.join(f.root, setup.remove), { recursive: true });
    if (setup.link) fs.symlinkSync("app/notes.html", path.join(f.root, setup.link));
    const result = f.run("out");
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, refusal);
    assert.deepEqual(fs.readdirSync(f.root).filter((entry) => entry.includes("out")), [], "no folder, staged or final");
  });
}

test("build-package.sh stages Studio after the build stamp and before recording the substance roots", () => {
  const script = fs.readFileSync(new URL("./build-package.sh", import.meta.url), "utf8");
  assert.match(script, /^rm -rf .*"\$CLI_DIR\/studio"$/m);
  const order = ['STAMP_COMMIT="', '"$STUDIO_DIR" "$CLI_DIR/studio"', '"$CLI_DIR/studio/server/ui-commit.txt"',
    'build-studio-release.mjs" --out "$CLI_DIR/daemon/assets/studio" --core-version "$STAMP_SEMVER"',
    'SUBSTANCE_SURFACE_ROOTS+=("studio")', '"$CLI_DIR/daemon/substance-surfaces.json"'].map((s) => script.indexOf(s));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), JSON.stringify(order));
});

test("the installed Studio SDK's own release code accepts the output", { skip }, async (t) => {
  const real = findPackage("@openrig/studio", fileURLToPath(new URL("../packages/cli/", import.meta.url)));
  if (!real || !fs.existsSync(path.join(real, "lib/releases/manifest.mjs"))) return t.skip("@openrig/studio is not installed");
  const f = fixture(t), out = built(f);
  const sdk = await import(pathToFileURL(path.join(real, "lib/releases/manifest.mjs")).href);
  assert.deepEqual(sdk.validateRelease(JSON.parse(fs.readFileSync(path.join(out, "release.json"), "utf8"))), { ok: true, errors: [] });
  const release = sdk.readRelease(path.join(out, "release.json"));
  for (const id of ["studioSdk", "studioApps"]) {
    const c = release.descriptor.components[id], archive = sdk.lockedFile(release, c.artifact).file, baseline = sdk.readBaseline(release, c);
    const check = spawnSync(process.execPath, [path.join(real, "tools/release-artifact.mjs"), archive],
      { input: JSON.stringify({ baseline }), encoding: "utf8" });
    assert.equal(check.status, 0, check.stderr);
    const { files, modes } = JSON.parse(check.stdout);
    assert.deepEqual(files, baseline);
    if (id === "studioSdk") assert.equal(modes["tools/start.sh"], 0o755);
  }
});

// The shipped inputs, not a fixture: Studio first shipped in 0.8.0, and 0.8.1, 0.8.2, 0.8.3 and 0.8.4 are published too, so a later release keeps
// each as a supported upgrade source. Without one the packaged SDK's planRelease refuses that workspace ("No supported upgrade edge from 0.8.0").
test("the shipped release inputs keep the upgrade edges from 0.8.0, 0.8.1, 0.8.2, 0.8.3 and 0.8.4, the published Studio releases", () => {
  const inputs = JSON.parse(fs.readFileSync(new URL("./studio-release-inputs.json", import.meta.url), "utf8"));
  assert.ok(Array.isArray(inputs.release.upgradeFrom), "upgradeFrom is a list");
  for (const from of ["0.8.0", "0.8.1", "0.8.2", "0.8.3", "0.8.4"]) {
    assert.ok(inputs.release.upgradeFrom.includes(from), `upgradeFrom ${JSON.stringify(inputs.release.upgradeFrom)} must name ${from}`);
  }
});
