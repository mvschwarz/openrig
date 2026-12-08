import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import type { SessionTransport } from "../src/domain/session-transport.js";
import { transportRoutes } from "../src/routes/transport.js";
import { wrapPaneEnvelope } from "../src/lib/pane-envelope.js";
import { getSelfHostId, setSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import type { HostRegistry, HostRegistryLoadResult } from "../src/domain/hosts/hosts-registry-reader.js";
import type { LearnedHostBindingsFile } from "../src/domain/hosts/learned-host-bindings.js";

// A message from another machine shows a reply line its sending machine rendered. The receiving machine replaces only
// that line, and only when its own registry shows no route for the command the line names: a person's reply is a
// queue create (pull receiver, or an http entry by id, declared hostId or eligible learned binding), an agent's is a
// rig send (an ssh or http entry by id, declared hostId or any learned binding). Unknown keeps the original line.

const SELF = "host-self";
const HOME = "host-home";
const PERSON = `owner@external@${HOME}`;
const AGENT = `dev-lead@lab@${HOME}`;
const MESSAGE = "Can you check the login page?";
const STAMP = "2026-12-04T20:00:00.000Z";

const MISSING: HostRegistryLoadResult = { ok: false, error: "host registry not found at /x/hosts.yaml.", missing: true };
const UNREADABLE: HostRegistryLoadResult = { ok: false, error: "failed to read host registry at /x/hosts.yaml: EACCES" };
const registry = (r: HostRegistry): HostRegistryLoadResult => ({ ok: true, registry: { pullReceivers: [], ...r } });
const NO_BINDINGS: LearnedHostBindingsFile = { version: 1, bindings: {} };

let previousSelf: string | null;
beforeEach(() => { previousSelf = getSelfHostId(); setSelfHostId(SELF); });
afterEach(() => { setSelfHostId(previousSelf); });

async function deliver(opts: {
  sender?: string; text: string; exactText?: string; fromAnotherHost?: boolean; readsBack?: boolean;
  reg?: HostRegistryLoadResult; bindings?: LearnedHostBindingsFile; dialHome?: { homeUrl: string; homeHostId?: string } | null;
}) {
  const sent: Array<{ text: string; exactText?: string }> = [];
  const fetchImpl = vi.fn(async () => { throw new Error("no network call is expected"); });
  const transport = {
    resolveSessions: async () => ({ ok: true, sessions: [{ sessionName: "dev-impl@my-team", rigName: "my-team", nodeLogicalId: "dev.impl" }] }),
    send: async (_session: string, text: string, o: { exactText?: string }) => {
      sent.push({ text, exactText: o.exactText });
      return { ok: true, sessionName: "dev-impl@my-team", verified: false, submission: "reported" };
    },
  } as unknown as SessionTransport;
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("sessionTransport" as never, transport);
    c.set("hostRegistryLoader" as never, (() => opts.reg ?? MISSING) as never);
    c.set("hostBindingsLoader" as never, (() => opts.bindings ?? NO_BINDINGS) as never);
    c.set("dialHomeLoader" as never, (() => opts.dialHome ?? null) as never);
    c.set("remoteFetchImpl" as never, fetchImpl as never);
    await next();
  });
  app.route("/api/transport", transportRoutes());
  const res = await app.request("/api/transport/send", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(opts.sender ? { "X-OpenRig-Session": opts.sender } : {}) },
    body: JSON.stringify({ session: "dev-impl@my-team", text: opts.text, ...(opts.exactText !== undefined ? { exactText: opts.exactText } : {}),
      ...(opts.fromAnotherHost === false ? {} : { fromAnotherHost: true }), ...(opts.readsBack ? { readsBack: true } : {}) }),
  });
  expect(res.status).toBe(200);
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(sent).toHaveLength(1);
  return { delivered: sent[0]!.text, exactText: sent[0]!.exactText, body: (await res.json()) as Record<string, unknown> };
}

/** The envelope the sending machine renders, as Talk and rig send --host do. */
const envelope = (sender: string, body = MESSAGE, meta: Parameters<typeof wrapPaneEnvelope>[3] = {}) =>
  wrapPaneEnvelope(sender, "dev-impl@my-team", body, { stampISO: STAMP, ...meta });
