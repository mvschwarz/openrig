import { describe, expect, it, vi } from "vitest";

// `rig send` asks, on every send that isn't --raw, whether its sender is a conversation OpenRig issued an address to. That
// check has its own surface, so building or running `rig send` doesn't load the conversation key, which lives in the hook
// bridge script (about 60 KB of CommonJS that Node reads for its exports at every load).
vi.mock("@openrig/daemon/conversation-key", () => { throw new Error("rig send loaded the conversation key"); });

describe("rig send's start-up", () => {
  it("loads the send command module and builds `rig send` without loading the conversation key", async () => {
    const { sendCommand, isIssuedConversationSender } = await import("../src/commands/send.js");
    expect(sendCommand().name()).toBe("send");
    expect(isIssuedConversationSender("dev-impl@my-rig")).toBe(false);
  });
});
