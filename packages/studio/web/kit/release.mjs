// Writes the kit's release manifest from its files: release.json (name, version from VERSION, and every file's sha256) and SHA256SUMS
// (the same digests, for `shasum -a 256 -c`). Run `node web/kit/release.mjs` after build.mjs, and bump VERSION and CHANGELOG.md for a
// release. Consumers pin a version with pin.mjs; their tests check their copy against the release.json they carry.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

export const KIT = path.dirname(fileURLToPath(import.meta.url));
const SKIP = new Set(["release.json", "SHA256SUMS", "README.md"]);   // README.md is this repo's page about the kit, not part of a release
const walk = (dir, at = "") => fs.readdirSync(path.join(dir, at), { withFileTypes: true })
  .flatMap((e) => e.isDirectory() ? walk(dir, path.posix.join(at, e.name)) : [path.posix.join(at, e.name)]).sort();
export const sha256 = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

/** The release manifest for the kit folder `dir`: { name, version, files: { path: sha256 } }. */
export function manifest(dir = KIT) {
  const version = fs.readFileSync(path.join(dir, "VERSION"), "utf8").trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`VERSION must be x.y.z, not ${JSON.stringify(version)}`);
  const files = Object.fromEntries(walk(dir).filter((f) => !SKIP.has(f)).map((f) => [f, sha256(path.join(dir, f))]));
  return { name: "openrig-ui-kit", version, files };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  const m = manifest();
  fs.writeFileSync(path.join(KIT, "release.json"), JSON.stringify(m, null, 2) + "\n");
  fs.writeFileSync(path.join(KIT, "SHA256SUMS"), Object.entries(m.files).map(([f, h]) => `${h}  ${f}`).join("\n") + "\n");
  console.log(`kit: release ${m.version}, ${Object.keys(m.files).length} files`);
}
