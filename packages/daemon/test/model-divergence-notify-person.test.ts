// The model-divergence monitor's person channel: one alert row to the default person per occurrence. When it can't tell who the
// person is, or can't write the row, it says why (the monitor records that as the channel's failure), and never says the person
// was told.
import { describe, it, expect, vi } from "vitest";
import { personNotifier } from "../src/domain/model-divergence/notify-person.js";

const person = { entityId: "pat", address: "pat@external" } as never;
const occurrence = "0123456789abcdef0123456789abcdef-extra";

function queue(rows = new Map<string, { qitemId: string }>(), fail?: Error) {
  return {
    rows,
    getById: vi.fn((id: string) => rows.get(id) ?? null),
    create: vi.fn(async (input: { qitemId: string; destinationSession: string; humanAlert?: boolean }) => {
      if (fail) throw fail;
      const row = { qitemId: input.qitemId, ...input };
      rows.set(input.qitemId, row);
      return row;
    }),
  };
}

describe("telling the person about a model divergence", () => {
  it("one alert row to the default person, its id from the occurrence; the same occurrence again makes no second row", async () => {
    const q = queue();
    const notify = personNotifier({ loadRegistry: () => ({ ok: true, entities: [person] }), queue: q as never, defaultPerson: () => ({ person, source: "only-person" }) as never });
    expect(await notify("the message", occurrence)).toEqual({ ok: true, target: "pat@external", qitemId: "qitem-model-divergence-0123456789abcdef0123456789abcdef" });
    expect(q.create).toHaveBeenCalledWith(expect.objectContaining({ destinationSession: "pat@external", humanAlert: true, body: "the message" }));
    expect(await notify("the message", occurrence)).toMatchObject({ ok: true, qitemId: "qitem-model-divergence-0123456789abcdef0123456789abcdef" });
    expect(q.create).toHaveBeenCalledTimes(1);
  });

  // The occurrence's row went to the person it names. If the default person changes before the same occurrence comes again (a
  // restart after the row committed but before the monitor recorded it), the answer is still that row's recipient, who has it,
  // not the new default, who has nothing; even when the registry can't be read then.
  it("the same occurrence again names the person its row went to, even after the default person changed", async () => {
    const q = queue();
    const other = { entityId: "sam", address: "sam@external" } as never;
    let current = person;
    const notify = personNotifier({ loadRegistry: () => ({ ok: true, entities: [person, other] }), queue: q as never, defaultPerson: () => ({ person: current, source: "default" }) as never });
    expect(await notify("the message", occurrence)).toMatchObject({ ok: true, target: "pat@external" });
    current = other;
    expect(await notify("the message", occurrence)).toEqual({ ok: true, target: "pat@external", qitemId: "qitem-model-divergence-0123456789abcdef0123456789abcdef" });
    const unreadable = personNotifier({ loadRegistry: () => ({ ok: false, error: "EACCES" }) as never, queue: q as never });
    expect(await unreadable("the message", occurrence)).toMatchObject({ ok: true, target: "pat@external" });
    expect(q.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["nobody is registered", { ok: false, error: "no humans", noHumans: true }, null, "no person is registered"],
    ["the registry can't be read", { ok: false, error: "EACCES" }, null, "the person registry can't be read: EACCES"],
    ["several people and none is the default", { ok: true, entities: [person, person] }, { person: null, source: "none", reason: "several people are registered and none is the default" },
      "several people are registered and none is the default"],
  ] as const)("when %s, it says why and writes nothing", async (_case, registry, chosen, error) => {
    const q = queue();
    const notify = personNotifier({ loadRegistry: () => registry as never, queue: q as never, defaultPerson: () => (chosen ?? { person, source: "only-person" }) as never });
    expect(await notify("the message", occurrence)).toEqual({ ok: false, target: null, error });
    expect(q.create).not.toHaveBeenCalled();
  });

  it("a row that can't be written is a failure naming the person it was for, never a delivery", async () => {
    const q = queue(new Map(), new Error("database is locked"));
    const notify = personNotifier({ loadRegistry: () => ({ ok: true, entities: [person] }), queue: q as never, defaultPerson: () => ({ person, source: "only-person" }) as never });
    expect(await notify("the message", occurrence)).toEqual({ ok: false, target: "pat@external", error: "database is locked" });
  });
});
