import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import type { TestProject } from "vitest/node";

export default function setup(project: TestProject) {
  if (!project.vitest.config.watch) return;
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  // pretest:watch built the initial assets. Emitted JS can trigger a second
  // Vitest run, but only an edit to a compiler input warrants another build.
  let dirty = false;
  const markDirty = (_event: string, file: string) => {
    if (/[/\\]asset-src[/\\].*\.ts$|[/\\]tsconfig\.assets\.json$/.test(file)) dirty = true;
  };
  const watcher = project.vitest.vite.watcher;
  watcher.on("all", markDirty);
  project.onTestsRerun((specs) => {
    if (!dirty || !specs.some(({ moduleId }) => /\/(herdr-app-|omp-)/.test(moduleId))) return;
    dirty = false;
    const result = spawnSync(process.execPath, [tsc, "-p", "tsconfig.assets.json"], {
      cwd: project.config.root,
      stdio: "inherit",
    });
    // Throw in the worker's setup phase instead of terminating Vitest's watcher.
    project.provide("hostAssetsFailed", result.status !== 0);
  });
  return () => { watcher.off("all", markDirty); };
}
