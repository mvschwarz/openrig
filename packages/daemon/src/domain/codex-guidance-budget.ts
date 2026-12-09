import { accessSync, closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { TextDecoder } from "node:util";
import { z } from "zod";

const DEFAULT_PROJECT_DOC_BYTES = 32 * 1024;
const rootMarkers = z.array(z.string());
const settingsSchema = z.object({
  project_doc_max_bytes: z.number().int().nonnegative().optional(),
  project_doc_fallback_filenames: z.array(z.string()).optional(),
});
const layerSchema = z.object({
  name: z.object({ type: z.string() }),
  disabledReason: z.string().nullish(),
  config: z.object({ project_root_markers: z.unknown() }).optional(),
});
const configReadSchema = z.object({ config: settingsSchema, layers: z.array(layerSchema).nullish() });
type Settings = { limit: number; fallbacks: string[]; rootMarkers: string[] };
type InstructionFile = { path: string; bytes: number };
export type CodexGuidanceSettings = { settings: Settings } | { reason: string };
export interface CodexGuidanceObservation {
  written?: { path: string; bytes: number };
  configuration?: CodexGuidanceSettings;
}

function isFallbackFilename(name: string): boolean {
  return name !== "" && name !== "." && name !== ".." && !name.includes("/") && !name.includes("\0")
    && (process.platform !== "win32" || (!name.includes("\\") && !name.includes(":")));
}

export function codexGuidanceSettings(configRead: unknown): CodexGuidanceSettings {
  const parsed = configReadSchema.safeParse(configRead);
  if (!parsed.success) return { reason: "Codex did not report usable project instruction settings" };
  const { config, layers } = parsed.data;
  // The app server reports highest precedence first. Codex discovery skips project and disabled layers.
  const layer = layers?.find(entry => entry.name.type !== "project" && entry.disabledReason == null
    && entry.config?.project_root_markers !== undefined);
  const markers = rootMarkers.safeParse(layer?.config?.project_root_markers);
  return { settings: {
    limit: config.project_doc_max_bytes ?? DEFAULT_PROJECT_DOC_BYTES,
    fallbacks: (config.project_doc_fallback_filenames ?? []).filter(isFallbackFilename),
    rootMarkers: markers.success ? markers.data : [".git"],
  } };
}

function metadata(path: string) {
  try {
    return statSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    return undefined;
  }
}

function projectDirectories(cwd: string, markers: string[]): string[] {
  const directories = [cwd];
  for (let directory = cwd; ; directory = dirname(directory)) {
    if (markers.some(marker => metadata(join(directory, marker)))) return directories.reverse();
    const parent = dirname(directory);
    if (parent === directory) return [cwd];
    directories.push(parent);
  }
}

function selectedInstructions(cwd: string, settings: Settings): InstructionFile[] {
  const filenames = new Set(["AGENTS.override.md", "AGENTS.md", ...settings.fallbacks]);
  return projectDirectories(cwd, settings.rootMarkers).flatMap(directory => {
    for (const filename of filenames) {
      const path = join(directory, filename);
      const exists = metadata(path);
      if (!exists?.isFile()) continue;
      accessSync(path, constants.R_OK);
      return [{ path, bytes: exists.size }];
    }
    return [];
  });
}

function instructionBytesInWindow(path: string, limit: number): number {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("The selected instruction file changed");
    const buffer = Buffer.allocUnsafe(Math.min(limit, 16 * 1024));
    // Codex decodes lossily, preserves the BOM and trims Unicode White_Space.
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    let bytes = 0;
    let hasText = false;
    while (bytes < limit) {
      const read = readSync(fd, buffer, { length: Math.min(buffer.length, limit - bytes) });
      if (read === 0) break;
      bytes += read;
      if (!hasText) hasText = /\P{White_Space}/u.test(decoder.decode(buffer.subarray(0, read), { stream: true }));
    }
    return hasText || /\P{White_Space}/u.test(decoder.decode()) ? bytes : 0;
  } finally {
    closeSync(fd);
  }
}

function contributingAncestors(files: InstructionFile[], cwd: string, limit: number): InstructionFile[] {
  const contributing: InstructionFile[] = [];
  let remaining = limit;
  for (const file of files) {
    if (remaining === 0 || dirname(file.path) === cwd) break;
    if (file.bytes === 0) continue;
    const bytes = instructionBytesInWindow(file.path, Math.min(file.bytes, remaining));
    if (bytes === 0) continue;
    contributing.push({ path: file.path, bytes });
    remaining -= bytes;
  }
  return contributing;
}

export function recordCodexGuidanceWrite(observation: CodexGuidanceObservation | undefined, path: string, bytes: number | undefined): void {
  if (observation && bytes !== undefined) observation.written = { path: resolve(path), bytes };
}

/** One warning for the final file written in a launch, using the launch's configuration observation. */
export function codexGuidanceWarning({ written, configuration }: CodexGuidanceObservation): string | undefined {
  if (!written) return;
  const { path, bytes } = written;
  const size = `${path} is ${bytes} bytes.`;
  const cwd = dirname(path);
  const unverified = (reason: string) => {
    const prefix = `${size} OpenRig could not check the effective Codex project guidance budget (${reason})`;
    if (bytes > DEFAULT_PROJECT_DOC_BYTES) return `${prefix}, but the written file alone exceeds Codex's default 32 KiB limit.`;
    try {
      const defaultFiles = selectedInstructions(cwd, { limit: DEFAULT_PROJECT_DOC_BYTES, fallbacks: [], rootMarkers: [".git"] });
      const earlierBytes = contributingAncestors(defaultFiles, cwd, DEFAULT_PROJECT_DOC_BYTES)
        .reduce((sum, file) => sum + file.bytes, 0);
      if (bytes + earlierBytes > DEFAULT_PROJECT_DOC_BYTES) {
        return `${prefix}, but the written file plus ${earlierBytes} bytes of earlier project instructions under default discovery exceeds Codex's default 32 KiB limit.`;
      }
    } catch { /* Only the bytes OpenRig wrote are established. */ }
    return undefined;
  };
  if (!configuration || "reason" in configuration) return unverified(configuration?.reason ?? "this launch did not read the effective Codex configuration");

  const { settings } = configuration;
  if (settings.limit === 0) return `${size} Codex loads no project instructions because project_doc_max_bytes is 0.`;
  try {
    const selected = selectedInstructions(cwd, settings);
    const leaf = selected.find(file => dirname(file.path) === cwd);
    if (leaf && leaf.path !== path) return `${size} Codex selects ${leaf.path} in this directory instead.`;
    if (!leaf || leaf.bytes !== bytes) return unverified("the file changed after OpenRig wrote it");
    const earlier = contributingAncestors(selected, cwd, settings.limit);
    const remaining = settings.limit - earlier.reduce((sum, file) => sum + file.bytes, 0);
    if (bytes <= remaining) return;
    const sources = earlier.length ? ` Earlier project files: ${earlier.map(file => file.path).join(", ")}.` : "";
    return `${size} Codex has ${remaining} bytes left under its ${settings.limit}-byte project_doc_max_bytes limit.${sources} Codex may truncate this guidance.`;
  } catch {
    return unverified("OpenRig could not determine which project instruction files Codex will read");
  }
}
