// OPR.0.5.3.5 RECAP atom (mini-req 7 / Q2 + Q2-Amendment 1) — the seat recap
// store: the AUTHORED recap (decisions-with-rationale, written by the outgoing
// occupant at the boundary) extending the shipped from-record boot recap's
// name per the Q2 unify-what-exists ruling. Seat-homed beside LEARNED;
// SUPERSEDED-CHAIN retention under the seat directory (newest is current,
// predecessors kept, cleaned by seat-directory lifecycle, never a librarian);
// the authoring contract validated ADVISORY on its CHECKABLE subset — findings
// flag for review, never gate a handover (the D2 pattern: prose shape must not
// block a boundary).

import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeSeatRecap, writeSeatRecapAt, resolveAuthoredRecapPointer, listRecapChain, validateRecapContract } from "../src/domain/context-packs/seat-recap-store.js";
import { buildRestorePacket } from "../src/domain/seat-handover-service.js";

const GOOD_RECAP = [
  "## Recent Decisions",
  "We chose X because Y outweighed Z at the time.",
  "UNVERIFIED: the Z cost figure came second-hand from the ops channel.",
  "## Open Threads",
  "Derive the live count with `rig queue list --mine` rather than trusting this snapshot.",
].join("\n");

let seatDir: string;
beforeEach(() => { seatDir = mkdtempSync(join(tmpdir(), "s05-recap-")); });
afterEach(() => rmSync(seatDir, { recursive: true, force: true }));

