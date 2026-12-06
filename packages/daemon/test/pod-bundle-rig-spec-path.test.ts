import { describe, it, expect } from "vitest";
import path from "node:path";
import { podRigSpecPath } from "../src/domain/bundle-source-resolver.js";

/**
 * The pod bundle resolver must resolve a bundle's `rig_spec` inside the extraction root, exactly as
 * the legacy resolver does. A spec that climbs out of the workspace is refused before it is read.
 */
describe("podRigSpecPath", () => {
  const tempDir = path.resolve("/tmp/podbundle-fixture");

  it("resolves a plain relative spec inside the extraction root", () => {
    expect(podRigSpecPath(tempDir, "rig.yaml")).toBe(path.join(tempDir, "rig.yaml"));
  });

  it("resolves a nested relative spec inside the extraction root", () => {
    expect(podRigSpecPath(tempDir, "specs/rig.yaml")).toBe(path.join(tempDir, "specs", "rig.yaml"));
  });

  it("refuses a spec that escapes the extraction root", () => {
    expect(() => podRigSpecPath(tempDir, "../outside.yaml")).toThrow(/escapes bundle workspace/);
  });

  it("refuses a spec that escapes through a nested traversal", () => {
    expect(() => podRigSpecPath(tempDir, "specs/../../outside.yaml")).toThrow(/escapes bundle workspace/);
  });

  it("refuses an absolute spec", () => {
    expect(() => podRigSpecPath(tempDir, "/etc/passwd")).toThrow(/escapes bundle workspace/);
  });
});
