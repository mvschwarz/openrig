import { Command } from "commander";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getDefaultOpenRigPath } from "../openrig-compat.js";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl , statusGuardMessage } from "../daemon-lifecycle.js";
import { renderCaughtTransportError } from "../cli-error.js";
import { daemonMayAnswer } from "../daemon-reachability.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { DaemonGuardError } from "../daemon-reachability.js";
import { statusGuardCode } from "../daemon-lifecycle.js";
import { renderDaemonGuardError } from "../cli-error.js";

const KNOWN_SPEC_KINDS = ["rig", "agent", "workflow"] as const;
const ROOT_SPEC_FILES = ["rig.yaml", "rig.yml", "agent.yaml", "agent.yml"];
// Records where each `specs add` install came from, keyed by install name, so
// `specs refresh` can copy it again. The library scan indexes only YAML files.
const SPEC_SOURCES_FILE = ".openrig-spec-sources.json";

function warnIfUnknownKind(kind?: string): void {
  if (kind !== undefined && !KNOWN_SPEC_KINDS.includes(kind as (typeof KNOWN_SPEC_KINDS)[number])) {
    console.error(`Warning: unrecognized --kind '${kind}'. Supported kinds: ${KNOWN_SPEC_KINDS.join(", ")}`);
  }
}

interface LibraryEntry {
  id: string;
  kind: "rig" | "agent" | "workflow";
  name: string;
  version: string;
  sourceType: string;
  sourcePath: string;
  relativePath: string;
  updatedAt: string;
  summary?: string;
}

interface AddSpecSource {
  inputPath: string;
  yamlPath: string;
  installName: string;
  installKind: "file" | "directory";
}

function isInstalledSpecSource(candidate: string, installed: string): boolean {
  try {
    if (typeof candidate !== "string" || !isAbsolute(candidate)) return false;
    const realpath = process.platform === "win32" ? realpathSync.native : realpathSync;
    // Canonical paths admit filesystem aliases without conflating distinct
    // hardlink locations or same-name entries in another library root.
    return realpath(candidate) === realpath(installed);
  } catch { return false; }
}

function requireRegularFile(path: string, label: string): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) {
    throw new Error(`${label} must not be a symlink: ${path}`);
  }
  if (!stat.isFile()) {
    throw new Error(`${label} must be a regular file: ${path}`);
  }
}

function assertTreeHasNoSymlinks(root: string): void {
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absPath = join(current, entry.name);
      if (entry.isSymbolicLink()) {
        throw new Error(`Spec directories must not contain symlinks: ${absPath}`);
      }
      if (entry.isDirectory()) {
        stack.push(absPath);
      }
    }
  }
}

function resolveAddSpecSource(inputPath: string): AddSpecSource {
  if (!existsSync(inputPath)) {
    throw new Error(`File not found: ${inputPath}`);
  }

  const stat = lstatSync(inputPath);
  if (stat.isSymbolicLink()) {
    throw new Error(`Spec path must not be a symlink: ${inputPath}`);
  }

  if (stat.isFile()) {
    return {
      inputPath,
      yamlPath: inputPath,
      installName: basename(inputPath),
      installKind: "file",
    };
  }

  if (!stat.isDirectory()) {
    throw new Error(`Spec path must be a YAML file or spec directory: ${inputPath}`);
  }

  const rootSpec = ROOT_SPEC_FILES
    .map((candidate) => join(inputPath, candidate))
    .find((candidate) => existsSync(candidate));
  if (!rootSpec) {
    throw new Error(`Spec directory must contain rig.yaml or agent.yaml: ${inputPath}`);
  }
  requireRegularFile(rootSpec, "Root spec file");

  const installName = basename(inputPath);
  return {
    inputPath,
    yamlPath: rootSpec,
    installName,
    installKind: "directory",
  };
}