describe("writeSeatRecap — superseded-chain retention (Q2-Amendment 1(b))", () => {
  it.each(["##", "##\n### Child\nchild prose", "###", "#", "#\n### Next\n## Next"])("retains a recap containing the blank heading boundary %j", async (heading) => {
    await writeSeatRecap({ seatDir, content: GOOD_RECAP, now: () => 1 });
    const content = `## Recent Decisions\nOwned decision\n${heading}\nUnaddressed prose\n`;
    await writeSeatRecap({ seatDir, content, now: () => 2 });
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf-8")).toBe(content);
    const chain = listRecapChain(seatDir);
    expect(chain).toHaveLength(1);
    expect(readFileSync(chain[0]!.path, "utf-8")).toBe(GOOD_RECAP);
  });

  it("still refuses a named unaddressable heading after a blank boundary", async () => {
    await writeSeatRecap({ seatDir, content: GOOD_RECAP, now: () => 1 });
    await expect(writeSeatRecap({ seatDir, content: "##\n### ???\nunaddressable title", now: () => 2 })).rejects.toThrow(/unaddressable-header/);
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf-8")).toBe(GOOD_RECAP);
    expect(listRecapChain(seatDir)).toHaveLength(0);
  });

  it("first write creates RECAP.md; a second write supersedes the first INTO the chain, byte-preserved", async () => {
    let t = 1000;
    await writeSeatRecap({ seatDir, content: "## Recent Decisions\nfirst era", now: () => t });
    t = 2000;
    await writeSeatRecap({ seatDir, content: GOOD_RECAP, now: () => t });
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf-8")).toBe(GOOD_RECAP);
    const chain = listRecapChain(seatDir);
    expect(chain).toHaveLength(1);
    expect(readFileSync(chain[0]!.path, "utf-8")).toBe("## Recent Decisions\nfirst era");
    // The chain lives UNDER the seat directory (seat-directory lifecycle owns
    // cleanup) and its names sort by supersession time.
    expect(chain[0]!.path.startsWith(seatDir)).toBe(true);
  });

  it("three eras: the chain lists oldest-first and the current file is always the newest", async () => {
    let t = 1;
    for (const era of ["one", "two", "three"]) {
      await writeSeatRecap({ seatDir, content: `## Recent Decisions\n${era}`, now: () => t++ });
    }
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf-8")).toContain("three");
    const chain = listRecapChain(seatDir);
    expect(chain.map((c) => readFileSync(c.path, "utf-8"))).toEqual([
      "## Recent Decisions\none",
      "## Recent Decisions\ntwo",
    ]);
  });

  it("r1 F1: SAME-MILLISECOND supersessions lose NOTHING — every predecessor stays byte-preserved", async () => {
    // r1's constructed break: renameSync onto an existing path REPLACES it, so
    // two supersessions in one millisecond overwrote the first chain entry —
    // the retention contract (byte-preserved, cleaned only by lifecycle)
    // inverted, silently. now is INJECTABLE, so programmatic callers collide
    // deterministically, not rarely.
    let t = 5000;
    await writeSeatRecap({ seatDir, content: "## Decisions\nv1", now: () => t });
    t = 7777;
    await writeSeatRecap({ seatDir, content: "## Decisions\nv2", now: () => t });
    await writeSeatRecap({ seatDir, content: "## Decisions\nv3", now: () => t }); // same ms
    const chain = listRecapChain(seatDir);
    expect(chain).toHaveLength(2);
    const bodies = chain.map((c) => readFileSync(c.path, "utf-8"));
    expect(bodies).toContain("## Decisions\nv1");
    expect(bodies).toContain("## Decisions\nv2");
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf-8")).toBe("## Decisions\nv3");
  });

  it("r1 bonus property (pinned at their ask): a write that FAILS the gate leaves the current recap AND the chain untouched", async () => {
    await writeSeatRecap({ seatDir, content: "## Decisions\nstanding era", now: () => 1 });
    await expect(writeSeatRecap({ seatDir, content: "## Same\na\n## Same\nb", now: () => 2 })).rejects.toThrow();
    expect(readFileSync(join(seatDir, "RECAP.md"), "utf-8")).toBe("## Decisions\nstanding era");
    expect(listRecapChain(seatDir)).toHaveLength(0);
  });

  it("the current recap stays addressable: an unaddressable write is REJECTED loud (it could never compose)", async () => {
    // The recap is composed BY ADDRESS (seat:RECAP.md#...) — a recap that
    // cannot resolve would fail every handover profile downstream, silently
    // late. This is the one non-advisory gate, and it is structural, not
    // prose-shaped: duplicate header paths / unterminated fences.
    await expect(writeSeatRecap({ seatDir, content: "## Same\na\n## Same\nb", now: () => 1 }))
      .rejects.toThrow(/duplicate|addressab/i);
  });
});

describe("validateRecapContract — the CHECKABLE subset, advisory findings (Q2 authoring contract)", () => {
  it("a contract-shaped recap yields no findings", () => {
    expect(validateRecapContract(GOOD_RECAP)).toEqual([]);
  });

  it("flags a missing decisions section — conclusions without decisions is the lossy handoff shape", () => {
    const findings = validateRecapContract("## Status\nall done, trust me");
    expect(findings.some((f) => f.kind === "no-decisions-section")).toBe(true);
  });

  it("flags a lowercase/variant unverified marker — one bad fact poisons every future turn, the marker must be findable", () => {
    const findings = validateRecapContract("## Recent Decisions\nchose X because Y.\n(unverified: the Y figure)");
    expect(findings.some((f) => f.kind === "nonstandard-unverified-marker")).toBe(true);
  });

  it("findings NEVER throw — the contract advises, the boundary is not blocked on prose shape", () => {
    expect(() => validateRecapContract("free prose, no headers at all")).not.toThrow();
  });
});

