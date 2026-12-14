import { expect, inject } from "vitest";

declare module "vitest" {
  interface ProvidedContext {
    hostAssetsFailed?: boolean;
  }
}

if (inject("hostAssetsFailed") && /[/\\](herdr-app-|omp-)/.test(expect.getState().testPath!)) {
  throw new Error("Host asset compilation failed. Fix the TypeScript diagnostics before testing emitted assets.");
}