function installSpecSource(source: AddSpecSource, userRoot: string): string {
  mkdirSync(userRoot, { recursive: true });
  const dest = join(userRoot, source.installName);

  if (source.installKind === "file") {
    requireRegularFile(source.inputPath, "Spec file");
    copyFileSync(source.inputPath, dest);
    return dest;
  }

  if (existsSync(dest)) {
    throw new Error(`A spec directory already exists at ${dest}. Remove or rename it before adding this spec.`);
  }

  assertTreeHasNoSymlinks(source.inputPath);
  const tempParent = mkdtempSync(join(userRoot, ".spec-add-"));
  const tempDest = join(tempParent, source.installName);
  try {
    cpSync(source.inputPath, tempDest, { recursive: true, errorOnExist: true, force: false });
    renameSync(tempDest, dest);
  } catch (err) {
    rmSync(tempParent, { recursive: true, force: true });
    throw err;
  }
  rmSync(tempParent, { recursive: true, force: true });
  return dest;
}

type SpecSources = Record<string, { path: string }>;

function readSpecSources(userRoot: string): SpecSources {
  const recordPath = join(userRoot, SPEC_SOURCES_FILE);
  if (!existsSync(recordPath)) return {};
  const unreadable = `Spec source record ${recordPath} is not valid. Fix or delete it, then pass --from <path>.`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(recordPath, "utf-8"));
  } catch {
    throw new Error(unreadable);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(unreadable);
  return parsed as SpecSources;
}

function recordedSourcePath(sources: SpecSources, installName: string): string | undefined {
  if (!Object.hasOwn(sources, installName)) return undefined;
  const path = (sources[installName] as { path?: unknown } | null)?.path;
  return typeof path === "string" && isAbsolute(path) ? path : undefined;
}

function recordSpecSource(userRoot: string, installName: string, sourcePath: string): void {
  const recordPath = join(userRoot, SPEC_SOURCES_FILE);
  const sources = readSpecSources(userRoot);
  // An own property for every install name: a plain assignment to `__proto__` would set the prototype instead.
  Object.defineProperty(sources, installName, { enumerable: true, writable: true, configurable: true, value: { path: resolve(sourcePath) } });
  const tempPath = `${recordPath}.${process.pid}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(sources, null, 2)}\n`, "utf-8");
    renameSync(tempPath, recordPath);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw err;
  }
}

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function warnIfSourceNotRecorded(userRoot: string, installName: string, sourcePath: string): void {
  try {
    recordSpecSource(userRoot, installName, sourcePath);
  } catch (err) {
    console.error(`Warning: could not record the source path for refresh: ${(err as Error).message}`);
  }
}

async function validateSpecYaml(client: DaemonClient, yaml: string, action: "adding" | "refreshing"): Promise<{ kind: string; name: string | undefined }> {
  let kind = "rig";
  let res = await client.post<Record<string, unknown>>("/api/specs/review/rig", { yaml });
  if (res.status >= 400) {
    res = await client.post<Record<string, unknown>>("/api/specs/review/agent", { yaml });
    kind = "agent";
  }
  if (res.status >= 400) {
    throw new Error(`File is not a valid RigSpec or AgentSpec. Fix validation errors before ${action}.`);
  }
  return { kind, name: (res.data as Record<string, unknown>)["name"] as string | undefined };
}

/**
 * Locates the `specs add` install that holds a library entry: a spec file at
 * the top of the user library, or the root spec of a directory installed there.
 */
