import { describe, expect, it } from "vitest";
import { renamedRigSpec } from "../src/domain/seat-rename-definition.js";
import { RigSpecSchema } from "../src/domain/rigspec-schema.js";
import { RigSpecCodec } from "../src/domain/rigspec-codec.js";
import type { RigSpec } from "../src/domain/types.js";

const member = (id: string) => ({ id, agentRef: "local:agents/worker", profile: "default", runtime: "codex", cwd: "/project" });
const valid = (spec: RigSpec) => RigSpecSchema.validate(RigSpecCodec.parse(RigSpecCodec.serialize(spec)));

describe("renamed launch recipe edges", () => {
  it("moves a formerly cross-pod edge into the destination pod and keeps other cross-pod edges", () => {
    const spec: RigSpec = { version: "1", name: "demo", pods: [
      { id: "dev", label: "Development", members: [member("maker"), member("stays")], edges: [
        { kind: "delegates_to", from: "maker", to: "stays" },
      ] },
      { id: "review", label: "Review", members: [member("reader")], edges: [] },
    ], edges: [
      { kind: "can_observe", from: "review.reader", to: "dev.maker" },
    ] };
    expect(valid(spec).errors).toEqual([]);
    const changed = renamedRigSpec(spec, "dev.maker", "review.writer");
    expect(valid(changed).errors).toEqual([]);
    expect(changed.pods.find(p => p.id === "review")!.edges).toEqual([
      { kind: "can_observe", from: "reader", to: "writer" },
    ]);
    expect(changed.edges).toEqual([{ kind: "delegates_to", from: "review.writer", to: "dev.stays" }]);
    expect(spec.pods[0]!.members.map(m => m.id)).toEqual(["maker", "stays"]);
  });

  it.each(["dev.writer", "build.writer"])("preserves canonical escalation targets when moving to %s", after => {
    const spec: RigSpec = { version: "1", name: "demo", pods: [
      { id: "dev", label: "Development", members: [member("maker")], edges: [
        { kind: "escalates_to", from: "maker", to: "operator-agent@kernel" },
        { kind: "can_observe", from: "maker", to: "maker" },
      ] },
    ], edges: [] };
    expect(valid(spec).errors).toEqual([]);
    const changed = renamedRigSpec(spec, "dev.maker", after);
    expect(valid(changed).errors).toEqual([]);
    expect([...changed.pods[0]!.edges, ...changed.edges].filter(e => e.kind === "escalates_to").map(e => e.to)).toEqual(["operator-agent@kernel"]);
    expect(changed.pods[0]!.edges).toContainEqual({ kind: "can_observe", from: "writer", to: "writer" });
    expect(changed.edges.filter(e => e.kind !== "escalates_to")).toEqual([]);
  });
});
