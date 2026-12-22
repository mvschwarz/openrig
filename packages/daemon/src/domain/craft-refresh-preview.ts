import { isUtf8 } from "node:buffer";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { RigRepository } from "./rig-repository.js";
import type { SpecLibraryService } from "./spec-library-service.js";
import { RigSpecCodec } from "./rigspec-codec.js";
import { RigSpecSchema } from "./rigspec-schema.js";
import { topologyDefaultSection } from "./topology-defaults-installer.js";

type CraftFile = {
  path: string;
  status: "matches" | "differs" | "missing" | "unreadable";
  diff?: string;
};

export type CraftRefreshPreview =
  | { status: "incomparable"; reason: string }
  | { status: "comparable"; template: string; files: CraftFile[] };

const craftNames = ["CRAFT.md", "ORCHESTRATION-CRAFT.md"];

async function statIfPresent(file: string) {
  try {
    return await fs.lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Only read regular files beneath the configured root. An absent path is distinct from an unreadable one. */
async function readCraft(root: string, relative: string): Promise<Buffer | null> {
  if (path.isAbsolute(relative) || relative.split(path.sep).includes("..")) {
    throw new Error("Craft path escapes its root");
  }
  let current = root;
  const parts = relative.split(path.sep);
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = await statIfPresent(current);
    if (!stat) return null;
    if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) {
      throw new Error("Craft path is not a regular file beneath its root");
    }
  }
  return fs.readFile(current);
}

/** A unified hunk covering the changed span, with up to three context lines at each end. */
function unifiedDiff(file: string, local: Buffer | null, shipped: Buffer): string {
  const lines = (bytes: Buffer | null) => bytes
    ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes).match(/[^\n]*\n|[^\n]+$/g) ?? []
    : [];
  const before = lines(local);
  const after = lines(shipped);
  let prefix = 0;
  while (prefix < Math.min(before.length, after.length) && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < Math.min(before.length, after.length) - prefix
    && before[before.length - suffix - 1] === after[after.length - suffix - 1]) suffix++;
  const start = Math.max(0, prefix - 3);
  const trailing = Math.min(3, suffix);
  const oldEnd = before.length - suffix;
  const newEnd = after.length - suffix;
  const range = (end: number) => {
    const count = end + trailing - start;
    return `${count === 0 ? start : start + 1},${count}`;
  };
  const format = (marker: string, items: string[]) => items.map(line =>
    marker + (line.endsWith("\n") ? line : line + "\n\\ No newline at end of file\n")).join("");
  return `--- ${local ? `local/${file}` : "/dev/null"}\n+++ shipped/${file}\n`
    + `@@ -${range(oldEnd)} +${range(newEnd)} @@\n`
    + format(" ", before.slice(start, prefix))
    + format("-", before.slice(prefix, oldEnd))
    + format("+", after.slice(prefix, newEnd))
    + format(" ", after.slice(newEnd, newEnd + trailing));
}

export async function previewCraftRefresh(input: {
  repo: RigRepository;
  library: SpecLibraryService;
  rig: { id: string; name: string };
  topologyRoot: string;
  diff: boolean;
}): Promise<CraftRefreshPreview> {
  const { repo, library, rig, topologyRoot } = input;
  const source = repo.getRigSpecBootstrapSource(rig.id);
  const template = source && path.isAbsolute(source) && library.list({ kind: "rig" }).find(entry =>
    entry.sourceType === "builtin" && path.relative(entry.sourcePath, source) === "");
  const savedRoot = repo.getRigStartupLayers(rig.id)?.root;
  if (!template || (savedRoot && path.relative(path.dirname(template.sourcePath), savedRoot) !== "")) {
    return { status: "incomparable", reason: "Saved rig source does not identify a built-in template in this installation." };
  }

  const specDir = path.dirname(template.sourcePath);
  const mapping = { specDir, topologyRoot, rigName: rig.name };
  const files: CraftFile[] = [];
  try {
    const raw = RigSpecCodec.parse(await fs.readFile(template.sourcePath, "utf8"));
    if (!RigSpecSchema.validate(raw).valid) {
      return { status: "incomparable", reason: "The installed template has no valid pod-aware rig specification." };
    }
    const spec = RigSpecSchema.normalize(raw as Record<string, unknown>);
    const sections = [
      topologyDefaultSection(mapping, "instance"),
      topologyDefaultSection(mapping, "rig"),
      ...spec.pods.map(pod => topologyDefaultSection(mapping, "pods", pod.id)),
    ];
    const seatsDir = path.join(specDir, "topology", "seats");
    if ((await statIfPresent(seatsDir))?.isDirectory()) {
      const seats = (await fs.readdir(seatsDir, { withFileTypes: true }))
        .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
      sections.push(...seats.map(seat => topologyDefaultSection(mapping, "seats", seat)));
    }
    for (const section of sections) {
      for (const name of craftNames) {
        const shipped = await readCraft(specDir, path.relative(specDir, path.join(section.source, name)));
        if (!shipped) continue;
        const relative = path.relative(topologyRoot, path.join(section.destination, name));
        const file = relative.split(path.sep).join("/");
        let local: Buffer | null;
        try {
          local = await readCraft(topologyRoot, relative);
        } catch {
          files.push({ path: file, status: "unreadable" });
          continue;
        }
        const status = local === null ? "missing" : local.equals(shipped) ? "matches" : "differs";
        const showDiff = input.diff && status !== "matches" && isUtf8(shipped)
          && (local === null ? shipped.length > 0 : isUtf8(local));
        files.push({ path: file, status, ...(showDiff && { diff: unifiedDiff(file, local, shipped) }) });
      }
    }
  } catch {
    return { status: "incomparable", reason: "Could not read the installed template or its shipped craft files." };
  }
  return { status: "comparable", template: template.name, files };
}