function locateUserInstall(entry: LibraryEntry, userRoot: string): { installName: string; installKind: "file" | "directory" } {
  const rel = relative(userRoot, entry.sourcePath);
  if (entry.sourceType !== "user_file" || rel === "" || !isWithin(userRoot, entry.sourcePath)) {
    throw new Error(
      `Spec '${entry.name}' is not in the user library at ${userRoot}. Only specs installed with 'rig specs add' can be refreshed.`
    );
  }
  const parts = rel.split(sep);
  const installed = lstatSync(join(userRoot, parts[0]!));
  if (installed.isSymbolicLink()) {
    throw new Error(`Installed spec must not be a symlink: ${join(userRoot, parts[0]!)}`);
  }
  if (parts.length === 1 && installed.isFile()) return { installName: parts[0]!, installKind: "file" };
  // The directory's root spec is the one `specs add` picks: the first of ROOT_SPEC_FILES present.
  const rootSpec = installed.isDirectory()
    ? ROOT_SPEC_FILES.find((candidate) => existsSync(join(userRoot, parts[0]!, candidate)))
    : undefined;
  if (parts.length === 2 && parts[1] === rootSpec) {
    return { installName: parts[0]!, installKind: "directory" };
  }
  throw new Error(
    `Spec '${entry.name}' is inside the spec directory '${parts[0]}'. Refresh the directory's root spec instead.`
  );
}

/**
 * Copies the source once into staging next to `dest`, validates the staged root
 * spec, and installs that same staged copy, so the installed bytes are the
 * validated bytes. The library copy is untouched until validation succeeds.
 */
async function stageValidateAndInstall(
  client: DaemonClient,
  source: AddSpecSource,
  dest: string,
): Promise<{ kind: string; name: string | undefined; installedSpecPath: string }> {
  const tempParent = mkdtempSync(join(dirname(dest), ".spec-refresh-"));
  const staged = join(tempParent, basename(dest));
  const previous = join(tempParent, ".previous");
  let keepTempParent = false;
  try {
    if (source.installKind === "file") {
      copyFileSync(source.inputPath, staged);
    } else {
      cpSync(source.inputPath, staged, { recursive: true, errorOnExist: true, force: false });
      // The tree walk reads entries, not the root: a source root swapped for a symlink before the copy is caught here.
      if (lstatSync(staged).isSymbolicLink()) throw new Error(`Spec directories must not contain symlinks: ${source.inputPath}`);
      assertTreeHasNoSymlinks(staged);
    }
    const rootFile = source.installKind === "file" ? undefined : basename(source.yamlPath);
    const stagedSpec = rootFile ? join(staged, rootFile) : staged;
    requireRegularFile(stagedSpec, "Root spec file");
    const validated = await validateSpecYaml(client, readFileSync(stagedSpec, "utf-8"), "refreshing");

    if (source.installKind === "file") {
      renameSync(staged, dest);
    } else {
      renameSync(dest, previous);
      try {
        renameSync(staged, dest);
      } catch (err) {
        try {
          renameSync(previous, dest);
        } catch {
          keepTempParent = true;
          throw new Error(`Refresh failed and the previous copy could not be restored. It is kept at ${previous}: ${(err as Error).message}`);
        }
        throw err;
      }
    }
    return { ...validated, installedSpecPath: rootFile ? join(dest, rootFile) : dest };
  } finally {
    if (!keepTempParent) rmSync(tempParent, { recursive: true, force: true });
  }
}

/**
 * Shared name resolution for library specs.
 * Returns the matching entry, or throws with guidance on ambiguity/not-found.
 */
