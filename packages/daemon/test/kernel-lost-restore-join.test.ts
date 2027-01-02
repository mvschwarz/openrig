// #1078 — what a manual `rig up kernel --existing` does while daemon start is restoring the kernel.
// The same restore waits for the running one and reports its outcome; a request for something else
// (a different non-interruptive choice, plan) is not merged. An explicit request after an operator correction
// replaces only startup's exact corrected occupant. Real SQLite, reconcile, restore and HTTP
// routes; terminal and provider I/O are fixtures, with the automatic launch held at a gate.
// Derived from dev-review's boundary reproductions in its reviews of bc72e6bf and 0bd8f934.

import { describe, it, expect } from "vitest";
import { corrected, external, heldRestore, name, released, token } from "./helpers/held-kernel-restore.js";

describe("manual up while daemon start restores the kernel", () => {
  it.each([[false, "during"], [true, "during"], [false, "after"], [true, "after"]] as const)("an equal non-interruptive choice (%s) joins %s startup restore", async (nonInterruptive, when) => {
    const h = await heldRestore({ at: "create", nonInterruptive });
    try {
      if (when === "after") await h.finish();
      let settled = false;
      const request = h.up({ nonInterruptive }).then(response => { settled = true; return response; });
      if (when === "during") {
        await new Promise(r => setTimeout(r, 20));
        expect(settled).toBe(false);
        await h.finish();
      }
      const response = await request;
      const body = await response.json();
      expect(response.status, JSON.stringify(body)).toBe(200);
      expect(body).toMatchObject({ status: "restored", rigResult: "fully_restored" });
      expect(body.warnings.join(" ")).toContain("no second restore was started");
      expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
      expect(h.tmux.killSession).not.toHaveBeenCalled();
      expect(h.db.prepare("SELECT non_interruptive FROM rigs WHERE id = ?").get(h.rig.id)).toEqual({ non_interruptive: nonInterruptive ? 1 : 0 });
    } finally { h.close(); }
  });

  it.each([[false, "during"], [true, "during"], [false, "after"], [true, "after"]] as const)("a different launch choice from %s refuses %s startup restore", async (saved, when) => {
    const h = await heldRestore({ at: "create", nonInterruptive: saved });
    try {
      if (when === "after") await h.finish();
      const request = h.up({ nonInterruptive: !saved });
      if (when === "during") await h.finish();
      const response = await request;
      expect(response.status).toBe(409);
      expect((await response.json()).error).toMatch(/launch choice.*unchanged.*Stop the rig.*rerun/);
      expect(h.db.prepare("SELECT non_interruptive FROM rigs WHERE id = ?").get(h.rig.id)).toEqual({ non_interruptive: saved ? 1 : 0 });
      expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
      expect(h.tmux.killSession).not.toHaveBeenCalled();
    } finally { h.close(); }
  });

  it.each([false, true])("rechecks an initially equal choice (%s) after waiting for automatic restore", async saved => {
    const h = await heldRestore({ at: "create", nonInterruptive: saved });
    try {
      const request = h.up({ nonInterruptive: saved });
      await new Promise(r => setTimeout(r, 20));
      h.db.prepare("UPDATE rigs SET non_interruptive = ? WHERE id = ?").run(saved ? 0 : 1, h.rig.id);
      await h.finish();
      const response = await request;
      expect(response.status).toBe(409);
      expect((await response.json()).error).toMatch(/launch choice.*unchanged/);
      expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
      expect(h.tmux.killSession).not.toHaveBeenCalled();
    } finally { h.close(); }
  });

  // The restore leaves an unclaimed or external seat alone. A manual up gets its outcome while that seat is as the restore
  // found it, not advice to run `rig down`; once the seat changed in any way, the outcome no longer describes the rig.
  describe.each(["during", "after"] as const)("a seat left alone, with a manual up %s startup restore", when => {
    it.each([
      ["unclaimed", "unchanged"], ["unclaimed", "claimed"], ["unclaimed", "relaunched"], ["unclaimed", "removed"],
      ["external", "unchanged"], ["external", "another external session"], ["external", "the same name attached again"],
      ["external", "tmux"], ["external", "unclaimed"], ["external", "removed"],
    ] as const)("%s, then %s", async (kind, change) => {
      const h = await heldRestore({ at: "create", released: kind === "unclaimed", external: kind === "external" });
      try {
        // An unclaimed seat's terminal is its owner's: running or not, it says nothing about this restore.
        if (kind === "unclaimed") h.live.add(released);
        const logicalId = kind === "unclaimed" ? "released.agent" : "remote.agent";
        const { id } = h.db.prepare("SELECT id FROM nodes WHERE logical_id = ?").get(logicalId) as { id: string };
        // During the restore these are written directly: it holds the seat's lease, so the route waits for it to end.
        const unclaim = async () => {
          if (when === "during") {
            h.db.prepare("UPDATE sessions SET status = 'detached' WHERE node_id = ?").run(id);
            return h.sessionRegistry.clearBinding(id);
          }
          expect((await h.post(`/api/sessions/${encodeURIComponent(external)}/unclaim`, {})).status).toBe(200);
        };
        const attach = async (displayName: string) => {
          if (when === "during") {
            h.sessionRegistry.registerClaimedSession(id, `${displayName}@kernel`);
            return h.sessionRegistry.updateBinding(id, { attachmentType: "external_cli", externalSessionName: `${displayName}@kernel` });
          }
          expect((await h.post(`/api/rigs/${h.rig.id}/attach-self`, { logicalId, attachmentType: "external_cli", displayName })).status).toBe(201);
        };
        const bindTmux = (seat: string) => { h.live.add(seat); h.sessionRegistry.updateBinding(id, { attachmentType: "tmux", tmuxSession: seat, tmuxPane: "%1081" }); };
        const changes: Record<typeof change, () => unknown> = {
          unchanged: () => {},
          claimed: () => { h.sessionRegistry.registerClaimedSession(id, released); bindTmux(released); },
          relaunched: () => { h.sessionRegistry.updateStatus(h.sessionRegistry.registerSession(id, released).id, "running"); bindTmux(released); },
          removed: () => h.db.prepare("DELETE FROM nodes WHERE id = ?").run(id),
          "another external session": async () => { await unclaim(); await attach("next-remote"); },
          "the same name attached again": async () => { await unclaim(); await attach("remote-agent"); },
          tmux: async () => { await unclaim(); h.sessionRegistry.registerClaimedSession(id, external); bindTmux(external); },
          unclaimed: unclaim,
        };
        if (when === "after") await h.finish();
        const request = when === "during" ? h.up() : null;
        if (request) await new Promise(r => setTimeout(r, 20));
        await changes[change]();
        if (request) await h.finish();
        const response = await (request ?? h.up());
        const body = await response.json();
        if (change === "unchanged") {
          expect(response.status, JSON.stringify(body)).toBe(200);
          expect(body.warnings.join(" ")).toContain("no second restore was started");
          expect(body).toMatchObject(kind === "unclaimed"
            ? { rigResult: "fully_restored", keptDown: [{ logicalId, reason: "unclaimed, not started" }] }
            : { rigResult: "partially_restored", nodes: expect.arrayContaining([expect.objectContaining({ logicalId, status: "left_attached" })]) });
        } else {
          // The automatic restore's outcome no longer describes the rig, so the request is its own restore of the rig as it is
          // now: the seat the automatic restore launched is live, so it's left as it is and named, nothing is launched again,
          // and the automatic outcome isn't reported as this one.
          expect(response.status, JSON.stringify(body)).toBe(200);
          expect(JSON.stringify(body)).not.toContain("no second restore was started");
          expect(body.leftInPlace, JSON.stringify(body)).toContainEqual(expect.objectContaining({ logicalId: "operator.agent" }));
        }
        expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
        expect(h.tmux.killSession).not.toHaveBeenCalled();
      } finally { h.close(); }
    });
  });

  it.each(["external", "released", "sibling"] as const)("doesn't join once the seat it restored was removed from the rig (beside: %s)", async beside => {
    const h = await heldRestore({ at: "create", [beside]: true });
    try {
      await h.finish();
      h.db.prepare("DELETE FROM nodes WHERE id = ?").run(h.node.id);
      const response = await h.up();
      const body = await response.json();
      // An ordinary restore goes ahead; beside a running sibling, that sibling's live session is left as it is and named.
      expect(response.status, JSON.stringify(body)).toBe(200);
      if (beside === "sibling") expect(body.leftInPlace?.length, JSON.stringify(body)).toBe(1);
      // Either way the removed seat isn't reported as resumed.
      expect(JSON.stringify(body)).not.toContain("no second restore was started");
      expect(body.nodes ?? []).not.toContainEqual(expect.objectContaining({ logicalId: "operator.agent", status: "resumed" }));
    } finally { h.close(); }
  });

  it("a plan stays read-only and is not merged", async () => {
    const h = await heldRestore({ at: "create" });
    try {
      const before = h.snapshots();
      const response = await h.up({ plan: true });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ status: "plan", mutated: false });
      expect(h.snapshots()).toBe(before);
      await h.finish();
      expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
    } finally { h.close(); }
  });

  it("a failed automatic restore is the joined request's outcome, without rig down advice", async () => {
    const h = await heldRestore({ at: "create", launchFails: true });
    try {
      const joined = await h.upWhileHeld();
      expect(joined.settledWhileHeld).toBe(false);
      expect(joined.status, JSON.stringify(joined.body)).toBe(200);
      expect(joined.body).toMatchObject({ status: "restored", rigResult: "failed" });
      expect(joined.body.warnings[0]).toContain("no second restore was started");
      expect(JSON.stringify(joined.body)).not.toMatch(/rig down|guard_target_changed|rig_not_stopped/);
      expect((await h.automatic()).errors.length).toBeGreaterThan(0);
      await new Promise<void>(r => setImmediate(r));
      expect(h.tracker.getStatus().kernelState).toBe("bootstrap_failed");
      expect(h.tmux.createSession).toHaveBeenCalledTimes(1);
    } finally { h.close(); }
  });

  it.each([
    ["an operator's token correction", corrected, false, false],
    ["a token correction and a new snapshot of it", corrected, true, false],
    ["the same token and a new snapshot", token, true, true],
  ] as const)("after %s: joins only for the same target", async (_label, attested, snapshot, joins) => {
    const h = await heldRestore({ at: "launch" });
    try {
      const correction = await h.post(`/api/sessions/${encodeURIComponent(name)}/resume-token`,
        { token: attested, reason: "correct the current restore target" });
      expect(correction.status, JSON.stringify(await correction.clone().json())).toBe(200);
      if (snapshot) expect((await h.post(`/api/rigs/${h.rig.id}/snapshots`, { kind: "manual" })).status).toBe(201);
      const answer = await h.upWhileHeld();
      if (joins) {
        expect(answer.settledWhileHeld).toBe(false);
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        expect(answer.body).toMatchObject({ status: "restored", rigResult: "fully_restored" });
        expect(answer.body.warnings[0]).toContain("no second restore was started");
      } else {
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        expect(answer.body.nodes).toEqual([expect.objectContaining({ logicalId: "operator.agent", status: "resumed" })]);
        expect(JSON.stringify(answer.body.warnings ?? [])).not.toContain("no second restore");
        expect(h.tmux.killSession).toHaveBeenCalledWith(name);
      }
      await h.finish();
      expect(h.tmux.createSession).toHaveBeenCalledTimes(joins ? 1 : 2);
    } finally { h.close(); }
  });
});
