import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "yaml";
import {
  applyMissionCompositionEdits,
  planMissionMembershipAdd,
  planMissionMembershipRemove,
  planMissionMembershipSetActive,
} from "../src/lib/scope/mission-composition.js";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "mission-composition-")); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function mission(name: string): string {
  const dir = path.join(root, name);
  for (const slice of ["01-first", "02-second"]) {
    const at = path.join(dir, "slices", slice);
    fs.mkdirSync(at, { recursive: true });
    fs.writeFileSync(path.join(at, "slice.yaml"), "kind: slice\n");
  }
  fs.writeFileSync(path.join(dir, "mission.yaml"), "kind: mission\ncomposition:\n  slices: []\n");
  return dir;
}

const read = (dir: string) => fs.readFileSync(path.join(dir, "mission.yaml"), "utf8");

describe("mission composition planning snapshots", () => {
  it("refuses a stale plan without dropping another writer's member; a fresh retry preserves both", () => {
    const dir = mission("single");
    const stale = planMissionMembershipAdd(dir, "slices/01-first/slice.yaml", 10)!;
    const concurrent = planMissionMembershipAdd(dir, "slices/02-second/slice.yaml", 20)!;
    applyMissionCompositionEdits([concurrent]);
    const newer = read(dir);

    expect(() => applyMissionCompositionEdits([stale])).toThrow("changed since this edit was planned");
    expect(read(dir)).toBe(newer);
    expect(fs.readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false);

    applyMissionCompositionEdits([planMissionMembershipAdd(dir, "slices/01-first/slice.yaml", 10)!]);
    expect(read(dir)).toContain("slices/01-first/slice.yaml");
    expect(read(dir)).toContain("slices/02-second/slice.yaml");
  });

  it("checks all originals before publishing any member of a multi-mission batch", () => {
    const first = mission("first");
    const second = mission("second");
    const edits = [first, second].map((dir) => planMissionMembershipAdd(dir, "slices/01-first/slice.yaml", 10)!);
    applyMissionCompositionEdits([planMissionMembershipAdd(second, "slices/02-second/slice.yaml", 20)!]);
    const firstBefore = read(first);
    const secondBefore = read(second);

    expect(() => applyMissionCompositionEdits(edits)).toThrow("changed since this edit was planned");
    expect(read(first)).toBe(firstBefore);
    expect(read(second)).toBe(secondBefore);
    for (const dir of [first, second]) expect(fs.readdirSync(dir).some((name) => name.endsWith(".tmp"))).toBe(false);
  });
});