export async function resolveLibrarySpec(
  client: DaemonClient,
  nameOrId: string,
  opts?: { kind?: string },
): Promise<LibraryEntry> {
  const url = opts?.kind !== undefined ? `/api/specs/library?kind=${encodeURIComponent(opts.kind)}` : "/api/specs/library";
  const res = await client.get<LibraryEntry[]>(url);
  const filterKind = (entries: LibraryEntry[]) =>
    opts?.kind !== undefined && !KNOWN_SPEC_KINDS.includes(opts.kind as (typeof KNOWN_SPEC_KINDS)[number])
      ? entries.filter((entry) => entry.kind === opts.kind)
      : entries;
  const visibleEntries = filterKind(res.data ?? []);
  // An exact ID always wins, including when a visible name matches a hidden ID.
  const visibleId = visibleEntries.find((entry) => entry.id === nameOrId);
  if (visibleId) return visibleId;
  const separator = opts?.kind !== undefined ? "&" : "?";
  const all = await client.get<LibraryEntry[]>(`${url}${separator}include_builtins=true`);
  const entries = filterKind(all.data ?? []);
  const byId = entries.find((e) => e.id === nameOrId);
  if (byId) return byId;

  // Visible names take precedence over hidden built-ins with the same name.
  const visibleNames = visibleEntries.filter((e) => e.name === nameOrId);
  const byName = visibleNames.length ? visibleNames : entries.filter((e) => e.name === nameOrId);
  if (byName.length === 1) return byName[0]!;

  if (byName.length > 1) {
    const candidates = byName.map((e) => `  ${e.id} (${e.kind}) — ${e.sourcePath}`).join("\n");
    const scope = opts?.kind ? ` ${opts.kind}` : "";
    throw new Error(
      `Spec name '${nameOrId}' is ambiguous — ${byName.length}${scope} entries match.\nUse the ID instead:\n${candidates}`
    );
  }

  // Compatibility name only: real IDs/names (including user-authored specs) win.
  // Do not alias agent/workflow lookups or unrelated user specs named starter.
  if (nameOrId === "first-project" && (!opts?.kind || opts.kind === "rig")) {
    const starters = entries.filter((entry) =>
      entry.kind === "rig" && entry.name === "starter" && entry.sourceType === "builtin");
    if (starters.length === 1) {
      console.error("first-project is now starter (a Claude builder and a Codex reviewer); on a Codex-only machine, ask your OpenRig operator to adapt it");
      return starters[0]!;
    }
    if (starters.length > 1) {
      throw new Error("Spec alias 'first-project' is ambiguous — multiple built-in starter entries match. Use the ID instead.");
    }
  }

  const scope = opts?.kind ? ` ${opts.kind}` : "";
  throw new Error(
    `Spec '${nameOrId}' not found in${scope} library. Run 'rig specs ls' to see available rigs, agents, workflows, and managed apps.`
  );
}