// BUILD FOLLOW-UP (r1 verdict bb00e850 obs; orch-lead row 17015088) — the
// seat-ref parsing unifies on the CANONICAL parseSessionName (first-@ split,
// the documented greedy-rig ruling) instead of a second lastIndexOf parser.
// The safety floor is preserved: unresolved/mismatched refs fail with a
// LABELED path, never a fuzzy match onto another seat.
describe("resolveAuthoredRecapPointer — one-home seat-ref parsing (canonical parseSessionName)", () => {
  it("reports a missing tree in the actual handover packet and the write path creates it", async () => {
    const rigDir = join(seatDir, "rigs", "r1");
    const expectedDir = join(rigDir, "seats", "s1");
    mkdirSync(rigDir, { recursive: true });
    const result = resolveAuthoredRecapPointer("s1@r1", seatDir);
    expect(result).toHaveProperty("absentReason");
    if (!("absentReason" in result)) throw new Error("expected absent recap");
    const packet = buildRestorePacket({ seatRef: "s1@r1", reason: "handover", departingSession: "s1@r1", handoverAt: "2026-01-01T00:00:00Z", capturedContext: "", authoredRecapAbsentReason: result.absentReason });
    expect(packet).toContain(`no seat tree at ${expectedDir}`);
    expect(packet).toContain("rig context recap-write");
    expect(packet).not.toContain("predecessor never wrote");
    await writeSeatRecapAt({ topologyRoot: seatDir, rig: "r1", seat: "s1", content: GOOD_RECAP });
    expect(resolveAuthoredRecapPointer("s1@r1", seatDir)).toEqual({ address: "seat:RECAP.md", chainLength: 0 });
  });

  it("distinguishes an existing tree with a missing recap without claiming its history", () => {
    const expectedDir = join(seatDir, "rigs", "r1", "seats", "s1");
    mkdirSync(expectedDir, { recursive: true });
    const result = resolveAuthoredRecapPointer("s1@r1", seatDir);
    expect(result).toEqual({ absentReason: expect.stringContaining(`seat tree exists at ${expectedDir}, but no RECAP.md`) });
    expect(JSON.stringify(result)).toContain("rig context recap-write");
    expect(JSON.stringify(result)).not.toMatch(/predecessor|never wrote|first generation/);
  });

  it("two-part canonical ref resolves the seat dir (local control)", async () => {
    const { resolveAuthoredRecapPointer } = await import("../src/domain/context-packs/seat-recap-store.js");
    const { mkdirSync: mkd, writeFileSync: wf } = await import("node:fs");
    mkd(join(seatDir, "rigs", "r1", "seats", "s1"), { recursive: true });
    wf(join(seatDir, "rigs", "r1", "seats", "s1", "RECAP.md"), "## Recent Decisions\nx");
    const res = resolveAuthoredRecapPointer("s1@r1", seatDir);
    expect(res).toEqual({ address: "seat:RECAP.md", chainLength: 0 });
  });

  it("HOST-QUALIFIED three-part ref: seat is the FIRST segment (canonical first-@ split), degrading LABELED with the path tried", async () => {
    // The discriminator: lastIndexOf('@') read seat='s1@r1' rig='host-x'; the
    // canonical split reads member='s1' rig='r1@host-x' (greedy-rig BY DESIGN).
    // Either way no directory exists — but the labeled path must reflect the
    // CANONICAL parse so the absence text points at the true shape.
    const { resolveAuthoredRecapPointer } = await import("../src/domain/context-packs/seat-recap-store.js");
    const res = resolveAuthoredRecapPointer("s1@r1@host-x", seatDir);
    expect("absentReason" in res).toBe(true);
    const reason = (res as { absentReason: string }).absentReason;
    expect(reason).toContain(join("rigs", "r1@host-x", "seats", "s1"));
  });

  it("a malformed ref is a LABELED absence naming the parse verdict — never a throw, never a guess", async () => {
    const { resolveAuthoredRecapPointer } = await import("../src/domain/context-packs/seat-recap-store.js");
    for (const bad of ["noatsign", "@r1", "s1@"]) {
      const res = resolveAuthoredRecapPointer(bad, seatDir);
      expect("absentReason" in res).toBe(true);
      expect((res as { absentReason: string }).absentReason).toContain(bad);
    }
  });
});
