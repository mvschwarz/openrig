// rig ps --nodes names running seats whose rig command isn't the daemon's: one line per stale or broken seat under the
// table, one line counting the unknown ones, and the served state in the compact JSON. A current seat adds nothing.
import { describe, expect, it } from "vitest";
import { compactNodeProjection, seatRigLines, sshPsOutputOnHost, type NodeEntry } from "../src/commands/ps.js";
import type { SeatRigState } from "../src/lib/seat-rig-cli.js";

const OLD = "/opt/openrig/0.7.27/lib/node_modules/@openrig/cli/dist/index.js";
const NEW = "/opt/openrig/0.8.4/lib/node_modules/@openrig/cli/dist/index.js";
const NEXT = `rig seat restart 'dev.worker@team' --keep-conversation --reason "<why>" --restart-anyway`;

function node(session: string, seatRig?: SeatRigState): NodeEntry {
  return {
    rigId: "rig-1", rigName: "team", logicalId: `dev.${session}`, podId: null, canonicalSessionName: `${session}@team`, nodeKind: "agent",
    runtime: "claude-code", model: null, sessionStatus: "running", startupStatus: "ready", restoreOutcome: "n-a", lifecycleState: "running",
    tmuxAttachCommand: null, resumeCommand: null, latestError: null, ...(seatRig ? { seatRig } : {}),
  };
}

const stale: SeatRigState = { state: "stale", seatCli: OLD, seatVersion: "0.7.27", daemonCli: NEW, daemonVersion: "0.8.4", nextStep: NEXT };
const broken: SeatRigState = { state: "broken", seatCli: OLD, why: `its rig link points to ${OLD}, which no longer exists`, daemonCli: NEW, daemonVersion: null, nextStep: NEXT };
const unknown: SeatRigState = { state: "unknown", cause: "not_recorded", why: "no launch record says which rig command it was given" };
const current: SeatRigState = { state: "current", cli: NEW, version: "0.8.4" };

describe("rig ps --nodes: seats whose rig command isn't the daemon's", () => {
  it("gives an ssh host's forwarded rig ps that host's --host on each rig restart, in JSON and in text, once", () => {
    const remote = [{ ...node("worker", stale) }, { ...node("runner", { ...stale, nextStep: "Relaunch this seat." }) }, { ...node("lead", current) }];
    const json = JSON.parse(sshPsOutputOnHost(`${JSON.stringify(remote, null, 2)}\n`, "ssh-b", true)) as NodeEntry[];
    expect((json[0]!.seatRig as { nextStep: string }).nextStep).toBe(`${NEXT} --host 'ssh-b'`);
    expect((json[1]!.seatRig as { nextStep: string }).nextStep).toBe("Relaunch this seat.");
    expect(json[2]!.seatRig).toEqual(current);
    const lines = seatRigLines([node("worker", stale), node("runner", { ...stale, nextStep: "Relaunch this seat." })]);
    const text = sshPsOutputOnHost(`header\n${lines.join("\n")}\n`, "ssh-b", false);
    expect(text).toBe(`header\n${lines[0]} --host 'ssh-b'\n${lines[1]}\n`);
    expect(sshPsOutputOnHost(text, "ssh-b", false)).toBe(text);
    // The compact page's `entries`, its other fields kept.
    const page = JSON.parse(sshPsOutputOnHost(JSON.stringify({ entries: remote, totalNodes: 3, truncated: false }), "ssh-b", true));
    expect(page.entries[0].seatRig.nextStep).toBe(`${NEXT} --host 'ssh-b'`);
    expect(page).toMatchObject({ totalNodes: 3, truncated: false });
    // Output with no rig restart in it passes through byte for byte.
    expect(sshPsOutputOnHost('[{"rigName":"r1"}]\n', "ssh-b", true)).toBe('[{"rigName":"r1"}]\n');
  });

  it("prints one line per stale or broken seat with versions, paths and the next step, and beside them one count for unknown seats", () => {
    expect(seatRigLines([node("worker", stale), node("review", broken), node("lead", current), node("helper", unknown), node("aide", unknown), node("old-daemon")])).toEqual([
      `Rig command (worker@team): stale: it runs rig 0.7.27 at ${OLD}, not the daemon's rig 0.8.4 at ${NEW}. Next step: ${NEXT}`,
      `Rig command (review@team): broken: its rig link points to ${OLD}, which no longer exists; the daemon's is rig (version unknown) at ${NEW}. Next step: ${NEXT}`,
      "Rig command: unknown for 2 running seats (rig ps reads only what a seat's launch recorded); rig doctor reads them live.",
    ]);
    expect(seatRigLines([node("lead", current), node("old-daemon")])).toEqual([]);
  });

  it("says a seat read from an HTTP host is restarted on that host, since --host reaches only an ssh host", () => {
    const plain: SeatRigState = { ...stale, nextStep: "Relaunch this seat so its agent starts with the daemon's rig command." };
    expect(seatRigLines([node("worker", stale), node("review", broken), node("runner", plain), node("lead", current), node("helper", unknown)], "other-host")).toEqual([
      `Rig command (worker@team): stale: it runs rig 0.7.27 at ${OLD}, not the daemon's rig 0.8.4 at ${NEW}. Next step: on host other-host: ${NEXT}`,
      `Rig command (review@team): broken: its rig link points to ${OLD}, which no longer exists; the daemon's is rig (version unknown) at ${NEW}. Next step: on host other-host: ${NEXT}`,
      `Rig command (runner@team): stale: it runs rig 0.7.27 at ${OLD}, not the daemon's rig 0.8.4 at ${NEW}. Next step: on host other-host: ${plain.nextStep}`,
      "Rig command: unknown for 1 running seat (rig ps reads only what a seat's launch recorded); rig doctor on host other-host reads it live.",
    ]);
    // Read from this machine's daemon, the lines are as before.
    expect(seatRigLines([node("worker", stale)])).toEqual([
      `Rig command (worker@team): stale: it runs rig 0.7.27 at ${OLD}, not the daemon's rig 0.8.4 at ${NEW}. Next step: ${NEXT}`,
    ]);
  });

  it("prints no count for unknown seats when no seat is stale or broken: no upgrade is under way", () => {
    expect(seatRigLines([node("lead", current), node("helper", unknown), node("aide", unknown)])).toEqual([]);
    expect(seatRigLines([node("helper", unknown)])).toEqual([]);
  });

  it("carries a stale, broken or unknown state in the compact JSON, and leaves a current one to --full", () => {
    const [worker, review, helper, lead, older] = compactNodeProjection([node("worker", stale), node("review", broken), node("helper", unknown), node("lead", current), node("old-daemon")]);
    expect(worker).toMatchObject({ seatRig: stale });
    expect(review).toMatchObject({ seatRig: broken });
    expect(helper).toMatchObject({ seatRig: unknown });
    expect(lead).not.toHaveProperty("seatRig");
    expect(older).not.toHaveProperty("seatRig");
  });
});
