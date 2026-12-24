#!/usr/bin/env node
// Studio's release folder for the CLI package, made at package time from the exact-pinned public npm packages @openrig/studio
// (the SDK) and @openrig/studio-apps (the apps), so the repository holds no prebuilt payload:
//
//   build-studio-release.mjs --out <dir> --core-version <x.y.z> [--inputs <json>] [--cli-package <package.json>]
//
// It writes:
//   payload.json   where Core finds the SDK, the UI and the descriptor (daemon studio-startup.ts, packagedStudio)
//   sdk/           the installed SDK package, which Core runs tools/studio-release.mjs from
//   openrig-studio-<v>.tar.gz + SDK-MANIFEST.sha256, openrig-studio-apps-<v>.tar.gz + MANIFEST.sha256
//   release.json   the openrig.release/v0 descriptor (the SDK's contract/release.md)
//
// The archives hold regular files only, sorted, owned by 0 with no names, dated 0, in stored (uncompressed) gzip blocks, so the same
// packages give the same bytes on any build machine.
// The SDK's own release code then reads the folder back: its descriptor validator, its digest checks and its archive check.
// Any refusal stops the build, and --out is only created once everything has passed.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const USAGE = "build-studio-release.mjs --out <dir> --core-version <x.y.z> [--inputs <json>] [--cli-package <package.json>]";
// semver.org's exact-version pattern: a pin or a release id, never a range.
const EXACT = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
const REV = /^[0-9a-f]{7,40}$/;
const STUDIO_CONTRACT = "v1.0";
// Core resolves these against this folder: <cli>/daemon/assets/studio, so the UI is <cli>/studio/server/host.mjs.
const PAYLOAD = { sdkRoot: "sdk", uiEntry: "../../../studio/server/host.mjs", releaseDescriptor: "release.json" };

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const fail = (message) => { throw new Error(message); };
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const byPath = (a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));

/** The installed package `name` as Node finds it from `from`: the nearest node_modules/<name> going up. */
export function findPackage(name, from) {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    const root = path.join(dir, "node_modules", name);
    if (fs.existsSync(path.join(root, "package.json"))) return root;
    if (path.dirname(dir) === dir) return null;
  }
}

/** Every regular file of an installed package, sorted by path, its mode 0755 when the owner may run it and 0644 otherwise.
 *  npm links bundled dependencies' bins into node_modules/.bin at install time; those links aren't the package's files and are
 *  left out. Any other link or special file stops the build: the SDK's installer refuses one in an archive. Nothing is followed,
 *  so no path leaves the package. */
function packageFiles(root, name) {
  const files = [];
  const walk = (rel) => {
    for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const file = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.name === ".bin" && path.posix.basename(rel) === "node_modules") continue;
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) {
        // eslint-disable-next-line no-control-regex -- the SDK refuses these in a release path
        if (/[\\\x00-\x1f\x7f]/.test(file)) fail(`${name}: ${JSON.stringify(file)} has a character a release path can't hold.`);
        const at = path.join(root, file);
        files.push({ path: file, mode: fs.lstatSync(at).mode & 0o100 ? 0o755 : 0o644, bytes: fs.readFileSync(at) });
      } else fail(`${name}: ${file} is a link or special file; a Studio release holds regular files only.`);
    }
  };
  walk("");
  return files.sort(byPath);
}

function installedPackage(name, cliPackage) {
  const cli = readJson(cliPackage), pin = cli.dependencies?.[name] ?? cli.devDependencies?.[name];
  if (typeof pin !== "string" || !EXACT.test(pin)) {
    fail(`${cliPackage} must pin ${name} to an exact version (x.y.z); it has ${JSON.stringify(pin ?? null)}.`);
  }
  const root = findPackage(name, path.dirname(cliPackage));
  if (!root) fail(`${name} isn't installed in node_modules; install the repository's dependencies first.`);
  if (fs.lstatSync(root).isSymbolicLink()) fail(`${root} is a link to a checkout, not the ${name} package installed from the registry.`);
  const manifest = readJson(path.join(root, "package.json"));
  if (manifest.name !== name) fail(`${root}/package.json names ${JSON.stringify(manifest.name)}, not ${name}.`);
  if (manifest.version !== pin) fail(`${name} ${manifest.version} is installed, but ${cliPackage} pins ${pin}; reinstall the dependencies.`);
  if (typeof manifest.license !== "string" || !manifest.license) fail(`${name} ${pin} names no license in its package.json.`);
  return { root, manifest, files: packageFiles(root, name) };
}

