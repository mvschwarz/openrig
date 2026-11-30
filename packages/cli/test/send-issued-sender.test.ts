import { beforeEach, describe, expect, it, vi } from "vitest";

// Whether a send's sender is a conversation OpenRig issued an address to (its reply hint, #4141). Every issued address has
// one shape, so a sender without it (a seat, nearly always) is answered without opening the database.
const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("../src/local-db.js", () => ({ openLocalDbReadonly: () => open() }));
const { isIssuedConversationSender } = await import("../src/commands/send.js");

const ISSUED = "conversation-3f2a9c1b7e44@kernel";

describe("whether a send's sender is an issued conversation", () => {
  beforeEach(() => { open.mockReset(); });

  it("never opens the database for a sender that can't be an issued address", () => {
    for (const sender of [undefined, "", "dev-impl@my-rig", "human@host", "conversation-3f2a9c1b7e44@other-rig",
      "conversation-3f2a9c1b7e44@kernel@host-b", "conversation-3F2A9C1B7E44@kernel", "conversation-3f2a9c1b7e4@kernel"]) {
      expect(isIssuedConversationSender(sender), String(sender)).toBe(false);
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("reads the database for an issued address's shape: true when a row records it, false when none does, closing it each time", () => {
    const close = vi.fn();
    const db = (row: unknown) => ({ prepare: () => ({ get: () => row }), close });
    open.mockReturnValueOnce(db({ 1: 1 }));
    expect(isIssuedConversationSender(ISSUED)).toBe(true);
    open.mockReturnValueOnce(db(undefined));
    expect(isIssuedConversationSender(ISSUED)).toBe(false);
    expect(open).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("is false when the database can't be opened, as before", () => {
    open.mockImplementationOnce(() => { throw new Error("no database"); });
    expect(isIssuedConversationSender(ISSUED)).toBe(false);
  });
});
