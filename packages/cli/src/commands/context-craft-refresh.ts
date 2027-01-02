import { Command } from "commander";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import type { DaemonClient } from "../client.js";
import { ConfigStore } from "../config-store.js";
import { buildBackupPath } from "../destroy-helpers.js";
import { resolveLibrarySpec } from "./specs.js";

type Bytes = { sha256: string; bytes: number; base64: string; text: string | null };
type CraftFile = { path: string; source: string; current: Bytes | null; chosen: Bytes; state: "same" | "different" | "missing" };
type CraftPreview = { topologyRoot: string; specRoot: string; files: CraftFile[] };

function segment(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) throw new Error("A single rig or seat folder name is required.");
  return value;
}

function startingFolder(folder: string, label: string): string {
  try {
    const root = fs.realpathSync(folder);
    if (!fs.statSync(root).isDirectory()) throw new Error(`${label} must be a folder: ${folder}`);
    return root;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`${label} does not exist: ${folder}. Nothing changed.`);
    throw error;
  }
}

/** Starting folders are canonical; refuse links from each file back to its own root, including that root. */
function noLinks(file: string, root: string): void {
  for (let at = resolve(file); ; at = dirname(at)) {
    const stat = fs.lstatSync(at, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw new Error(`Craft refresh refuses symlinks: ${at}`);
    if (at === root) return;
    if (at === dirname(at)) throw new Error(`Craft path is outside its starting folder: ${file}`);
  }
}

function read(file: string, root: string, singleLink = true): Bytes | null {
  noLinks(file, root);
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || (singleLink && stat.nlink !== 1)) throw new Error(`Craft refresh requires a regular${singleLink ? ", single-link" : ""} file: ${file}`);
  const data = fs.readFileSync(file), text = data.toString("utf8");
  return { sha256: createHash("sha256").update(data).digest("hex"), bytes: data.length,
    base64: data.toString("base64"), text: Buffer.from(text, "utf8").equals(data) ? text : null };
}

