import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { installingPersonName, localStudioIdentity, registerInstallingPerson, teamFolderRoots } from "../src/domain/studio-local-identity.js";
import { addHumanFragment } from "../src/domain/gateway/human-registry.js";
import { readParticipantsFile } from "../src/domain/gateway/participants.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });
function fixture() {
  const db = createFullTestDb();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "studio-identity-"));
  cleanups.push(() => { db.close(); fs.rmSync(home, { recursive: true, force: true }); });
  return { repo: new RigRepository(db), home };
}
function human(home: string, id: string) {
  const result = addHumanFragment({ entityId: id, displayName: id, address: `${id}@external`, class: "human", connectorBindings: [], prefs: { deliveryClass: "B" } }, home);
  expect(result.ok).toBe(true);
}

// The folders the person's teams work in, named by team, as Studio Files roots. The kernel's seats aren't a team.
describe("the teams' working folders", () => {
  it("lists each team's agent folders with the team, once each; the kernel and a terminal add none", () => {
    const { repo } = fixture();
    expect(teamFolderRoots(repo)).toEqual([]);
    const altitude = repo.createRig("altitude");
    repo.addNode(altitude.id, "dev.build", { runtime: "claude-code", cwd: "/home/owner/altitude/project" });
    repo.addNode(altitude.id, "dev.review", { runtime: "codex", cwd: "/home/owner/altitude/project/" });
    repo.addNode(altitude.id, "dev.docs", { runtime: "codex", cwd: "/srv/docs" });
    repo.addNode(altitude.id, "dev.shell", { runtime: "terminal", cwd: "/tmp" });
    const kernel = repo.createRig("kernel");
    repo.addNode(kernel.id, "operator.agent", { runtime: "claude-code", cwd: "/home/owner" });
    expect(teamFolderRoots(repo)).toEqual([
      { folder: "/home/owner/altitude/project", team: "altitude" }, { folder: "/srv/docs", team: "altitude" },
    ]);
  });
});