const lastLine = (text: string) => text.split("\n").pop()!;
const withoutLastLine = (text: string) => text.slice(0, text.lastIndexOf("\n"));

const PERSON_NO_ROUTE = `↩ No reply route from this machine yet: no http entry or pull receiver here resolves ${HOME}, so a queue create to ${PERSON} can't be sent from here.`;
const AGENT_NO_ROUTE = `↩ No reply route from this machine yet: no ssh or http entry here resolves ${HOME}, so rig send can't reach ${AGENT} from here.`;

// Talk: the sending machine says its client shows the sender this seat's conversation (readsBack). With no route home,
// the answer belongs in this conversation, and the missing route is only a note. Without that word, a sender address
// alone promises nothing.
describe("a message whose sending machine shows the sender this conversation (Talk's readsBack)", () => {
  it("with no route home, a person's reply line says to answer here, and the route comes after as a note", async () => {
    const sent = envelope(PERSON);
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg: MISSING, readsBack: true });
    expect(withoutLastLine(r.delivered)).toBe(withoutLastLine(sent));
    expect(lastLine(r.delivered)).toBe(`↩ Answer here, in this conversation: the machine this came from (${HOME}) shows it to ${PERSON}. This machine has no reply route to ${HOME}, so a queue create to ${PERSON} can't be sent from here; a route isn't needed to answer.`);
    expect(r.exactText).toBe(MESSAGE);
  });

  it("with no route home, an agent's reply line says the same for rig send", async () => {
    const r = await deliver({ sender: AGENT, text: envelope(AGENT), exactText: MESSAGE, reg: MISSING, readsBack: true });
    expect(lastLine(r.delivered)).toContain(`↩ Answer here, in this conversation: the machine this came from (${HOME}) shows it to ${AGENT}.`);
    expect(lastLine(r.delivered)).toContain(`so rig send to ${AGENT} can't be sent from here`);
  });

  it("from a machine that dials home (a pull receiver here, no address), it names no setup that couldn't reach it", async () => {
    const r = await deliver({ sender: AGENT, text: envelope(AGENT), exactText: MESSAGE, readsBack: true,
      reg: registry({ hosts: [], pullReceivers: [{ id: "home", hostId: HOME, queue_delivery: "pull" }] }) });
    expect(lastLine(r.delivered)).toBe(`↩ Answer here, in this conversation: the machine this came from (${HOME}) shows it to ${AGENT}. This machine has no reply route to ${HOME}, so rig send to ${AGENT} can't be sent from here; a route isn't needed to answer.`);
    expect(lastLine(r.delivered)).not.toContain("rig host add");
  });

  it("when a person's reply would only be staged for a pull (a pull receiver here), it says to answer here, with the staging as a note", async () => {
    const sent = envelope(PERSON);
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, readsBack: true,
      reg: registry({ hosts: [], pullReceivers: [{ id: "home", hostId: HOME, queue_delivery: "pull" }] }) });
    expect(withoutLastLine(r.delivered)).toBe(withoutLastLine(sent));
    expect(lastLine(r.delivered)).toBe(`↩ Answer here, in this conversation: the machine this came from (${HOME}) shows it to ${PERSON}. A queue create to ${PERSON} from here is only staged, for ${HOME} to pull, and reaches them only if it does; a route isn't needed to answer.`);
    expect(lastLine(r.delivered)).not.toContain("rig host add");
  });

  it("keeps the line when a route home exists, or the route can't be read", async () => {
    const sent = envelope(PERSON);
    const routed = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, readsBack: true,
      reg: registry({ hosts: [{ id: HOME, transport: "http", url: "http://home:7433" }] }) });
    expect(routed.delivered).toBe(sent);
    const unknown = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, readsBack: true, reg: UNREADABLE });
    expect(unknown.delivered).toBe(sent);
  });

  it("without readsBack, the same message gets the no-route line: an address alone promises nobody reads this", async () => {
    const r = await deliver({ sender: PERSON, text: envelope(PERSON), exactText: MESSAGE, reg: MISSING });
    expect(lastLine(r.delivered)).toContain(PERSON_NO_ROUTE);
    expect(lastLine(r.delivered)).not.toContain("Answer here");
  });

  it("a local message with readsBack is untouched: it isn't from another machine", async () => {
    const sent = envelope(PERSON);
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg: MISSING, readsBack: true, fromAnotherHost: false });
    expect(r.delivered).toBe(sent);
  });
});