/** The shipped installer's instance/rig/seat layout, limited to craft files; never enumerate earned destination files. */
export function previewCraft(specDir: string, topologyRoot: string, rig: string): CraftPreview {
  segment(rig);
  const root = startingFolder(topologyRoot, "Topology root"), specRoot = startingFolder(specDir, "Chosen spec folder");
  const source = join(specRoot, "topology");
  const files: CraftFile[] = [];
  const add = (from: string, to: string) => {
    const chosen = read(from, specRoot, false);
    if (!chosen) return;
    const current = read(to, root);
    files.push({ path: to, source: from, current, chosen,
      state: !current ? "missing" : current.sha256 === chosen.sha256 ? "same" : "different" });
  };
  add(join(source, "instance", "CRAFT.md"), join(root, "CRAFT.md"));
  for (const name of ["CRAFT.md", "ORCHESTRATION-CRAFT.md"]) add(join(source, "rig", name), join(root, "rigs", rig, name));
  const seats = join(source, "seats");
  noLinks(seats, specRoot);
  const stat = fs.lstatSync(seats, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw new Error(`Expected a shipped seats directory: ${seats}`);
  if (stat) for (const seat of fs.readdirSync(seats).sort()) {
    const from = join(seats, seat);
    noLinks(from, specRoot);
    if (!fs.lstatSync(from).isDirectory()) continue;
    segment(seat);
    add(join(from, "CRAFT.md"), join(root, "rigs", rig, "seats", seat, "CRAFT.md"));
  }
  return { topologyRoot: root, specRoot, files };
}

export function replaceCraft(preview: CraftPreview, selected: string, expectedCurrent: string, expectedDefault: string) {
  const file = selected.split(/[/\\]/).includes("..") ? undefined : preview.files.find(candidate => candidate.path === resolve(selected));
  if (!file) throw new Error("Select one exact shipped craft destination from the preview.");
  if (!/^[a-f0-9]{64}$/.test(expectedCurrent) || !/^[a-f0-9]{64}$/.test(expectedDefault)) throw new Error("Both SHA-256 values from the preview are required.");
  const unchanged = () => {
    const current = read(file.path, preview.topologyRoot), chosen = read(file.source, preview.specRoot, false);
    if (!current || !chosen || current.sha256 !== expectedCurrent || chosen.sha256 !== expectedDefault)
      throw new Error("Craft bytes changed or disappeared since the preview; preview again. Nothing was replaced.");
    return { current, chosen };
  };
  const { current, chosen } = unchanged();
  if (chosen.text === null) throw new Error("The chosen shipped craft file is not UTF-8 text; nothing was replaced.");
  if (current.sha256 === chosen.sha256) return { path: file.path, state: "same", backup: null };
  const owner = fs.lstatSync(file.path);
  if (process.getuid && owner.uid !== process.getuid()) throw new Error("The craft file belongs to another user; nothing changed.");
  const backup = buildBackupPath(file.path, path => fs.lstatSync(path, { throwIfNoEntry: false }) !== undefined) + `.${randomUUID()}`, temporary = `${backup}.tmp`, restoration = `${backup}.restore.tmp`;
  const recovery = `Original retained at ${backup}; target: ${file.path}. To restore, preserve any newer target, then move the original back.`;
  const staged = new Set<string>();
  let moved = false, warning = "", failure: unknown, outcome = "Cannot move the craft file; nothing changed";
  const write = (to: string, data: string | Buffer, metadata: fs.Stats) => {
    const fd = fs.openSync(to, "wx", 0o600); if (to === temporary || to === restoration) staged.add(to);
    let error: unknown;
    try { fs.writeFileSync(fd, data); if (process.getuid) fs.fchownSync(fd, metadata.uid, metadata.gid); fs.fchmodSync(fd, metadata.mode & 0o777); }
    catch (caught) { error = caught; }
    try { fs.closeSync(fd); } catch (caught) { error ??= caught; }
    if (error) throw error;
  };
  const publish = (from: string, to: string, restore = false) => {
    if (fs.lstatSync(from).isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(from), to); return true; }
    if (!fs.lstatSync(from).isFile()) throw new Error(`Craft publication requires an ordinary file: ${from}`);
    if (restore) {
      write(restoration, fs.readFileSync(from), fs.lstatSync(from));
      from = restoration;
    }
    try { fs.linkSync(from, to); return true; }
    catch (error) {
      if (!["ENOSYS", "ENOTSUP", "EOPNOTSUPP", "EXDEV", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    write(to, fs.readFileSync(from), fs.lstatSync(from)); return false;
  };
  try {
    noLinks(file.path, preview.topologyRoot);
    fs.renameSync(file.path, backup); moved = true;
    if (read(backup, preview.topologyRoot)?.sha256 !== current.sha256) throw new Error("The moved craft file changed; replacement refused.");
    const saved = fs.lstatSync(backup);
    if (process.getuid && saved.uid !== process.getuid()) throw new Error("The moved craft file belongs to another user.");
    if (read(file.source, preview.specRoot, false)?.sha256 !== chosen.sha256) throw new Error("Chosen craft bytes changed after backup.");
    write(temporary, chosen.text, saved);
    noLinks(file.path, preview.topologyRoot);
    const linked = publish(temporary, file.path);
    if (fs.lstatSync(file.path).nlink !== (linked ? 2 : 1) || read(file.path, preview.topologyRoot, false)?.sha256 !== chosen.sha256)
      throw new Error("Replacement readback did not match the selected bytes or link count.");
  } catch (error) {
    failure = error instanceof Error ? error : new Error(String(error));
    if (moved) {
      outcome = `Craft replacement refused; both paths need inspection. ${recovery}`;
      try { publish(backup, file.path, true); outcome = `Original restored; replacement refused; ${recovery}`; }
      catch { /* Both paths remain for inspection. */ }
    }
  }
  for (const path of staged) try { fs.unlinkSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") warning += ` Staged craft text remains at ${path}: ${(error as Error).message}. Remove it before the next preview.`; }
  if (failure) throw new Error(`${outcome}. ${failure instanceof Error ? failure.message : String(failure)}${warning}`);
  return { path: file.path, state: "replaced", backup, recovery: recovery + warning };
}

function show(preview: CraftPreview): void {
  if (!preview.files.length) console.log("No shipped craft files were found in the selected built-in spec; nothing changed.");
  for (const file of preview.files) {
    const summary = file.state === "different"
      ? "Different: it may be older or edited; OpenRig cannot tell without an earlier baseline."
      : file.state === "same" ? "Same as the installed default." : "Missing: there is no current file to replace.";
    console.log(`${summary} ${file.path}`);
    for (const [label, bytes] of [["Current", file.current], ["Chosen", file.chosen]] as const) {
      console.log(`${label}: ${bytes ? `${bytes.bytes} bytes; SHA-256 ${bytes.sha256}` : "absent"}`);
      if (bytes) console.log(`${label} exact bytes (base64): ${bytes.base64}\n${label} text (JSON-escaped): ${JSON.stringify(bytes.text)}`);
    }
  }
}

export function addCraftRefreshCommand(parent: Command, getClient: () => Promise<DaemonClient>): void {
  parent.command("craft-refresh")
    .description("Preview shipped craft files; replace one explicitly selected file with a verified backup")
    .requiredOption("--rig <rig>", "Rig name below topology.root")
    .requiredOption("--spec <name-or-id>", "Explicit installed built-in rig spec to compare")
    .option("--replace <path>", "One exact destination from the preview, never a directory")
    .option("--expect-current <sha256>", "Current bytes shown by the preview")
    .option("--expect-default <sha256>", "Chosen default bytes shown by the preview")
    .option("--json", "Exact preview and replacement receipt as JSON")
    .action(async (opts: { rig: string; spec: string; replace?: string; expectCurrent?: string; expectDefault?: string; json?: boolean }) => {
      if ((opts.replace !== undefined || opts.expectCurrent !== undefined || opts.expectDefault !== undefined)
        && (!opts.replace || !opts.expectCurrent || !opts.expectDefault))
        throw new Error("Replacement requires --replace, --expect-current and --expect-default together, all non-empty.");
      const client = await getClient();
      if (!(await client.isLocalInstance())) throw new Error("Craft refresh could not confirm the selected daemon as this home's own daemon. Run it on the daemon host.");
      const spec = await resolveLibrarySpec(client, opts.spec, { kind: "rig" });
      if (spec.sourceType !== "builtin") throw new Error("Select an installed built-in rig spec; custom specs are not shipped defaults.");
      const preview = previewCraft(dirname(spec.sourcePath), String(new ConfigStore().resolveWithSource("topology.root").value), opts.rig);
      if (!opts.json) { show(preview); console.log(`Chosen spec: ${spec.id}, version ${spec.version}, ${spec.sourcePath}`); }
      let replacement: ReturnType<typeof replaceCraft> | undefined;
      if (opts.replace && opts.expectCurrent && opts.expectDefault) {
        replacement = replaceCraft(preview, opts.replace, opts.expectCurrent, opts.expectDefault);
      }
      if (opts.json) console.log(JSON.stringify({ spec: { id: spec.id, version: spec.version, path: spec.sourcePath }, ...preview, ...(replacement ? { replacement } : {}) }, null, 2));
      else if (replacement) console.log(replacement.recovery ?? "The selected file already matches; nothing changed.");
    });
}