describe("Studio follows the Core's own topology and registered people", () => {
  it("starts without inventing a seat or person, then discovers a newly created rig", () => {
    const { repo, home } = fixture();
    expect(localStudioIdentity(repo, home)).toEqual({});
    const rig = repo.createRig("project");
    repo.addNode(rig.id, "team.builder", { runtime: "codex" });
    human(home, "owner");
    expect(localStudioIdentity(repo, home)).toEqual({ lead: "team-builder@project", customer: "owner@external", ownerName: "owner" });
  });
  it("uses the kernel operator when the kernel has no advisor, and ignores infrastructure terminals", () => {
    const { repo, home } = fixture();
    const project = repo.createRig("project");
    repo.addNode(project.id, "dev.shell", { runtime: "terminal" });
    repo.addNode(project.id, "dev.builder", { runtime: "codex" });
    const kernel = repo.createRig("kernel");
    repo.addNode(kernel.id, "operator.agent", { runtime: "codex" });
    expect(localStudioIdentity(repo, home).lead).toBe("operator-agent@kernel");
  });
  it("leads with the kernel's advisor, the agent the person talks to, over the operator working in the background", () => {
    const { repo, home } = fixture();
    const project = repo.createRig("project");
    repo.addNode(project.id, "dev.builder", { runtime: "codex" });
    const kernel = repo.createRig("kernel");
    repo.addNode(kernel.id, "operator.agent", { runtime: "codex" });
    repo.addNode(kernel.id, "advisor.lead", { runtime: "claude-code" });
    expect(localStudioIdentity(repo, home).lead).toBe("advisor-lead@kernel");
  });
  it("never takes another rig's advisor.lead as this Studio's lead", () => {
    const { repo, home } = fixture();
    const project = repo.createRig("project");
    repo.addNode(project.id, "advisor.lead", { runtime: "codex" });
    const kernel = repo.createRig("kernel");
    repo.addNode(kernel.id, "operator.agent", { runtime: "codex" });
    expect(localStudioIdentity(repo, home).lead).toBe("operator-agent@kernel");
  });
  it("does not attribute sends to the first of several people without a default", () => {
    const { repo, home } = fixture();
    human(home, "alice"); human(home, "bob");
    expect(localStudioIdentity(repo, home).customer).toBeUndefined();
  });
  it("keeps the local UI usable when people cannot be read without inventing a sender", () => {
    const { repo, home } = fixture();
    const rig = repo.createRig("project"); repo.addNode(rig.id, "team.builder", { runtime: "codex" });
    human(home, "owner");
    fs.writeFileSync(path.join(home, "gateway/humans/owner.yaml"), "invalid: true\n");
    const identity = localStudioIdentity(repo, home);
    expect(identity.lead).toBe("team-builder@project");
    expect(identity.customer).toBeUndefined();
    expect(identity.peopleError).toBeTruthy();
  });

  it("registers the installing person as the default on a fresh home, so the Studio's first message has a sender", async () => {
    const { repo, home } = fixture();
    expect(await registerInstallingPerson(home, () => "Sam Rivera")).toEqual({ registered: "Sam Rivera" });
    expect(localStudioIdentity(repo, home)).toEqual({ customer: "owner@external", ownerName: "Sam Rivera" });
    const side = readParticipantsFile(home);
    expect(side.ok && side.file.default).toBe("owner");
    const receipts = fs.readFileSync(path.join(home, "state/human-channel-operations.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(receipts.map(r => [r.actor, r.subject, r.effect])).toEqual([["openrig-daemon@system", "owner@external", "started"], ["openrig-daemon@system", "owner@external", "applied"]]);
  });
  it("never adds a second person or changes one already registered", async () => {
    const { repo, home } = fixture();
    human(home, "alice");
    const file = path.join(home, "gateway/humans/alice.yaml");
    const before = fs.readFileSync(file, "utf8");
    expect(await registerInstallingPerson(home, () => "Sam Rivera")).toEqual({});
    expect(fs.existsSync(path.join(home, "gateway/humans/owner.yaml"))).toBe(false);
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(localStudioIdentity(repo, home).ownerName).not.toBe("Sam Rivera");
  });
  it("registers once: a second start leaves the person as the first start wrote them", async () => {
    const { home } = fixture();
    await registerInstallingPerson(home, () => "Sam Rivera");
    const file = path.join(home, "gateway/humans/owner.yaml");
    const before = fs.readFileSync(file, "utf8");
    expect(await registerInstallingPerson(home, () => "Someone Else")).toEqual({});
    expect(fs.readFileSync(file, "utf8")).toBe(before);
  });
  it("writes nothing when the registered people can't be read", async () => {
    const { home } = fixture();
    human(home, "owner");
    fs.writeFileSync(path.join(home, "gateway/humans/owner.yaml"), "invalid: true\n");
    expect(await registerInstallingPerson(home, () => "Sam Rivera")).toEqual({});
    expect(fs.readFileSync(path.join(home, "gateway/humans/owner.yaml"), "utf8")).toBe("invalid: true\n");
  });
  it("names the installing person by login name when the account has no full name to read", () => {
    expect(installingPersonName({ username: "no-such-login-x9", uid: 2147483646 }, "linux")).toBe("no-such-login-x9");
    expect(installingPersonName({ username: "no-such-login-x9", uid: 2147483646 }, "darwin")).toBe("no-such-login-x9");
  });

  it("keeps the known lead when directory enumeration fails after a readable person", () => {
    const { repo, home } = fixture();
    const rig = repo.createRig("project"); repo.addNode(rig.id, "team.builder", { runtime: "codex" });
    human(home, "owner");
    expect(localStudioIdentity(repo, home).customer).toBe("owner@external");
    const directory = path.join(home, "gateway/humans");
    fs.rmSync(directory, { recursive: true }); fs.writeFileSync(directory, "not a directory");
    for (let attempt = 0; attempt < 2; attempt++) {
      const identity = localStudioIdentity(repo, home);
      expect(identity.lead).toBe("team-builder@project");
      expect(identity.customer).toBeUndefined();
      expect(identity.peopleError).toBeTruthy();
    }
  });

});