export function specsCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("specs")
    .description("Browse, preview, and manage the spec library, including managed apps")
    .addHelpText("after", `
Examples:
  rig specs ls
  rig specs preview secrets-manager
  rig specs show vault-specialist
`);
  const getDeps = (): StatusDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };

  async function getClient(): Promise<DaemonClient> {
    const deps = getDeps();
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonMayAnswer(status)) {
      // B8-1b: epistemic-matched language via the one helper (down ≠ busy).
      throw new DaemonGuardError(statusGuardMessage(status), statusGuardCode(status));
    }
    return deps.clientFactory(getDaemonUrl(status));
  }

  // specs ls
  cmd.command("ls")
    .description("List library rigs, agents, and managed apps")
    .option("--kind <kind>", "Filter by kind (rig, agent, or workflow)")
    .option("--include-builtins", "Include built-ins hidden by the visibility setting")
    .option("--json", "JSON output")
    .action(async (opts: { kind?: string; json?: boolean; includeBuiltins?: boolean }) => {
      try {
        warnIfUnknownKind(opts.kind);
        const client = await getClient();
        const params = new URLSearchParams();
        if (opts.kind !== undefined) params.set("kind", opts.kind);
        if (opts.includeBuiltins) params.set("include_builtins", "true");
        const url = `/api/specs/library${params.size ? `?${params}` : ""}`;
        const res = await client.get<LibraryEntry[]>(url);
        if (res.status !== 200) throw new Error(`Daemon returned HTTP ${res.status}`);
        const rawEntries = res.data ?? [];
        const entries =
          opts.kind !== undefined && !KNOWN_SPEC_KINDS.includes(opts.kind as (typeof KNOWN_SPEC_KINDS)[number])
            ? rawEntries.filter((e) => e.kind === opts.kind)
            : rawEntries;

        if (opts.json) {
          console.log(JSON.stringify(entries, null, 2));
          return;
        }

        if (entries.length === 0) {
          if (opts.kind !== undefined) {
            console.log(opts.kind ? `No ${opts.kind} specs found` : "No specs found");
          } else {
            console.log("No specs in library. Add specs with: rig specs add <path>");
          }
          return;
        }

        for (const e of entries) {
          console.log(`${e.name.padEnd(24)} ${e.kind.padEnd(8)} ${e.version.padEnd(8)} ${e.sourceType.padEnd(12)} ${e.sourcePath}`);
        }
      } catch (err) {
        if (!renderDaemonGuardError(err)) console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // specs show
  cmd.command("show")
    .argument("<name-or-id>", "Spec name or library ID")
    .description("Show spec metadata and path")
    .option("--kind <kind>", "Disambiguate by kind (rig, agent, or workflow)")
    .option("--json", "JSON output")
    .action(async (nameOrId: string, opts: { kind?: string; json?: boolean }) => {
      try {
        warnIfUnknownKind(opts.kind);
        const client = await getClient();
        const entry = await resolveLibrarySpec(client, nameOrId, opts.kind !== undefined ? { kind: opts.kind } : undefined);

        if (opts.json) {
          console.log(JSON.stringify(entry, null, 2));
          return;
        }

        console.log(`Name:     ${entry.name}`);
        console.log(`Kind:     ${entry.kind}`);
        console.log(`Version:  ${entry.version}`);
        console.log(`Source:   ${entry.sourceType}`);
        console.log(`Path:     ${entry.sourcePath}`);
        console.log(`ID:       ${entry.id}`);
      } catch (err) {
        if (!renderDaemonGuardError(err)) console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // specs preview
  cmd.command("preview")
    .argument("<name-or-id>", "Spec name or library ID")
    .description("Show structured spec review, including managed app details")
    .option("--kind <kind>", "Disambiguate by kind (rig, agent, or workflow)")
    .option("--json", "JSON output")
    .action(async (nameOrId: string, opts: { kind?: string; json?: boolean }) => {
      try {
        warnIfUnknownKind(opts.kind);
        const client = await getClient();
        const entry = await resolveLibrarySpec(client, nameOrId, opts.kind !== undefined ? { kind: opts.kind } : undefined);
        const res = await client.get<Record<string, unknown>>(`/api/specs/library/${encodeURIComponent(entry.id)}/review`);
        const review = res.data;
        const teamChoice = entry.sourceType === "builtin" && entry.kind === "rig" && ["starter", "factory"].includes(entry.name)
          ? "First-team choices: starter (builder + reviewer, one bounded change), workshop (lead + builder + QA + reviewer, ongoing repository work; installed from its pinned listing), and factory (seven agents, sustained product work). Unless you already picked a team, the next conversation should sketch all three, recommend one for your goal, and let you choose before anything starts."
          : undefined;

        if (opts.json) {
          console.log(JSON.stringify(teamChoice ? { ...review, guidance: [...(review["guidance"] as string[] ?? []), teamChoice] } : review, null, 2));
          return;
        }

        console.log(`${review["name"]} (${review["kind"]}, ${review["format"] ?? "agent"})`);
        if (review["summary"]) console.log(`  ${review["summary"]}`);
        console.log(`  Source: ${review["sourcePath"]} [${review["sourceState"]}]`);

        if (review["kind"] === "rig" && review["format"] === "pod_aware") {
          const pods = (review["pods"] as Array<{ id: string; members: Array<{ id: string; runtime: string }> }>) ?? [];
          for (const pod of pods) {
            console.log(`  Pod: ${pod.id} (${pod.members.length} members)`);
            for (const m of pod.members) {
              console.log(`    ${m.id} — ${m.runtime}`);
            }
          }
        }
        if (teamChoice) console.log(`  Next: ${teamChoice}`);
      } catch (err) {
        if (!renderDaemonGuardError(err)) console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // specs add
  cmd.command("add")
    .argument("<path>", "Path to YAML spec file or spec directory")
    .description("Add a spec file or full spec directory to the user library")
    .option("--json", "JSON output")
    .action(async (inputPath: string, opts: { json?: boolean }) => {
      try {
        const source = resolveAddSpecSource(inputPath);
        const yaml = readFileSync(source.yamlPath, "utf-8");
        const client = await getClient();

        // Validate via daemon
        const validated = await validateSpecYaml(client, yaml, "adding");
        const kind = validated.kind;

        // Copy to user library
        const userRoot = getDefaultOpenRigPath("specs");
        const dest = installSpecSource(source, userRoot);
        warnIfSourceNotRecorded(userRoot, source.installName, source.inputPath);

        // Sync and find the new entry
        const syncRes = await client.post<LibraryEntry[]>("/api/specs/library/sync");
        const entries = syncRes.data ?? [];
        const name = validated.name ?? source.installName;
        const installedYaml = source.installKind === "directory" ? join(dest, basename(source.yamlPath)) : dest;
        const matches = entries.filter((e) => e.name === name && e.kind === kind && isInstalledSpecSource(e.sourcePath, installedYaml));
        const newEntry = matches.length === 1 ? matches[0] : undefined;

        if (opts.json) {
          console.log(JSON.stringify({ name, kind, path: dest, id: newEntry?.id ?? null, entry: newEntry ?? null }));
          return;
        }

        console.log(`Added ${kind} spec '${name}' to library at ${dest}`);
        if (newEntry) {
          console.log(`  ID: ${newEntry.id}`);
        }
      } catch (err) {
        if (!renderCaughtTransportError(err)) console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // specs refresh
  cmd.command("refresh")
    .argument("<name-or-id>", "Spec name or library ID")
    .description("Copy a spec added with 'specs add' again from its original path, replacing the library copy")
    .option("--from <path>", "Copy from this spec file or directory instead of the recorded original path")
    .option("--json", "JSON output")
    .action(async (nameOrId: string, opts: { from?: string; json?: boolean }) => {
      try {
        const client = await getClient();
        // Refresh writes this machine's library, so the daemon must be this home's own daemon.
        if (!(await client.isLocalInstance())) {
          throw new Error(
            "rig specs refresh changes this home's spec library, but the selected daemon could not be confirmed as this home's own daemon. Run it on the daemon's host."
          );
        }
        const entry = await resolveLibrarySpec(client, nameOrId);
        const userRoot = getDefaultOpenRigPath("specs");
        const install = locateUserInstall(entry, userRoot);
        const dest = join(userRoot, install.installName);

        const sourcePath = opts.from ?? recordedSourcePath(readSpecSources(userRoot), install.installName);
        if (!sourcePath) {
          throw new Error(
            `No original path is recorded for '${entry.name}'. Run 'rig specs refresh ${nameOrId} --from <path>' once to set it.`
          );
        }
        // resolve() drops a trailing separator, which would make lstat follow a directory symlink: refresh refuses it.
        const source = resolveAddSpecSource(resolve(sourcePath));
        if (source.installKind !== install.installKind) {
          throw new Error(
            `Spec '${entry.name}' is installed as a ${install.installKind}, but ${sourcePath} is a ${source.installKind}.`
          );
        }
        const realSource = realpathSync(source.inputPath);
        const realDest = realpathSync(dest);
        if (isWithin(realSource, realDest) || isWithin(realDest, realSource)) {
          throw new Error(`The source ${source.inputPath} overlaps the library copy ${dest}. Refresh from a path outside the library copy.`);
        }
        if (source.installKind === "directory") assertTreeHasNoSymlinks(source.inputPath);

        const refreshed = await stageValidateAndInstall(client, source, dest);
        warnIfSourceNotRecorded(userRoot, install.installName, source.inputPath);

        let syncRes: Awaited<ReturnType<typeof client.post<LibraryEntry[]>>>;
        try {
          syncRes = await client.post<LibraryEntry[]>("/api/specs/library/sync");
        } catch (err) {
          // The copy is installed either way: a request that throws gets the same message as an error status.
          throw new Error(`Refreshed ${dest}, but the library rescan failed (${(err as Error).message}). Run 'rig specs sync'.`);
        }
        if (syncRes.status >= 400 || !Array.isArray(syncRes.data)) {
          throw new Error(`Refreshed ${dest}, but the library rescan failed (HTTP ${syncRes.status}). Run 'rig specs sync'.`);
        }
        const newEntry = syncRes.data.find((e) => (
          e.sourceType === "user_file" && isInstalledSpecSource(e.sourcePath, refreshed.installedSpecPath)
        ));
        const name = newEntry?.name ?? refreshed.name ?? install.installName;

        if (opts.json) {
          console.log(JSON.stringify({ name, kind: refreshed.kind, path: dest, from: source.inputPath, id: newEntry?.id ?? null, entry: newEntry ?? null }));
          return;
        }

        console.log(`Refreshed ${refreshed.kind} spec '${name}' at ${dest} from ${source.inputPath}`);
        if (newEntry) {
          console.log(`  ID: ${newEntry.id}`);
        }
      } catch (err) {
        if (!renderCaughtTransportError(err)) console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // specs sync
  cmd.command("sync")
    .description("Rescan spec library roots")
    .option("--json", "JSON output")
    .action(async (opts: { json?: boolean }) => {
      try {
        const client = await getClient();
        const res = await client.post<LibraryEntry[]>("/api/specs/library/sync");
        const entries = res.data ?? [];

        if (opts.json) {
          console.log(JSON.stringify(entries, null, 2));
          return;
        }

        console.log(`Library synced: ${entries.length} spec(s) indexed.`);
      } catch (err) {
        if (!renderCaughtTransportError(err)) console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // specs remove
  cmd.command("remove")
    .argument("<name-or-id>", "Spec name or library ID")
    .description("Remove a user-file spec from the library")
    .option("--json", "JSON output")
    .action(async (nameOrId: string, opts: { json?: boolean }) => {
      try {
        const client = await getClient();
        const entry = await resolveLibrarySpec(client, nameOrId);
        const res = await client.delete<Record<string, unknown>>(`/api/specs/library/${encodeURIComponent(entry.id)}`);

        if (opts.json) {
          console.log(JSON.stringify(res.data, null, 2));
          if (res.status >= 400) process.exitCode = 1;
          return;
        }

        if (res.status >= 400) {
          console.error((res.data["error"] as string | undefined) ?? `Remove failed (HTTP ${res.status})`);
          process.exitCode = 1;
          return;
        }

        console.log(`Removed ${res.data["name"] ?? entry.name} from the library`);
      } catch (err) {
        if (!renderCaughtTransportError(err)) console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  // specs rename
  cmd.command("rename")
    .argument("<name-or-id>", "Spec name or library ID")
    .argument("<new-name>", "New spec name")
    .description("Rename a user-file spec in the library")
    .option("--json", "JSON output")
    .action(async (nameOrId: string, newName: string, opts: { json?: boolean }) => {
      try {
        const client = await getClient();
        const entry = await resolveLibrarySpec(client, nameOrId);
        const res = await client.post<Record<string, unknown>>(`/api/specs/library/${encodeURIComponent(entry.id)}/rename`, {
          name: newName,
        });

        if (opts.json) {
          console.log(JSON.stringify(res.data, null, 2));
          if (res.status >= 400) process.exitCode = 1;
          return;
        }

        if (res.status >= 400) {
          console.error((res.data["error"] as string | undefined) ?? `Rename failed (HTTP ${res.status})`);
          process.exitCode = 1;
          return;
        }

        const renamed = (res.data["entry"] as Record<string, unknown> | undefined) ?? {};
        console.log(`Renamed ${entry.name} to ${renamed["name"] ?? newName}`);
      } catch (err) {
        if (!renderCaughtTransportError(err)) console.error((err as Error).message);
        process.exitCode = 1;
      }
    });

  return cmd;
}
