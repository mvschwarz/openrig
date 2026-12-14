import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import type { TestProject } from "vitest/node";

export default function setup(project: TestProject) {
  if (!project.vitest.config.watch) return;
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  project.onTestsRerun((specs) => {
    if (!specs.some(({ moduleId }) => /\/(herdr-app-|omp-)/.test(moduleId))) return;
    execFileSync(process.execPath, [tsc, "-p", "tsconfig.assets.json"], {
      cwd: project.config.root,
      stdio: "inherit",
    });
  });
}