describe("mission composition keeps authored entries", () => {
  const authored = `kind: mission
composition:
  slices:
    # Phase 1: agreed with the customer
    - ref: slices/01-first/slice.yaml # owner: Bob
      note: ask legal before the release and wait for the written answer, because the last one took two weeks to arrive
      order: 10
      active: true
    # Phase 2: waits for the contract
    - ref: slices/02-second/slice.yaml
      order: 20 # leave room before this one
`;
  let dir: string;
  beforeEach(() => {
    dir = mission("authored");
    fs.mkdirSync(path.join(dir, "slices", "03-third"));
    fs.writeFileSync(path.join(dir, "slices", "03-third", "slice.yaml"), "kind: slice\n");
    fs.writeFileSync(path.join(dir, "mission.yaml"), authored);
  });

  it("adds a member without touching the others", () => {
    const added = "    - ref: slices/03-third/slice.yaml\n      order: 30\n      active: true\n";
    expect(planMissionMembershipAdd(dir, "slices/03-third/slice.yaml")!.updated).toBe(authored + added);
  });

  it("puts a member with an earlier order between the others", () => {
    const added = "    - ref: slices/03-third/slice.yaml\n      order: 15\n      active: true\n";
    const at = authored.indexOf("    # Phase 2");
    expect(planMissionMembershipAdd(dir, "slices/03-third/slice.yaml", 15)!.updated)
      .toBe(authored.slice(0, at) + added + authored.slice(at));
  });

  it("changes only the active flag it was asked to change", () => {
    expect(planMissionMembershipSetActive(dir, "slices/01-first/slice.yaml", false)!.updated)
      .toBe(authored.replace("active: true", "active: false"));
    expect(planMissionMembershipSetActive(dir, "slices/02-second/slice.yaml", false)!.updated)
      .toBe(`${authored}      active: false\n`);
  });

  it("changes an active flag written as an alias", () => {
    const manifest = "off: &off false\nkind: mission\ncomposition:\n  slices:\n    - ref: slices/01-first/slice.yaml\n      order: 10\n      active: *off\n";
    fs.writeFileSync(path.join(dir, "mission.yaml"), manifest);
    expect(planMissionMembershipSetActive(dir, "slices/01-first/slice.yaml", true)!.updated)
      .toBe(manifest.replace("active: *off", "active: true"));
  });

  it.each([
    ["the anchor", "slices/01-first/slice.yaml", "slices/02-second/slice.yaml"],
    ["the alias", "slices/02-second/slice.yaml", "slices/01-first/slice.yaml"],
  ])("leaves the other member active when the one with %s is switched off or removed", (_, ref, other) => {
    fs.writeFileSync(path.join(dir, "mission.yaml"),
      "kind: mission\ncomposition:\n  slices:\n    - ref: slices/01-first/slice.yaml\n      order: 10\n      active: &on true\n    - ref: slices/02-second/slice.yaml\n      order: 20\n      active: *on\n");
    const slices = (updated: string) => (parse(updated) as { composition: { slices: { ref: string; active: boolean }[] } }).composition.slices;
    expect(slices(planMissionMembershipSetActive(dir, ref, false)!.updated).map((s) => [s.ref, s.active]).sort())
      .toEqual([[ref, false], [other, true]].sort());
    expect(slices(planMissionMembershipRemove(dir, ref)!.updated).map((s) => [s.ref, s.active])).toEqual([[other, true]]);
  });

  it("keeps the entries as written when an alias has nothing to do with them", () => {
    const manifest = `label: &label release\ncopy: *label\n${authored}`;
    fs.writeFileSync(path.join(dir, "mission.yaml"), manifest);
    expect(planMissionMembershipSetActive(dir, "slices/01-first/slice.yaml", false)!.updated)
      .toBe(manifest.replace("active: true", "active: false"));
  });

  it("keeps a value outside the list that is an alias to one inside", () => {
    fs.writeFileSync(path.join(dir, "mission.yaml"),
      "kind: mission\ncomposition:\n  slices:\n    - ref: slices/01-first/slice.yaml # owner: Bob\n      order: 10\n      active: &on true\nready: *on\n");
    const off = planMissionMembershipSetActive(dir, "slices/01-first/slice.yaml", false)!.updated;
    expect(off).toContain("# owner: Bob");
    expect(parse(off)).toMatchObject({ composition: { slices: [{ active: false }] }, ready: true });
    expect((parse(planMissionMembershipRemove(dir, "slices/01-first/slice.yaml")!.updated) as { ready: boolean }).ready).toBe(true);
  });

  it("writes a real false over an active flag with a string tag", () => {
    fs.writeFileSync(path.join(dir, "mission.yaml"),
      "kind: mission\ncomposition:\n  slices:\n    - ref: slices/01-first/slice.yaml\n      order: 10\n      active: !!str true # agreed\n");
    const off = planMissionMembershipSetActive(dir, "slices/01-first/slice.yaml", false)!.updated;
    expect(off).toContain("active: false # agreed");
  });

  it("removes a member and keeps the others as written", () => {
    expect(planMissionMembershipRemove(dir, "slices/02-second/slice.yaml")!.updated)
      .toBe(authored.slice(0, authored.indexOf("    # Phase 2")));
  });

  it("writes the first member of an empty list as a block entry", () => {
    expect(planMissionMembershipAdd(mission("empty"), "slices/01-first/slice.yaml")!.updated)
      .toBe("kind: mission\ncomposition:\n  slices:\n    - ref: slices/01-first/slice.yaml\n      order: 10\n      active: true\n");
  });
});
