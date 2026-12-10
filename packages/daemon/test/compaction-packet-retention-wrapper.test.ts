// #4249: the daemon's typed wrapper over the shared retention module. When the module cannot load, the restore request must not
// read that as "nothing to claim": it gets the unknown answer, so no packet path is handed out that nobody could hold.

import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => { vi.doUnmock("node:module"); vi.resetModules(); });

describe("claimRestorePacket when the retention module cannot load", () => {
  it("answers unknown (transcript rebuild), not null (the old marker request)", async () => {
    vi.resetModules();
    vi.doMock("node:module", () => ({ createRequire: () => () => { throw new Error("module missing"); } }));
    const wrapper = await import("../src/domain/compaction-packet-retention.js");
    expect(wrapper.packetRetention()).toBeNull();
    expect(wrapper.claimRestorePacket({ openrigHome: "/nonexistent-home", sessionName: "seat@rig", attemptId: "a1", occupantGeneration: "g1" }))
      .toEqual({ refused: "unknown" });
  });
});
