// Studio's SDK runs its children at fixed steps from the port Core gives it (the runtime at + 1, its providers and seat terminal
// from + 2) and refuses to start if one is taken ("studio: runtime port 51856 is in use (EADDRINUSE). Refusing to start half a
// studio."). With that port chosen by listen(0), inside the machine's ephemeral range, where a Mac hands out its connections'
// local ports in sequence, the runtime's port + 1 was taken at every start (51855/51856, 51899/51900, …); with that pair held
// while choosing, the next children were ("@openrig/studio-host port 51867", "@openrig/studio-signin port 60875", "runtime
// port 60909"), and `rig daemon start` said Studio could not start. Core now chooses Studio's ports below every default
// ephemeral range.
import { describe, expect, it } from "vitest";
import { helperPorts, STUDIO_PORT_RANGE, type HeldPort } from "../src/domain/studio-startup.js";

/** A machine where `taken` ports are held by something else and the rest are free. */
function machine(taken: Set<number>) {
  const held = new Set<number>();
  const asked: number[] = [];
  const open = async (port: number): Promise<HeldPort> => {
    asked.push(port);
    if (port === 0 || taken.has(port) || held.has(port)) {
      throw Object.assign(new Error(`listen EADDRINUSE: 127.0.0.1:${port}`), { code: "EADDRINUSE" });
    }
    held.add(port);
    return { port, close: async () => { held.delete(port); } };
  };
  return { open, held, asked };
}
const picks = (...ports: number[]) => { let i = 0; return () => ports[i++ % ports.length]!; };
// macOS and Windows hand out 49152-65535 by default, Linux 32768-60999.
const EPHEMERAL_LOW = 32768;

describe("Studio's helper ports", () => {
  it("chooses Studio's ports below the machine's ephemeral range, where no connection takes a child's port", async () => {
    expect(STUDIO_PORT_RANGE.high).toBeLessThanOrEqual(EPHEMERAL_LOW);
    for (let run = 0; run < 20; run++) {
      const m = machine(new Set());
      const ports = await helperPorts(undefined, m.open);
      for (const base of [ports.ui, ports.sdk]) {
        expect(base).toBeGreaterThanOrEqual(STUDIO_PORT_RANGE.low);
        expect(base + 1).toBeLessThan(STUDIO_PORT_RANGE.high);
      }
      expect(m.asked).not.toContain(0);
      expect(m.held.size).toBe(0);
    }
  });

  it("keeps a saved UI port, so the browser's address stays, and still chooses the SDK's below the ephemeral range", async () => {
    const m = machine(new Set());
    const ports = await helperPorts(63615, m.open, picks(25000));
    expect(ports).toEqual({ ui: 63615, sdk: 25000 });
    expect(m.asked).toEqual([63615, 63616, 25000, 25001]);
    expect(m.held.size).toBe(0);
  });

  // A saved UI port 40825 kept, with its + 1 (the UI's studio-host, 40826) taken, both in Linux's ephemeral range, made
  // `rig daemon start` say Studio could not start. An install that had Studio on before saved its port there, so the person who
  // already uses Studio is the one this hits.
  it.each([["its next port", new Set([40826])], ["the saved port itself", new Set([40825])]])(
    "moves the UI once to a fresh pair in the range when %s is taken, rather than failing the start", async (_case, taken) => {
    const m = machine(taken);
    const ports = await helperPorts(40825, m.open, picks(25000, 26000));
    expect(ports).toEqual({ ui: 25000, sdk: 26000, moved: 40825 });
    expect(m.held.size).toBe(0);
  });

  it("steps over a taken port and a port whose next one is taken, holding each pair while it chooses", async () => {
    const m = machine(new Set([21000, 22001]));
    const ports = await helperPorts(63615, m.open, picks(21000, 22000, 23000));
    expect(ports.sdk).toBe(23000);
    expect(m.held.size).toBe(0);
  });

  // The environment file's preview slots are Studio's own listeners: a pair that took one (or a saved port whose + 1 is one) would leave
  // that slot unable to bind.
  it("never chooses a pair that takes a preview slot's port, and moves a saved UI port whose pair would", async () => {
    const m = machine(new Set());
    const ports = await helperPorts(undefined, m.open, picks(25000, 25200, 26000, 26500), undefined, undefined, [25001, 26000]);
    expect(ports).toEqual({ ui: 25200, sdk: 26500 });
    expect(m.asked).not.toContain(25001); expect(m.asked).not.toContain(26000);
    const kept = await helperPorts(40825, machine(new Set()).open, picks(25000, 26000), undefined, undefined, [40826]);
    expect(kept).toEqual({ ui: 25000, sdk: 26000, moved: 40825 });
  });

  it("keeps the SDK's pair clear of the UI's, whose children take the ports after it", async () => {
    const m = machine(new Set());
    const ports = await helperPorts(undefined, m.open, picks(25000, 25010, 26000));
    expect(ports).toEqual({ ui: 25000, sdk: 26000 });
  });
});


it("a fixed Studio port that belongs to a preview stays off rather than taking its origin", async () => {
  const m = machine(new Set());
  await expect(helperPorts(undefined, m.open, picks(26000), 25000, [25000])).rejects.toThrow(/belongs to a preview origin/);
  expect(m.asked).not.toContain(25000);
});
