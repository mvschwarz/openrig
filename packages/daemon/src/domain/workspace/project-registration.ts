import fs from "node:fs";
import nodePath from "node:path";
import { Document, isMap, isScalar, isSeq, parse as parseYaml, parseDocument, type YAMLMap, type YAMLSeq } from "yaml";
import { projectManifestId } from "../bundle-carried-project.js";

/**
 * Registers a bundle's project in the workspace catalog and records which rig
 * works in it, before that rig's first turn.
 *
 * The record is an optional `rigs` list on the catalog entry:
 *   projects: [{ id, root, rigs: [<rig name>] }]
 * `rig context work-install` reads it to resolve a seat's project from its rig.
 * The entry names a catalog id and a root; nothing else stores the path.
 *
 * Rules (agreed with the work-install selection order):
 * 1. The catalog is found through workspace.catalog_path, never a literal.
 * 2. An existing catalog is never rewritten: every byte already there stays.
 *    A new entry is appended as text in the file's own indentation and line
 *    endings, and a rig joins an entry by a one-line edit of its `rigs: [...]`.
 *    Each edit is checked by re-parsing. When neither applies (for example a
 *    flow-style list), nothing is written and the result gives the exact line
 *    to add. Only a catalog created from scratch is written whole.
 * 3. An entry with the same id and the same canonical root is the same
 *    project: the rig name is added once, so reinstalling changes nothing.
 * 4. If the id is taken by another root, the root is registered under another
 *    id, or the rig is already listed under another project, nothing is
 *    written for that part. The result says so, with the fix; it is reported,
 *    never thrown.
 */

export interface ProjectRegistrationInput {
  /** Extracted project folder from the bundle (holds project.yaml). */
  bundleProjectDir: string;
  projectId: string;
  rigName: string;
  /** workspace.projects_root: the project folder is materialized at <projectsRoot>/<id>. */
  projectsRoot: string;
  /** workspace.root: a catalog written from scratch keeps it as the default project. */
  workspaceRoot: string;
  /** workspace.catalog_path. */
  catalogPath: string;
}

export interface ProjectRegistrationResult {
  /** registered: entry added; associated: rig added to an existing entry; already_registered: nothing to change; conflict: nothing written for the catalog part. */
  status: "registered" | "associated" | "already_registered" | "conflict";
  projectId: string;
  projectRoot: string;
  catalogPath: string;
  /** Absent for registerExistingProject with no --rig: no rig association was requested. */
  rigName?: string;
  /** The project folder already existed with different files; it was kept unchanged. */
  projectFolderKept?: boolean;
  detail?: string;
  /** Read-only preflight preview; no folder or catalog was written. */
  planned?: true;
}

const CATALOG_HEADER = "schema: openrig.workspace/v0alpha1\n";

