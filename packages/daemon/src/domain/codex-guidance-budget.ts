import { accessSync, constants, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";

const DEFAULT_PROJECT_DOC_BYTES = 32 * 1024;
const fallbackFilenames = z.array(z.string().refine(name => !!name && name !== "." && name !== ".." && basename(name) === name));
const rootMarkers = z.array(z.string());
const settingsSchema = z.object({
  project_doc_max_bytes: z.number().int().nonnegative().optional(),
  project_doc_fallback_filenames: fallbackFilenames.optional(),
});
const layerSchema = z.object({
  name: z.object({ type: z.string() }),
  disabledReason: z.string().nullish(),
  config: z.object({ project_root_markers: z.unknown() }).optional(),
});
const configReadSchema = z.object({ config: settingsSchema, layers: z.array(layerSchema).nullish() });
type Settings = { limit: number; fallbacks: string[]; rootMarkers: string[] };
export type CodexGuidanceSettings = { settings: Settings } | { reason: string };
export interface CodexGuidanceObservation {
  written?: { path: string; bytes: number };
  configuration?: CodexGuidanceSettings;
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
    fallbacks: config.project_doc_fallback_filenames ?? [],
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

function selectedInstructions(cwd: string, settings: Settings): Array<{ path: string; bytes: number }> {
  const filenames = ["AGENTS.override.md", "AGENTS.md", ...settings.fallbacks];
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
      const earlierBytes = defaultFiles.filter(file => dirname(file.path) !== cwd).reduce((sum, file) => sum + file.bytes, 0);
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
    const earlier = selected.filter(file => file.path !== path);
    const remaining = Math.max(0, settings.limit - earlier.reduce((sum, file) => sum + file.bytes, 0));
    if (bytes <= remaining) return;
    const sources = earlier.length ? ` Earlier project files: ${earlier.map(file => file.path).join(", ")}.` : "";
    return `${size} Codex has ${remaining} bytes left under its ${settings.limit}-byte project_doc_max_bytes limit.${sources} Codex may truncate this guidance.`;
  } catch {
    return unverified("OpenRig could not determine which project instruction files Codex will read");
  }
}