describe("a person's reply line (a queue create) from another machine", () => {
  const sent = envelope(PERSON);

  it("1: one-way with no hosts.yaml: only the reply line changes, and the message is still delivered", async () => {
    expect(lastLine(sent)).toContain(`rig queue create --destination ${PERSON} --human-intent update`);
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg: MISSING });
    expect(withoutLastLine(r.delivered)).toBe(withoutLastLine(sent));
    expect(lastLine(r.delivered)).toContain(PERSON_NO_ROUTE);
    expect(lastLine(r.delivered)).toContain(`rig host add --id <alias> --transport http --url <that machine's daemon URL>, then rig host doctor <alias>`);
    expect(lastLine(r.delivered)).toContain(`or set hostId: ${HOME} on the entry in hosts.yaml`);
    expect(r.exactText).toBe(MESSAGE);
    expect(r.body.ok).toBe(true);
  });

  it("2: a registry without the sender's machine: the no-route line", async () => {
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE,
      reg: registry({ hosts: [{ id: "elsewhere", transport: "http", url: "http://elsewhere:7433" }] }) });
    expect(lastLine(r.delivered)).toContain(PERSON_NO_ROUTE);
  });

  it("3, 4, 5: an http entry by id, by declared hostId or by an eligible learned binding keeps the line", async () => {
    for (const [reg, bindings] of [
      [registry({ hosts: [{ id: HOME, transport: "http", url: "http://home:7433" }] }), NO_BINDINGS],
      [registry({ hosts: [{ id: "home", hostId: HOME, transport: "http", url: "http://home:7433" }] }), NO_BINDINGS],
      [registry({ hosts: [{ id: "home", transport: "http", url: "http://home:7433" }] }),
        { version: 1, bindings: { home: { hostId: HOME, observedUrl: "http://home:7433" } } }],
    ] as const) {
      const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg, bindings });
      expect(r.delivered).toBe(sent);
    }
  });

  it("5: a learned binding the queue doesn't use (learned at another URL) gives the no-route line", async () => {
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE,
      reg: registry({ hosts: [{ id: "home", transport: "http", url: "http://home:7433" }] }),
      bindings: { version: 1, bindings: { home: { hostId: HOME, observedUrl: "http://old-home:7433" } } } });
    expect(lastLine(r.delivered)).toContain(PERSON_NO_ROUTE);
  });

  it("6: a pull receiver for the sender's machine keeps the line (the create is staged)", async () => {
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE,
      reg: registry({ hosts: [], pullReceivers: [{ id: "home", hostId: HOME, queue_delivery: "pull" }] }) });
    expect(r.delivered).toBe(sent);
  });

  it("7: an ssh-only entry is no queue route: the no-route line", async () => {
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE,
      reg: registry({ hosts: [{ id: HOME, transport: "ssh", target: "home.local" }] }) });
    expect(lastLine(r.delivered)).toContain(PERSON_NO_ROUTE);
  });

  it("8: an unreadable or invalid registry is unknown and keeps the line", async () => {
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg: UNREADABLE });
    expect(r.delivered).toBe(sent);
  });

  it("9: an entry for a machine that's offline keeps the line, with no network call", async () => {
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE,
      reg: registry({ hosts: [{ id: HOME, transport: "http", url: "http://127.0.0.1:9" }] }) });
    expect(r.delivered).toBe(sent);
  });

  it("an issued-conversation reply line is corrected the same way", async () => {
    const issued = envelope(`conv-7@lab@${HOME}`, MESSAGE, { senderIssuedConversation: true });
    expect(lastLine(issued)).toContain("the person's conversation reads it when it next looks");
    const r = await deliver({ sender: `conv-7@lab@${HOME}`, text: issued, exactText: MESSAGE, reg: MISSING });
    expect(lastLine(r.delivered)).toContain(`a queue create to conv-7@lab@${HOME} can't be sent from here`);
  });
});