/** Replace the catalog in one step: a reader sees the old file or the new one, never a partial write. */
function writeCatalog(catalogPath: string, text: string): void {
  // Replace the file a symlinked catalog points at, so the link survives.
  const target = fs.existsSync(catalogPath) ? fs.realpathSync(catalogPath) : catalogPath;
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(temp, text);
    // Keep an existing catalog's permission bits (ownership is the writing user's, as with any edit).
    if (fs.existsSync(target)) fs.chmodSync(temp, fs.statSync(target).mode & 0o7777);
    fs.renameSync(temp, target);
  } catch (err) {
    try { fs.rmSync(temp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

/** The real path, or, for a folder not created yet, its real parent plus its name. */
function canonical(p: string): string {
  try { return fs.realpathSync(p); } catch { /* not created yet */ }
  try { return nodePath.join(fs.realpathSync(nodePath.dirname(p)), nodePath.basename(p)); } catch { return nodePath.resolve(p); }
}

function listFiles(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(nodePath.join(dir, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

/** Copy the bundle's project folder into place unless something is already there. Returns true when an existing, different folder was kept. */
function materializeProjectFolder(source: string, target: string): boolean {
  if (!fs.existsSync(target)) {
    fs.mkdirSync(nodePath.dirname(target), { recursive: true });
    fs.cpSync(source, target, { recursive: true });
    return false;
  }
  const identical = listFiles(source).every((rel) => {
    const installed = nodePath.join(target, rel);
    return fs.existsSync(installed) && fs.readFileSync(installed).equals(fs.readFileSync(nodePath.join(source, rel)));
  });
  return !identical;
}

/**
 * A YAML scalar for a string value: plain only when it is a simple name or path that YAML reads back as
 * the same string (so not `false`, `null`, `123` and the like); otherwise double-quoted.
 */
function scalar(value: string): string {
  const simple = /^[A-Za-z0-9_/][A-Za-z0-9._/-]*$|^\.{1,2}(\/[A-Za-z0-9._/-]*)?$/.test(value);
  return simple && parseYaml(value) === value ? value : JSON.stringify(value);
}

/**
 * Append one entry to a block-style `projects:` list as text, matching the
 * file's indentation and line endings, so nothing already there changes.
 * Returns null when `projects:` is not the last top-level key in block style,
 * or when re-parsing does not give exactly the old list plus the new entry.
 */
function appendEntryText(source: string, entry: { id: string; root: string; rigs: string[] }): string | null {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => /^projects:\s*(#.*)?$/.test(line));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  if (rest.some((line) => /^[^\s#]/.test(line))) return null;
  const firstItem = rest.map((line) => /^(\s*)-(\s+)\S/.exec(line)).find((m): m is RegExpExecArray => m !== null);
  if (!firstItem) return null;
  const dash = firstItem[1]!;
  const gap = firstItem[2]!;
  const inner = " ".repeat(dash.length + 1 + gap.length);
  // No rigs: line at all when the caller has no rig to associate (registerExistingProject
  // without --rig) — an empty `rigs: []` would be a different, wrong statement (a rig
  // association that was explicitly cleared, not simply never asked for).
  const text = [
    `${dash}-${gap}id: ${scalar(entry.id)}`,
    `${inner}root: ${scalar(entry.root)}`,
    ...(entry.rigs.length > 0 ? [`${inner}rigs: [${entry.rigs.map(scalar).join(", ")}]`] : []),
  ].join(eol) + eol;
  const appended = (/\r?\n$/.test(source) ? source : source + eol) + text;
  const before = (parseDocument(source).toJS() as { projects?: unknown[] } | null)?.projects;
  const after = parseDocument(appended);
  if (!Array.isArray(before) || after.errors.length > 0) return null;
  const afterProjects = (after.toJS() as { projects?: unknown[] } | null)?.projects;
  const expected: Record<string, unknown> = { id: entry.id, root: entry.root };
  if (entry.rigs.length > 0) expected["rigs"] = entry.rigs;
  return JSON.stringify(afterProjects) === JSON.stringify([...before, expected]) ? appended : null;
}

/**
 * Add a rig to an entry's one-line `rigs: [...]` list as a text edit. Returns
 * null when the entry has no such line, or when re-parsing does not give the
 * old catalog with only that rig added.
 */
function addRigText(source: string, doc: Document, target: YAMLMap, rigName: string): string | null {
  const rigs = target.get("rigs");
  if (target.flow) return null;
  const edited = rigs === undefined
    ? insertRigsLine(source, target, rigName)
    : isSeq(rigs) && rigs.flow && rigs.range ? appendToRigsFlow(source, rigs, rigName) : null;
  if (edited === null) return null;
  const index = (doc.get("projects") as YAMLSeq).items.indexOf(target);
  const before = (doc.toJS() as { projects: Array<Record<string, unknown>> }).projects;
  const after = parseDocument(edited);
  if (!Array.isArray(before) || after.errors.length > 0) return null;
  const expected = before.map((p, i) => (i === index ? { ...p, rigs: [...((p["rigs"] as unknown[]) ?? []), rigName] } : p));
  return JSON.stringify((after.toJS() as { projects?: unknown[] }).projects) === JSON.stringify(expected) ? edited : null;
}

function appendToRigsFlow(source: string, rigs: YAMLSeq, rigName: string): string | null {
  const range = rigs.range;
  if (!range) return null;
  const [start, end] = range;
  const inside = source.slice(start + 1, end - 1);
  if (/[\r\n]/.test(inside)) return null;
  return source.slice(0, start + 1) + (inside.trim() ? inside.trimEnd() + ", " : "") + scalar(rigName) + source.slice(end - 1);
}

// No rigs: key on this block-style entry at all - append one as a new line at the entry's own
// indent, right after its last existing key, rather than refusing (the documented register, then
// register --rig path never has one yet).
function insertRigsLine(source: string, target: YAMLMap, rigName: string): string | null {
  const pairs = target.items;
  if (pairs.length === 0) return null;
  const lastPair = pairs[pairs.length - 1]!;
  const keyRange = isScalar(lastPair.key) ? lastPair.key.range : undefined;
  if (!keyRange) return null;
  const valueRange = lastPair.value && typeof lastPair.value === "object" && "range" in lastPair.value
    ? (lastPair.value as { range?: [number, number, number] }).range : undefined;
  const pairEnd = valueRange ? valueRange[1] : keyRange[1];
  const lineStart = source.lastIndexOf("\n", keyRange[0] - 1) + 1;
  const indent = source.slice(lineStart, keyRange[0]);
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  let insertAt = source.indexOf("\n", pairEnd);
  if (insertAt === -1) {
    insertAt = source.length;
  } else if (eol === "\r\n" && source[insertAt - 1] === "\r") {
    insertAt -= 1;
  }
  return source.slice(0, insertAt) + `${eol}${indent}rigs: [${scalar(rigName)}]` + source.slice(insertAt);
}

function entryString(entry: YAMLMap, key: string): string | undefined {
  const value = entry.get(key);
  return typeof value === "string" ? value : undefined;
}

function entryRigs(entry: YAMLMap): string[] {
  const rigs = entry.get("rigs");
  return isSeq(rigs) ? rigs.items.map((item) => String(isScalar(item) ? item.value : item)) : [];
}

interface CatalogRegistrationPlan {
  status: "registered" | "associated" | "already_registered";
  projectId: string;
  /** Present only when there is something to write; absent for an already_registered no-op. */
  write?: () => void;
}
type CatalogRegistrationResult = CatalogRegistrationPlan | { status: "conflict"; detail: string };

/**
 * The catalog half of registration: parse, default-from-scratch, the same-root/same-id/
 * rig-claimed conflict checks, and the two byte-preserving text edits. Never touches the
 * project folder — that is each caller's own concern (registerBundleProject's copy,
 * registerExistingProject's explicit refusal to touch anything under `dir`).
 */
function planCatalogRegistration(opts: {
  catalogPath: string;
  workspaceRoot: string;
  projectId: string;
  projectRoot: string;
  rigName?: string;
}): CatalogRegistrationResult {
  const catalogDir = nodePath.dirname(opts.catalogPath);
  const relativeRoot = nodePath.relative(catalogDir, opts.projectRoot).split(nodePath.sep).join("/") || ".";

  let doc: Document;
  let existingText: string | undefined;
  if (fs.existsSync(opts.catalogPath)) {
    existingText = fs.readFileSync(opts.catalogPath, "utf-8");
    doc = parseDocument(existingText);
    if (doc.errors.length > 0) {
      return { status: "conflict", detail: `${opts.catalogPath} does not parse (${doc.errors[0]!.message}); nothing was changed. Fix the file, then try again` };
    }
  } else if (canonical(opts.projectRoot) === canonical(opts.workspaceRoot)) {
    // The project being registered IS the workspace root: there is only one project here, not a
    // separate default plus a new one. Starting from an empty list lets the common logic below
    // add that single entry under its own id.
    doc = parseDocument(`${CATALOG_HEADER}projects:\n`);
  } else {
    // A workspace with no catalog resolves every rig to the workspace root. Keep that for the user's
    // own rigs: a default entry for the workspace root stays the one unclaimed entry beside the
    // new project. Its root is relative to the catalog, which need not sit in the workspace root.
    // Its id is the one the workspace's own project.yaml declares, which work-install already uses
    // for an uncatalogued workspace; "default" when it declares none.
    const defaultRoot = nodePath.relative(catalogDir, opts.workspaceRoot).split(nodePath.sep).join("/") || ".";
    let defaultId = "default";
    const workspaceManifest = nodePath.join(opts.workspaceRoot, "project.yaml");
    if (fs.existsSync(workspaceManifest)) {
      try { defaultId = projectManifestId(parseYaml(fs.readFileSync(workspaceManifest, "utf-8"))) || "default"; } catch { /* work-install ignores an unreadable project.yaml too */ }
    }
    if (defaultId === opts.projectId) {
      return {
        status: "conflict",
        detail: `this workspace's own project.yaml (${workspaceManifest}) already uses the id '${opts.projectId}'; no catalog was written. Give one of the two projects another id, then try again`,
      };
    }
    doc = parseDocument(`${CATALOG_HEADER}projects:\n  - id: ${scalar(defaultId)}\n    root: ${scalar(defaultRoot)}\n`);
  }

  let projects = doc.get("projects");
  if (!isSeq(projects)) {
    doc.set("projects", doc.createNode([]));
    projects = doc.get("projects");
  }
  const entries = (projects as YAMLSeq).items.filter((item): item is YAMLMap => isMap(item) && entryString(item, "id") !== "" && entryString(item, "root") !== "");

  const projectCanonical = canonical(opts.projectRoot);
  const sameRoot = entries.find((entry) => {
    const root = entryString(entry, "root");
    return root !== undefined && canonical(nodePath.resolve(catalogDir, root)) === projectCanonical;
  });
  const sameId = entries.find((entry) => entryString(entry, "id") === opts.projectId);
  const target = sameRoot ?? sameId;
  const targetId = target ? entryString(target, "id") : opts.projectId;

  if (sameRoot && entryString(sameRoot, "id") !== opts.projectId) {
    return {
      status: "conflict",
      detail: `${opts.projectRoot} is already registered in ${opts.catalogPath} as project '${entryString(sameRoot, "id")}', but its project.yaml says '${opts.projectId}'; nothing was changed. Make the two ids agree, then try again`,
    };
  }
  if (!sameRoot && sameId) {
    return {
      status: "conflict",
      detail: `project id '${opts.projectId}' is already registered in ${opts.catalogPath} with a different root (${entryString(sameId, "root")}); nothing was changed. Rename one of the two ids in ${opts.catalogPath}, then try again`,
    };
  }
  const rigName = opts.rigName;
  const claimedElsewhere = rigName !== undefined ? entries.find((entry) => entry !== target && entryRigs(entry).includes(rigName)) : undefined;
  if (claimedElsewhere) {
    return {
      status: "conflict",
      detail: `rig '${rigName}' is already associated with project '${entryString(claimedElsewhere, "id")}' in ${opts.catalogPath}; nothing was changed. Remove '${rigName}' from that entry's rigs to associate it with '${targetId}'`,
    };
  }

  if (target) {
    if (rigName === undefined || entryRigs(target).includes(rigName)) return { status: "already_registered", projectId: targetId! };
    const edited = existingText !== undefined ? addRigText(existingText, doc, target, rigName) : null;
    if (edited === null) {
      return {
        status: "conflict",
        detail: `could not add rig '${rigName}' to project '${targetId}' in ${opts.catalogPath} without rewriting the file; nothing was changed. Add ${scalar(rigName)} to that entry's rigs list by hand`,
      };
    }
    return { status: "associated", projectId: targetId!, write: () => writeCatalog(opts.catalogPath, edited) };
  }

  const entryRigsList = rigName !== undefined ? [rigName] : [];
  if (existingText !== undefined) {
    const appended = appendEntryText(existingText, { id: opts.projectId, root: relativeRoot, rigs: entryRigsList });
    if (appended === null) {
      const rigsSuffix = rigName !== undefined ? `, rigs: [${scalar(rigName)}]` : "";
      return {
        status: "conflict",
        detail: `could not append project '${opts.projectId}' to ${opts.catalogPath} without rewriting the file; nothing was changed. Add this entry under projects by hand: { id: ${scalar(opts.projectId)}, root: ${scalar(relativeRoot)}${rigsSuffix} }`,
      };
    }
    return { status: "registered", projectId: opts.projectId, write: () => writeCatalog(opts.catalogPath, appended) };
  }
  const nodeEntry: { id: string; root: string; rigs?: string[] } = { id: opts.projectId, root: relativeRoot };
  if (rigName !== undefined) nodeEntry.rigs = [rigName];
  (projects as YAMLSeq).add(doc.createNode(nodeEntry));
  return {
    status: "registered", projectId: opts.projectId,
    write: () => { fs.mkdirSync(catalogDir, { recursive: true }); writeCatalog(opts.catalogPath, doc.toString()); },
  };
}

export function registerBundleProject(input: ProjectRegistrationInput, opts: { plan?: boolean } = {}): ProjectRegistrationResult {
  const projectRoot = nodePath.join(input.projectsRoot, input.projectId);
  const base = { ...(opts.plan ? { planned: true as const } : {}), projectId: input.projectId, projectRoot, catalogPath: input.catalogPath, rigName: input.rigName };
  // The project folder is placed only once every check has passed, so a conflict changes nothing.
  const placeFolder = (): { projectFolderKept?: true } =>
    (!opts.plan && materializeProjectFolder(input.bundleProjectDir, projectRoot) ? { projectFolderKept: true } : {});

  const plan = planCatalogRegistration({
    catalogPath: input.catalogPath, workspaceRoot: input.workspaceRoot,
    projectId: input.projectId, projectRoot, rigName: input.rigName,
  });
  if (plan.status === "conflict") return { ...base, status: "conflict", detail: plan.detail };
  const placed = placeFolder();
  if (!opts.plan) plan.write?.();
  return { ...base, ...placed, projectId: plan.projectId, status: plan.status };
}

export interface ExistingProjectRegistrationInput {
  /** The project folder itself — stays the canonical project root; never copied. */
  dir: string;
  rigName?: string;
  catalogPath: string;
  workspaceRoot: string;
}

/**
 * Registers an existing project folder in the workspace catalog. Never copies, moves or
 * installs anything, and never writes under `dir` — see openrig#5910.
 */
export function registerExistingProject(input: ExistingProjectRegistrationInput, opts: { plan?: boolean } = {}): ProjectRegistrationResult {
  const base = { ...(opts.plan ? { planned: true as const } : {}), projectRoot: input.dir, catalogPath: input.catalogPath, rigName: input.rigName };
  const manifestPath = nodePath.join(input.dir, "project.yaml");
  let projectId: string | undefined;
  if (fs.existsSync(manifestPath)) {
    try { projectId = projectManifestId(parseYaml(fs.readFileSync(manifestPath, "utf-8"))) || undefined; } catch { /* treated as idless below */ }
  }
  if (!projectId) {
    return {
      ...base, projectId: "", status: "conflict",
      detail: `${manifestPath} is missing or has no id; nothing was changed. Add a project.yaml with an id, then try again`,
    };
  }

  const plan = planCatalogRegistration({
    catalogPath: input.catalogPath, workspaceRoot: input.workspaceRoot,
    projectId, projectRoot: input.dir, rigName: input.rigName,
  });
  if (plan.status === "conflict") return { ...base, projectId, status: "conflict", detail: plan.detail };
  if (!opts.plan) plan.write?.();
  return { ...base, projectId: plan.projectId, status: plan.status };
}