const octal = (value, width) => value.toString(8).padStart(width - 1, "0") + "\0";

/** ustar keeps a long path as prefix + "/" + name (155 and 100 bytes); split at the first "/" that fits, as Python's tarfile does. */
function ustarName(file) {
  if (Buffer.byteLength(file) <= 100) return ["", file];
  const parts = file.split("/");
  for (let i = 1; i < parts.length; i++) {
    const prefix = parts.slice(0, i).join("/"), name = parts.slice(i).join("/");
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(name) <= 100) return [prefix, name];
  }
  return fail(`${file} is too long for a tar header.`);
}

/** A ustar archive of sorted regular files in stored gzip: owner and group 0 with no names, time 0, the given 0644/0755 mode. */
function tarGz(files) {
  const blocks = [];
  for (const file of files) {
    if (file.bytes.length >= 8 ** 11) fail(`${file.path} is too large for a tar header.`);
    const header = Buffer.alloc(512), [prefix, name] = ustarName(file.path);
    header.write(name, 0, 100, "utf8");
    header.write(octal(file.mode, 8), 100, "ascii");
    header.write(octal(0, 8), 108, "ascii"); // uid
    header.write(octal(0, 8), 116, "ascii"); // gid
    header.write(octal(file.bytes.length, 12), 124, "ascii");
    header.write(octal(0, 12), 136, "ascii"); // mtime
    header.write("        ", 148, "ascii"); // checksum, counted as spaces
    header.write("0", 156, "ascii"); // regular file
    header.write("ustar\0" + "00", 257, "ascii");
    header.write(octal(0, 8), 329, "ascii"); // devmajor
    header.write(octal(0, 8), 337, "ascii"); // devminor
    header.write(prefix, 345, 155, "utf8");
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(octal(sum, 7) + " ", 148, "ascii");
    blocks.push(header, file.bytes, Buffer.alloc((512 - (file.bytes.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipStored(Buffer.concat(blocks));
}

const STORED_MAX = 0xffff;

/** A gzip member (RFC 1952) holding `data` in stored deflate blocks (RFC 1951, BTYPE 00), so its bytes follow from `data` alone. A
 *  compressing zlib doesn't give that: Node's bundled zlib and a system one (Homebrew's Node) compress the same tar to different bytes,
 *  and the descriptor, which locks each archive's sha256, then differed between builds of one release id. npm pack compresses the
 *  package around these archives. Header: no name or flags, mtime 0, no compression hint, OS "unknown". */
function gzipStored(data) {
  const parts = [Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff])];
  for (let at = 0; at < data.length; at += STORED_MAX) {
    const chunk = data.subarray(at, at + STORED_MAX), head = Buffer.alloc(5);
    head[0] = at + STORED_MAX >= data.length ? 1 : 0; // BFINAL on the last block, BTYPE 00
    head.writeUInt16LE(chunk.length, 1);
    head.writeUInt16LE(~chunk.length & 0xffff, 3);
    parts.push(head, chunk);
  }
  const trailer = Buffer.alloc(8);
  trailer.writeUInt32LE(zlib.crc32(data), 0);
  trailer.writeUInt32LE(data.length % 2 ** 32, 4);
  return Buffer.concat([...parts, trailer]);
}

function component(pkg, archiveName, baselineName) {
  const baseline = Buffer.from(pkg.files.map((file) => `${sha256(file.bytes)}  ${file.path}\n`).join(""));
  const archive = tarGz(pkg.files);
  return {
    writes: [[archiveName, archive], [baselineName, baseline]],
    artifact: { file: archiveName, sha256: sha256(archive), bytes: archive.length },
    vendorBaseline: { file: baselineName, sha256: sha256(baseline) },
  };
}

/** The SDK's own archive check, the same one every install runs: tools/release-artifact.mjs with one archive argument and the
 *  baseline on stdin, verifying only. It runs on this Node, so the build needs no Python. */
function checkArchive(sdkRoot, archive, baseline) {
  const tool = path.join(sdkRoot, "tools/release-artifact.mjs");
  if (!fs.existsSync(tool)) fail(`The pinned Studio SDK has no tools/release-artifact.mjs to check ${path.basename(archive)} with; pin a version that has it.`);
  const run = spawnSync(process.execPath, [tool, archive], {
    input: JSON.stringify({ baseline }), encoding: "utf8", timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error || run.status !== 0) {
    fail(`The Studio SDK's archive check refused ${path.basename(archive)}: ${(run.stderr || run.error?.message || "").trim()}`);
  }
}

/** Builds the folder at `out` (which must not exist yet, or be empty) and returns its descriptor. */
export async function buildStudioRelease({
  out, coreVersion, inputs: inputsFile = path.join(HERE, "studio-release-inputs.json"),
  cliPackage = path.join(HERE, "..", "packages/cli/package.json"), log = console.log,
}) {
  if (!out) fail(`--out is required. Usage: ${USAGE}`);
  if (typeof coreVersion !== "string" || !EXACT.test(coreVersion)) {
    fail(`--core-version must be an exact version (x.y.z); got ${JSON.stringify(coreVersion ?? null)}.`);
  }
  const inputs = readJson(inputsFile);
  for (const key of ["sdk", "apps"]) {
    const rev = inputs[key]?.rev;
    if (typeof rev !== "string" || !REV.test(rev)) {
      fail(`${inputsFile}: ${key}.rev must be the package's source commit, 7-40 lowercase hex; it is ${JSON.stringify(rev ?? null)}.`);
    }
  }
  const listed = inputs.apps.apps;
  if (!Array.isArray(listed) || listed.some((id) => typeof id !== "string" || !id)) fail(`${inputsFile}: apps.apps must list app ids.`);
  if (typeof inputs.apps.requires?.studioSdk !== "string") fail(`${inputsFile}: apps.requires.studioSdk must give the SDK versions the apps support.`);

  const sdk = installedPackage(inputs.sdk.package, path.resolve(cliPackage));
  const apps = installedPackage(inputs.apps.package, path.resolve(cliPackage));
  const has = (pkg, file) => pkg.files.some((f) => f.path === file);
  // Core runs the SDK's release tool from sdk/, which imports its bundled dependencies from sdk/node_modules.
  const bundled = sdk.manifest.bundleDependencies ?? sdk.manifest.bundledDependencies;
  for (const dep of bundled === true ? Object.keys(sdk.manifest.dependencies ?? {}) : Array.isArray(bundled) ? bundled : []) {
    if (!has(sdk, `node_modules/${dep}/package.json`)) fail(`${sdk.manifest.name} is installed without its bundled ${dep}.`);
  }
  for (const id of listed) {
    if (!has(apps, `apps/${id}/app.json`)) fail(`${inputsFile} lists app ${id}, but ${apps.manifest.name} ${apps.manifest.version} has no apps/${id}/app.json.`);
  }

  const sdkPart = component(sdk, `openrig-studio-${sdk.manifest.version}.tar.gz`, "SDK-MANIFEST.sha256");
  const appsPart = component(apps, `openrig-studio-apps-${apps.manifest.version}.tar.gz`, "MANIFEST.sha256");
  const descriptor = {
    schema: "openrig.release/v0",
    release: coreVersion,
    compatibility: { upgradeFrom: inputs.release.upgradeFrom, adoptUnversioned: false },
    components: {
      studioSdk: {
        name: sdk.manifest.name, version: sdk.manifest.version, artifact: sdkPart.artifact,
        source: { repo: "openrig-studio", rev: inputs.sdk.rev }, interfaces: { studioContract: STUDIO_CONTRACT },
        vendorBaseline: sdkPart.vendorBaseline, license: sdk.manifest.license,
      },
      studioApps: {
        name: apps.manifest.name, version: apps.manifest.version, artifact: appsPart.artifact,
        source: { repo: "openrig-studio-apps", rev: inputs.apps.rev }, license: apps.manifest.license,
        requires: { studioSdk: inputs.apps.requires.studioSdk, studioContract: STUDIO_CONTRACT },
        vendorBaseline: appsPart.vendorBaseline, apps: listed, runtime: inputs.apps.runtime,
      },
    },
    customerOwned: inputs.release.customerOwned,
    migrations: [],
  };

  const target = path.resolve(out);
  if (fs.existsSync(target) && fs.readdirSync(target).length) fail(`${target} already has files; the build writes a fresh folder.`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const stage = fs.mkdtempSync(path.join(path.dirname(target), `.${path.basename(target)}-`));
  try {
    const write = (file, bytes, mode = 0o644) => {
      const at = path.join(stage, file);
      fs.mkdirSync(path.dirname(at), { recursive: true });
      fs.writeFileSync(at, bytes);
      fs.chmodSync(at, mode);
    };
    for (const file of sdk.files) write(path.join("sdk", file.path), file.bytes, file.mode);
    for (const [file, bytes] of [...sdkPart.writes, ...appsPart.writes]) write(file, bytes);
    write("release.json", JSON.stringify(descriptor, null, 2) + "\n");
    write("payload.json", JSON.stringify(PAYLOAD, null, 2) + "\n");

    // Read it back the way an install does: the SDK's validator (readRelease runs validateRelease), the locked digests and
    // lengths, the baselines, and the archive check.
    const api = await import(pathToFileURL(path.join(sdk.root, "lib/releases/manifest.mjs")).href);
    for (const fn of ["readRelease", "lockedFile", "readBaseline"]) {
      if (typeof api[fn] !== "function") fail(`${sdk.manifest.name} ${sdk.manifest.version} has no ${fn} in lib/releases/manifest.mjs to check the release with.`);
    }
    let release;
    try { release = api.readRelease(path.join(stage, "release.json")); }
    catch (error) { fail(`The Studio SDK refused release.json: ${error.message}`); }
    for (const id of ["studioSdk", "studioApps"]) {
      const c = release.descriptor.components[id];
      checkArchive(sdk.root, api.lockedFile(release, c.artifact).file, api.readBaseline(release, c));
    }

    fs.chmodSync(stage, 0o755);
    if (fs.existsSync(target)) fs.rmdirSync(target);
    fs.renameSync(stage, target);
    log(`Studio release ${coreVersion}: ${sdk.manifest.name} ${sdk.manifest.version} (${sdk.files.length} files), `
      + `${apps.manifest.name} ${apps.manifest.version} (${apps.files.length} files), checked by the Studio SDK`);
    return descriptor;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

function parseArguments(argv) {
  const names = { "--out": "out", "--core-version": "coreVersion", "--inputs": "inputs", "--cli-package": "cliPackage" };
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = names[argv[i]];
    if (!key || argv[i + 1] === undefined || Object.hasOwn(options, key)) fail(`Unknown, repeated or empty argument ${argv[i]}. Usage: ${USAGE}`);
    options[key] = argv[i + 1];
  }
  return options;
}

let invokedDirectly = false;
try { invokedDirectly = Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
catch { /* imported without an existing entry file */ }
if (invokedDirectly) {
  try { await buildStudioRelease(parseArguments(process.argv.slice(2))); }
  catch (error) { console.error(`build-studio-release: ${error.message}`); process.exitCode = 1; }
}