describe("an agent's reply line (a rig send) from another machine", () => {
  const sent = envelope(AGENT);

  it("matches rig send: no hosts.yaml or no entry gives the no-route line", async () => {
    expect(lastLine(sent)).toBe(`↩ Reply: rig send ${AGENT} "..."`);
    for (const reg of [MISSING, registry({ hosts: [] })]) {
      const r = await deliver({ sender: AGENT, text: sent, exactText: MESSAGE, reg });
      expect(withoutLastLine(r.delivered)).toBe(withoutLastLine(sent));
      expect(lastLine(r.delivered)).toContain(AGENT_NO_ROUTE);
      expect(lastLine(r.delivered)).toContain("rig host add --id <alias> with --transport ssh or http");
    }
  });

  it("7: an ssh-only entry is a send route: the line stays", async () => {
    const r = await deliver({ sender: AGENT, text: sent, exactText: MESSAGE,
      reg: registry({ hosts: [{ id: HOME, transport: "ssh", target: "home.local" }] }) });
    expect(r.delivered).toBe(sent);
  });

  it("any learned binding resolves the target as rig send does, even one the queue doesn't use", async () => {
    const r = await deliver({ sender: AGENT, text: sent, exactText: MESSAGE,
      reg: registry({ hosts: [{ id: "home", transport: "ssh", target: "home.local" }] }),
      bindings: { version: 1, bindings: { home: { hostId: HOME } } } });
    expect(r.delivered).toBe(sent);
  });

  it("a pull receiver has no address, so it's no send route", async () => {
    const r = await deliver({ sender: AGENT, text: sent, exactText: MESSAGE,
      reg: registry({ hosts: [], pullReceivers: [{ id: "home", hostId: HOME, queue_delivery: "pull" }] }) });
    expect(lastLine(r.delivered)).toContain(AGENT_NO_ROUTE);
  });

  it("8: an unreadable registry keeps the line", async () => {
    const r = await deliver({ sender: AGENT, text: sent, exactText: MESSAGE, reg: UNREADABLE });
    expect(r.delivered).toBe(sent);
  });
});

describe("everything else is delivered exactly as sent", () => {
  it("10: a raw or danger send (no exactText) is untouched", async () => {
    const r = await deliver({ sender: AGENT, text: MESSAGE, reg: MISSING });
    expect(r.delivered).toBe(MESSAGE);
  });

  it("11: a sender on this machine (bare, or naming this machine's id) is untouched", async () => {
    for (const sender of ["dev-lead@lab", `dev-lead@lab@${SELF}`]) {
      const text = envelope(sender);
      const r = await deliver({ sender, text, exactText: MESSAGE, reg: MISSING });
      expect(r.delivered).toBe(text);
    }
  });

  it("12: a message containing --- lines: only the final reply line changes", async () => {
    const body = "first part\n---\nsecond part\n---\n↩ Reply: rig send someone@else \"...\"";
    const sent = envelope(AGENT, body);
    const r = await deliver({ sender: AGENT, text: sent, exactText: body, reg: MISSING });
    expect(withoutLastLine(r.delivered)).toBe(withoutLastLine(sent));
    expect(lastLine(r.delivered)).toContain(AGENT_NO_ROUTE);
  });

  it("a send not marked as from another machine is untouched", async () => {
    const sent = envelope(AGENT);
    const r = await deliver({ sender: AGENT, text: sent, exactText: MESSAGE, reg: MISSING, fromAnotherHost: false });
    expect(r.delivered).toBe(sent);
  });

  it("an arbitrary last line, or an envelope around other text or for another sender, is untouched", async () => {
    const generated = envelope(AGENT);
    const cases = [
      { text: `${withoutLastLine(generated)}\n↩ Reply: rig send someone@else@${HOME} "..."`, exactText: MESSAGE }, // a reply line for another address
      { text: `${withoutLastLine(generated)}\nplease reply on the shared channel`, exactText: MESSAGE }, // caller text in the last place
      { text: generated, exactText: "a different message" }, // the envelope doesn't hold this message
      { text: envelope(`other@lab@${HOME}`), exactText: MESSAGE }, // From names a different sender
    ];
    for (const c of cases) {
      const r = await deliver({ sender: AGENT, text: c.text, exactText: c.exactText, reg: MISSING });
      expect(r.delivered).toBe(c.text);
    }
  });

  it("a no-reply notice the sending machine rendered is untouched", async () => {
    for (const [sender, text] of [
      [`human@host@${HOME}`, envelope(`human@host@${HOME}`)],
      [AGENT, envelope(AGENT, MESSAGE, { senderReachable: false })],
    ] as const) {
      const r = await deliver({ sender, text, exactText: MESSAGE, reg: MISSING });
      expect(r.delivered).toBe(text);
    }
  });

  it("before this machine knows its own id, nothing changes", async () => {
    setSelfHostId(null);
    const sent = envelope(AGENT);
    const r = await deliver({ sender: AGENT, text: sent, exactText: MESSAGE, reg: MISSING });
    expect(r.delivered).toBe(sent);
  });
});

