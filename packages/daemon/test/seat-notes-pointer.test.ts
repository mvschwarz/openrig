import fs from "node:fs";
import nodePath from "node:path";
import { describe, expect, it } from "vitest";
import { withSeatNotesPointer } from "../src/domain/seat-notes-pointer.js";

describe("the seat notes pointer on harnesses that take startup files", () => {
  it.each(["openshell-claude", "rpc-fork"])("leaves the %s identity message as it was", (runtime) => {
    const presets = nodePath.join(process.env["OPENRIG_HOME"]!, "community-harnesses");
    const preset = nodePath.join(presets, "rpc-fork.yaml");
    fs.mkdirSync(presets, { recursive: true });
    fs.writeFileSync(preset, "format: 1\nname: rpc-fork\ncommand: rpc-fork\nmaintainer: Example\nlimits: []\nprotocol: pi-rpc\n");
    try {
      const identity = "OpenRig session identity:\n- session: dev-impl@test-rig";
      expect(withSeatNotesPointer(identity, { runtime, rigName: "test-rig", sessionName: "dev-impl@test-rig" })).toBe(identity);
    } finally { fs.rmSync(preset, { force: true }); }
  });
});
