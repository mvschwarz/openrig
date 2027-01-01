import fs from "node:fs";
import nodePath from "node:path";
import { describe, expect, it } from "vitest";
import { buildSessionIdentityAction } from "../src/domain/session-identity-action.js";
import { withSeatNotesPointer } from "../src/domain/seat-notes-pointer.js";

describe("the seat notes pointer command", () => {
  it("passes a seat name with a space as one argument", () => {
    const pointed = withSeatNotesPointer("OpenRig session identity:", { runtime: "agy", rigName: "test-rig", sessionName: "dev impl@test-rig" });
    expect(pointed).toContain("rig context trace --rig test-rig --seat 'dev impl' --name LEARNED.md");
  });
});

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

// Rename extracts identity construction from the instantiator; main's notes pointer must travel with it.
it("the extracted identity builder keeps the community seat's notes pointer after a rename", () => {
  const action = buildSessionIdentityAction({ rigName: "test-rig", pod: { id: "dev", label: "Development" },
    member: { id: "renamed", label: "Renamed builder" }, runtime: "agy", sessionName: "dev-renamed@test-rig" });
  expect(action.value).toContain("- session: dev-renamed@test-rig");
  expect(action.value).toContain("rig context trace --rig test-rig --seat dev-renamed --name LEARNED.md");
});