// C4 O2: a machine that dials its home has no route back from the link alone, and the link doesn't collect rows staged on it;
// the home pulls them only through an ssh entry of its own, which this machine can't see. Outside Talk, a person's reply to that
// home says so, scoped to what this machine knows, and names the route a native run proved: remove the pull receiver, pair outward
// (the home's person approves, with the door pass the link uses), then doctor so the home's id resolves. The reply's command follows.
describe("a person's reply to the home this machine dials (outside Talk)", () => {
  const HOME_URL = "https://home.example:7433";
  const DIAL_HOME = { homeUrl: HOME_URL, homeHostId: HOME };
  const PULL_HOME = registry({ hosts: [], pullReceivers: [{ id: "c4home", hostId: HOME, queue_delivery: "pull" }] });
  const pairing = (alias: string, door = "") => `rig host pair ${HOME_URL} --id ${alias}${door} (a person on ${HOME} approves; pairing gives this machine ` +
    `full access to ${HOME}'s API, not only replies, and learns its id; if it says it couldn't, run rig host doctor ${alias}).`;
  const pushStaged = " Rows already staged for c4home then go with rig queue staged --push --for c4home.";
  const stagedWhy = `a queue create here is only staged for c4home. ${HOME}, the home this machine dials, can't collect it over that link; ` +
    `unless ${HOME} pulls from this machine over ssh, nothing collects the row. To reply by queue without that, pair with it: ` +
    `rig host remove c4home (a pull receiver for ${HOME} keeps every create staged, even after pairing), then `;

  it("a pull receiver for the home: the line says the link doesn't collect the row and, unless the home pulls over ssh, nothing does; then remove, pair, doctor and the reply", async () => {
    const sent = envelope(PERSON);
    const original = lastLine(sent);
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg: PULL_HOME, dialHome: DIAL_HOME });
    expect(withoutLastLine(r.delivered)).toBe(withoutLastLine(sent));
    expect(lastLine(r.delivered)).toBe(`↩ No reply route to ${HOME} yet: ${stagedWhy}${pairing("c4home")}${pushStaged} ${original.replace(/^↩ Reply/, "Then reply")}`);
    expect(lastLine(r.delivered)).toContain(`rig queue create --destination ${PERSON} --human-intent update`);
    // What this machine can't see stays a condition, never a claim that nothing could collect it.
    expect(lastLine(r.delivered)).not.toContain("can't pull from it, so nothing collects");
  });

  it("a home behind a sign-in door: the pair command carries the door pass file the link uses, shell-quoted, never its contents", async () => {
    const sent = envelope(PERSON);
    const dialHome = { ...DIAL_HOME, headersFile: "/home/me/door pass's.headers" };
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg: PULL_HOME, dialHome });
    expect(lastLine(r.delivered)).toBe(`↩ No reply route to ${HOME} yet: ${stagedWhy}${pairing("c4home", ` --headers-file '/home/me/door pass'\\''s.headers'`)}${pushStaged} ` +
      `${lastLine(sent).replace(/^↩ Reply/, "Then reply")}`);
    const plain = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg: MISSING, dialHome: { ...DIAL_HOME, headersFile: "/home/me/door.headers" } });
    expect(lastLine(plain.delivered)).toContain(`rig host pair ${HOME_URL} --id <alias> --headers-file /home/me/door.headers (`);
  });

  it("no entry for the home at all: the line names pair (nothing to remove, nothing staged)", async () => {
    const sent = envelope(PERSON);
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg: MISSING, dialHome: DIAL_HOME });
    expect(lastLine(r.delivered)).toBe(`↩ No reply route to ${HOME} yet: ${HOME} is the home this machine dials, and nothing here routes ` +
      `a queue create to it. To reply by queue, pair with it: ${pairing("<alias>")} ${lastLine(sent).replace(/^↩ Reply/, "Then reply")}`);
  });

  it("paired with the home but not doctored (O1's state after rig host pair): the line names only doctor", async () => {
    const sent = envelope(PERSON);
    const reg = registry({ hosts: [{ id: "c4home", transport: "http", url: HOME_URL } as never] });
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg, dialHome: DIAL_HOME });
    expect(lastLine(r.delivered)).toBe(`↩ No reply route to ${HOME} yet: ${HOME} is the home this machine dials, and its entry here (c4home) ` +
      `doesn't know that id. Run rig host doctor c4home so ${HOME} resolves. ${lastLine(sent).replace(/^↩ Reply/, "Then reply")}`);
  });

  it("paired, with a learned identity that disagrees: doctor's conflict, not \"doctor only\"", async () => {
    const sent = envelope(PERSON);
    const reg = registry({ hosts: [{ id: "c4home", transport: "http", url: HOME_URL } as never] });
    const bindings: LearnedHostBindingsFile = { version: 1, bindings: { c4home: { hostId: "host-other", firstObservedAt: "t", lastObservedAt: "t", observedUrl: HOME_URL } } };
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg, bindings, dialHome: DIAL_HOME });
    expect(lastLine(r.delivered)).toBe(`↩ No reply route to ${HOME} yet: ${HOME} is the home this machine dials, and its entry here (c4home) ` +
      `doesn't resolve that id: it has learned another host id ('host-other'). rig host doctor c4home reports the conflict and how to resolve it. ` +
      `${lastLine(sent).replace(/^↩ Reply/, "Then reply")}`);
  });

  it("an http entry for the home set to receive by pull: switch it to push and doctor it, not remove it and pair again", async () => {
    const sent = envelope(PERSON);
    const reg = registry({ hosts: [{ id: "c4home", transport: "http", url: HOME_URL, hostId: HOME, queue_delivery: "pull" } as never] });
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg, dialHome: DIAL_HOME });
    expect(lastLine(r.delivered)).toBe(`↩ No reply route to ${HOME} yet: a queue create here is only staged for c4home, which is set to receive ` +
      `by pull. ${HOME}, the home this machine dials, can't collect it over that link; unless ${HOME} pulls from this machine over ssh, ` +
      `nothing collects the row. To reply by queue without that, have c4home receive by push: rig host edit c4home --queue-delivery "", ` +
      `then rig host doctor c4home to check that it reaches ${HOME}.${pushStaged} ${lastLine(sent).replace(/^↩ Reply/, "Then reply")}`);
    expect(lastLine(r.delivered)).not.toContain("rig host remove");
  });

  it("the paired entry is the one at the home's base URL, or its origin as pairing writes it; another path there is another daemon", async () => {
    const sent = envelope(PERSON);
    const doctorOnly = (alias: string) => `its entry here (${alias}) doesn't know that id. Run rig host doctor ${alias} so ${HOME} resolves.`;
    const proxied = registry({ hosts: [{ id: "other", transport: "http", url: `${HOME_URL}/other` } as never] });
    const r1 = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg: proxied, dialHome: DIAL_HOME });
    expect(lastLine(r1.delivered)).toContain("To reply by queue, pair with it: rig host pair");
    const atPath = { homeUrl: `${HOME_URL}/openrig/`, homeHostId: HOME };
    const origin = registry({ hosts: [{ id: "c4home", transport: "http", url: HOME_URL } as never] });
    const r2 = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg: origin, dialHome: atPath });
    expect(lastLine(r2.delivered)).toContain(doctorOnly("c4home"));
    const samePath = registry({ hosts: [{ id: "c4home", transport: "http", url: `${HOME_URL}/openrig` } as never] });
    const r3 = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg: samePath, dialHome: atPath });
    expect(lastLine(r3.delivered)).toContain(doctorOnly("c4home"));
    // An unrelated entry whose URL doesn't parse doesn't hide the match.
    const broken = registry({ hosts: [{ id: "broken", transport: "http", url: "not a url" } as never, { id: "c4home", transport: "http", url: HOME_URL } as never] });
    const r4 = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg: broken, dialHome: DIAL_HOME });
    expect(lastLine(r4.delivered)).toContain(doctorOnly("c4home"));
  });

  it("names only the paired entry's own binding: another alias's unused binding for the home isn't this entry's state", async () => {
    const sent = envelope(PERSON);
    const reg = registry({ hosts: [{ id: "c4home", transport: "http", url: HOME_URL } as never] });
    const stale = { hostId: HOME, firstObservedAt: "t", lastObservedAt: "t", observedUrl: "https://old-home.example:7433" };
    const other: LearnedHostBindingsFile = { version: 1, bindings: { oldhome: stale } };
    const r1 = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg, bindings: other, dialHome: DIAL_HOME });
    expect(lastLine(r1.delivered)).toContain("its entry here (c4home) doesn't know that id. Run rig host doctor c4home so");
    expect(lastLine(r1.delivered)).not.toContain("oldhome");
    const own: LearnedHostBindingsFile = { version: 1, bindings: { c4home: stale } };
    const r2 = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg, bindings: own, dialHome: DIAL_HOME });
    expect(lastLine(r2.delivered)).toContain(`doesn't resolve that id: Host '${HOME}' has a learned binding for 'c4home'`);
  });

  it("the home's URL is one shell word in the pair command", async () => {
    const sent = envelope(PERSON);
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg: MISSING, dialHome: { homeUrl: "https://home.example:7433/a&b", homeHostId: HOME } });
    expect(lastLine(r.delivered)).toContain("rig host pair 'https://home.example:7433/a&b' --id <alias> (");
  });

  it("from Talk, F5's answer-here line stays", async () => {
    const sent = envelope(PERSON);
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, readsBack: true, reg: PULL_HOME, dialHome: DIAL_HOME });
    expect(lastLine(r.delivered)).toMatch(/^↩ Answer here, in this conversation: /);
    expect(lastLine(r.delivered)).not.toContain("rig host pair");
  });

  it.each([
    ["the home's id isn't known yet (no connection since linking)", { homeUrl: HOME_URL }],
    ["the machine dials a different home", { homeUrl: HOME_URL, homeHostId: "host-other" }],
    ["the machine dials no home", null],
  ] as const)("a pull receiver whose machine isn't known as this machine's home keeps the staged line as sent: %s", async (_case, dialHome) => {
    const sent = envelope(PERSON);
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg: PULL_HOME, dialHome });
    expect(r.delivered).toBe(sent);
  });

  it("a route that delivers (an http entry for the home) keeps the line as sent", async () => {
    const sent = envelope(PERSON);
    const reg = registry({ hosts: [{ id: "c4home", transport: "http", url: HOME_URL, hostId: HOME } as never] });
    const r = await deliver({ sender: PERSON, text: sent, exactText: MESSAGE, reg, dialHome: DIAL_HOME });
    expect(r.delivered).toBe(sent);
  });

  it("an agent's rig send line is unchanged by this (its no-route line, as before)", async () => {
    const sent = envelope(AGENT);
    const r = await deliver({ sender: AGENT, text: sent, exactText: MESSAGE, reg: PULL_HOME, dialHome: DIAL_HOME });
    expect(lastLine(r.delivered)).toMatch(new RegExp(`^${AGENT_NO_ROUTE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  });
});
