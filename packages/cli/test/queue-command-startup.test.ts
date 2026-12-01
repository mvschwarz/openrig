import { describe, expect, it, vi } from "vitest";

// `rig queue list` and `rig queue show` start by loading the queue command module (lazy-program.ts). Two modules are not
// part of that start-up, because each is costly to load and only some verbs use it:
// - zod: `queue transfer` loads it at its first parse;
// - the conversation key, which lives in the hook bridge script (about 60 KB of CommonJS that Node reads for its exports
//   at every load): only a create or handoff that records or drops a conversation's key loads it.
vi.mock("zod", () => { throw new Error("zod was loaded with the queue command module"); });
vi.mock("@openrig/daemon/conversation-key", () => { throw new Error("the conversation key was loaded with the queue command module"); });

describe("the queue command's start-up", () => {
  it("loads the queue command module and builds `rig queue`, transfer included, without loading zod or the conversation key", async () => {
    const { queueCommand } = await import("../src/commands/queue.js");
    const queue = queueCommand();
    expect(queue.commands.map((command) => command.name())).toEqual(expect.arrayContaining(["list", "show", "transfer"]));
    const transfer = queue.commands.find((command) => command.name() === "transfer")!;
    expect(transfer.commands.map((command) => command.name())).toEqual(expect.arrayContaining(["authorize", "activate", "status"]));
  });
});
