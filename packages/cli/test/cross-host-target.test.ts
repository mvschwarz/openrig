// Slice 14 §0 — the RED that proves the slice.
//
// THE LIVED DEFECT: every message renders a reply hint `member@rig@<selfHostId>`, and the in-code
// justification for always appending the host is that the hint is "verbatim-usable". It is not. A
// peer used one verbatim and got `no registered host 'host-84c37990'` — because the receiver's
// registry knows that machine only by a human ALIAS, and resolution matched the suffix against
// `h.id` alone. Two naming systems, no join key.
//
// The failure is ASYMMETRIC, which is the sharp form: a hint routes only when the SENDER's self-id
// happens to be what the RECEIVER wrote in its registry. Same mechanism, opposite outcomes.
//
// MULTIHOST ONLY. On a single machine nothing here changes or improves.

import { describe, it, expect, vi } from "vitest";
import { resolveCrossHostTarget, loadCrossHostNetworkView, type CrossHostNetworkView } from "../src/cross-host-target.js";
import type { HostRegistry } from "../src/host-registry.js";
import type { HostBindingsFile } from "../src/host-bindings.js";
import { DaemonConnectionError } from "../src/client.js";

/** This machine has no network binding at all. */
const noNetwork = async (): Promise<CrossHostNetworkView> => ({ ok: true, bindings: [] });

/** One http entry: the human alias an operator typed, joined to the id that host mints for itself. */
function boundRegistry(): { ok: true; registry: HostRegistry } {
  return {
    ok: true,
    registry: {
      hosts: [{
        id: "mock-host",
        transport: "http",
        url: "http://x:7433",
        hostId: "host-84c37990",
      }],
    },
  };
}

/** The same entry as it exists today on every live registry: no join key at all. */
function unboundRegistry(): { ok: true; registry: HostRegistry } {
  return {
    ok: true,
    registry: { hosts: [{ id: "mock-host", transport: "http", url: "http://x:7433" }] },
  };
}

describe("cross-host target resolution — alias -> id -> transport", () => {
  it("resolves a reply hint carrying the peer's SELF-ID against the registry join key", async () => {
    const r = await resolveCrossHostTarget("pm@some-rig@host-84c37990", undefined, boundRegistry, undefined);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.target).toBe("pm@some-rig");
    // Normalized to the ALIAS: the human handle is the canonical registry key, and everything
    // downstream that compares against `h.id` keeps working unchanged.
    expect(r.sugarHost).toBe("mock-host");
    expect(r.hint).toBeUndefined();
  });

  it("still resolves when the operator types the human alias", async () => {
    const r = await resolveCrossHostTarget("pm@some-rig@mock-host", undefined, boundRegistry, undefined);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.target).toBe("pm@some-rig");
    expect(r.sugarHost).toBe("mock-host");
  });

  // The unbound entry is every entry that exists today. Migration is lazy and non-destructive, so
  // this must keep behaving exactly as it does now — an honest miss, not a new failure mode.
  it("still reports an unresolvable self-id when the entry has no join key yet", async () => {
    // No network binding here, so an unknown location keeps today's pass-through and hint (0.8.2).
    const r = await resolveCrossHostTarget("pm@some-rig@host-84c37990", undefined, unboundRegistry, undefined, undefined, noNetwork);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.target).toBe("pm@some-rig@host-84c37990");
    expect(r.sugarHost).toBeUndefined();
    expect(r.hint).toContain("no registered host 'host-84c37990'");
    // The step that binds a peer's self-id, not only the list of hosts.
    expect(r.hint).toContain("run `rig host doctor <alias>` for that machine's entry if it uses http (it learns the id)");
    expect(r.hint).toContain("set `hostId: host-84c37990` on that entry in hosts.yaml (any transport)");
  });

  // Two spellings of ONE host. An operator who pastes back the reply hint we printed them AND
  // passes --host with the human alias is naming the same machine twice, not two machines.
  it("accepts --host alias beside a target suffix that is the same entry's join key", async () => {
    const r = await resolveCrossHostTarget("pm@some-rig@host-84c37990", "mock-host", boundRegistry, undefined);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.target).toBe("pm@some-rig");
    expect(r.sugarHost).toBe("mock-host");
  });

  it("still rejects --host naming a genuinely DIFFERENT registered host", async () => {
    const two = () => ({
      ok: true as const,
      registry: {
        hosts: [
          { id: "mock-host", transport: "http" as const, url: "http://x:7433", hostId: "host-84c37990" },
          { id: "other-host", transport: "http" as const, url: "http://y:7433", hostId: "host-deadbeef" },
        ],
      },
    });
    const r = await resolveCrossHostTarget("pm@some-rig@host-84c37990", "other-host", two, undefined);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("ambiguous host");
  });

  it("still rejects an --host that resolves to nothing", async () => {
    const r = await resolveCrossHostTarget("pm@some-rig@host-84c37990", "not-registered", boundRegistry, undefined);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("ambiguous host");
  });

  it("leaves a plain two-part target alone", async () => {
    const r = await resolveCrossHostTarget("pm@some-rig", undefined, boundRegistry, undefined);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.target).toBe("pm@some-rig");
    expect(r.sugarHost).toBeUndefined();
  });

  // A message addressed to THIS machine's own self-id is not a cross-host message; the home-route
  // strip must keep winning over any registry match.
  it("strips this host's own self-id without routing anywhere", async () => {
    const r = await resolveCrossHostTarget("pm@some-rig@host-SELF", undefined, boundRegistry, "host-SELF");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.target).toBe("pm@some-rig");
    expect(r.sugarHost).toBeUndefined();
  });
});

// 0.8.2: an agent's address is pod-seat@rig@location, and @<network id> is added only to leave a network. These are the
// steps for send, capture and transcript. The terminal verbs never reach the network: a location this machine doesn't know
// is refused when it's on one, and points at rig queue create; a network view that can't be read refuses nothing.
describe("cross-host target resolution — the 0.8.2 address steps", () => {
  const SELF = "host-5e1f0000";
  const NET = "net7f3a9c";
  /** Three entries: one with a declared machine id, one whose id `rig host doctor` learned, one with no known id yet. */
  const registry = () => ({
    ok: true as const,
    registry: {
      hosts: [
        { id: "studio", transport: "http" as const, url: "http://studio:7433", hostId: "host-0a0a0a0a" },
        { id: "laptop", transport: "http" as const, url: "http://laptop:7433" },
        { id: "cloud1", transport: "ssh" as const, target: "cloud1.example" },
      ],
    },
  });
  const learned = (): HostBindingsFile => ({
    version: 1,
    bindings: { laptop: { hostId: "host-1a2b3c4d", firstObservedAt: "x", lastObservedAt: "x" } },
  });
  const onNetwork = (...bindings: Array<{ state: string; networkId: string | null }>) =>
    vi.fn(async (): Promise<CrossHostNetworkView> => ({ ok: true, bindings }));
  const activeOnNet = () => onNetwork({ state: "active", networkId: NET });
  const resolve = (target: string, network: () => Promise<CrossHostNetworkView>, explicitHost?: string) =>
    resolveCrossHostTarget(target, explicitHost, registry, SELF, learned, network);
  // The words name the location, not the whole address, as a machine this one doesn't know.
  const NETWORK_WORDS = (address: string) =>
    `'${address.split("@")[2]}' isn't a machine this one knows. If \`${address}\` is on your network, give it work with \`rig queue create --destination ${address}\`.`;
  const unreadable = (error: string) => vi.fn(async (): Promise<CrossHostNetworkView> => ({ ok: false, error }));
  const ALIAS_NOTICE = "Sent through your registered host 'cloud1'. Its machine id isn't known yet, so OpenRig can't confirm it's the machine "
    + "'cloud1' on your network. To choose it explicitly, use --host cloud1. To learn its id, run rig host doctor cloud1.";

  it("this machine's own id routes home, without reading the network", async () => {
    const network = activeOnNet();
    expect(await resolve(`orch-lead@acme@${SELF}`, network)).toEqual({ ok: true, target: "orch-lead@acme", sugarHost: undefined, localHost: true, hint: undefined });
    expect(network).not.toHaveBeenCalled();
  });

  it("a declared machine id routes to its entry, normalized to the alias", async () => {
    const network = activeOnNet();
    expect(await resolve("orch-lead@acme@host-0a0a0a0a", network)).toEqual({ ok: true, target: "orch-lead@acme", sugarHost: "studio", hint: undefined });
    expect(network).not.toHaveBeenCalled();
  });

  it("a learned machine id routes to its entry", async () => {
    const network = activeOnNet();
    expect(await resolve("orch-lead@acme@host-1a2b3c4d", network)).toEqual({ ok: true, target: "orch-lead@acme", sugarHost: "laptop", hint: undefined });
    expect(network).not.toHaveBeenCalled();
  });

  it("a known machine id before an alias: a machine id wins over another entry's alias spelled the same way", async () => {
    const clash = () => ({
      ok: true as const,
      registry: {
        hosts: [
          { id: "host-1a2b3c4d", transport: "http" as const, url: "http://old-alias:7433" },
          { id: "box-c", transport: "http" as const, url: "http://box-c:7433", hostId: "host-1a2b3c4d" },
        ],
      },
    });
    const r = await resolveCrossHostTarget("orch-lead@acme@host-1a2b3c4d", undefined, clash, SELF, () => ({ version: 1, bindings: {} }), noNetwork);
    expect(r).toMatchObject({ ok: true, target: "orch-lead@acme", sugarHost: "box-c" });
  });

  // An entry that declares its machine id is that machine, whatever an older learned id beside it says.
  it("a learned id an entry's declared machine id overrides doesn't match: the alias spelled that way is the entry", async () => {
    const overridden = () => ({
      ok: true as const,
      registry: {
        hosts: [
          { id: "box", transport: "http" as const, url: "http://box:7433", hostId: "host-new" },
          { id: "host-old", transport: "http" as const, url: "http://host-old:7433" },
        ],
      },
    });
    const stale = (): HostBindingsFile => ({ version: 1, bindings: { box: { hostId: "host-old", firstObservedAt: "x", lastObservedAt: "x" } } });
    const r = await resolveCrossHostTarget("orch-lead@acme@host-old", undefined, overridden, SELF, stale, noNetwork);
    // Red before: sugarHost "box", the machine host-new, reached without a word, while a queue write to the same address takes the
    // entry host-old.
    expect(r).toEqual({ ok: true, target: "orch-lead@acme", sugarHost: "host-old", hint: undefined });
  });

  // One machine listed twice, each entry declaring its id: the location m is the entry whose own id is m, the one typed.
  it("one machine listed twice (an ssh entry first, then an http one, both declaring m): the location m is the entry m", async () => {
    const twice = () => ({
      ok: true as const,
      registry: {
        hosts: [
          { id: "m-ssh", transport: "ssh" as const, target: "m.example", hostId: "m" },
          { id: "m", transport: "http" as const, url: "http://m.example:7433", hostId: "m" },
        ],
      },
    });
    const r = await resolveCrossHostTarget("team-lead@acme@m", undefined, twice, SELF, () => ({ version: 1, bindings: {} }), noNetwork);
    // Red before: the first entry in the file that declares m, m-ssh, an id the person never typed.
    expect(r).toEqual({ ok: true, target: "team-lead@acme", sugarHost: "m", hint: undefined });
  });

  // The alias route never implies the destination was checked as the location L; it names the machine reached.
  it("an alias whose learned id differs still routes (these verbs never reach the network), naming that machine", async () => {
    const network = activeOnNet();
    const r = await resolve("orch-lead@acme@laptop", network);
    expect(r).toEqual({ ok: true, target: "orch-lead@acme", sugarHost: "laptop", hint: undefined,
      notice: "Sent through your registered host 'laptop', which is the machine 'host-1a2b3c4d', not a machine named 'laptop'. "
        + "To reach a different machine, use its address orch-lead@acme@<machine id>." });
    expect(network).not.toHaveBeenCalled();
  });

  it("alias cloud1 whose learned id is workstation-a routes to cloud1 and says it's the machine workstation-a", async () => {
    const network = activeOnNet();
    const bound = (): HostBindingsFile => ({ version: 1, bindings: { cloud1: { hostId: "workstation-a", firstObservedAt: "x", lastObservedAt: "x" } } });
    const r = await resolveCrossHostTarget("orch-lead@acme@cloud1", undefined, registry, SELF, bound, network);
    expect(r).toEqual({ ok: true, target: "orch-lead@acme", sugarHost: "cloud1", hint: undefined,
      notice: "Sent through your registered host 'cloud1', which is the machine 'workstation-a', not a machine named 'cloud1'. "
        + "To reach a different machine, use its address orch-lead@acme@<machine id>." });
    // The --host form is the explicit choice: same route, no notice.
    expect(await resolveCrossHostTarget("orch-lead@acme@cloud1", "cloud1", registry, SELF, bound, network))
      .toEqual({ ok: true, target: "orch-lead@acme", sugarHost: "cloud1", hint: undefined });
    expect(network).not.toHaveBeenCalled();
  });

  it("an alias whose machine id isn't known yet routes, and on a machine with a network binding says so in words", async () => {
    const network = activeOnNet();
    const r = await resolve("orch-lead@acme@cloud1", network);
    expect(r).toEqual({ ok: true, target: "orch-lead@acme", sugarHost: "cloud1", hint: undefined, notice: ALIAS_NOTICE });
    expect(network).toHaveBeenCalledTimes(1);
  });

  // With no network here, 'cloud1' can't be mistaken for a machine on one, so there's nothing to say. Red before: the words
  // printed on a machine with no network binding at all.
  it("an alias whose machine id isn't known yet routes with no words where this machine has no active network binding", async () => {
    for (const network of [onNetwork(), onNetwork({ state: "revoked", networkId: NET })]) {
      expect(await resolve("orch-lead@acme@cloud1", network)).toEqual({ ok: true, target: "orch-lead@acme", sugarHost: "cloud1", hint: undefined });
      expect(network).toHaveBeenCalledTimes(1);
    }
  });

  // Whether this machine is on a network can't be told, so the route is still taken (fail open), and the result says what was
  // reached and what wasn't checked, never that a network was seen. Capture and transcript say "Reached".
  it("an alias whose machine id isn't known yet, when the daemon can't say which bindings exist, routes and says what wasn't checked", async () => {
    const lines = (word: string) => [`${word} through your registered host 'cloud1', whose machine id isn't known yet. To choose it explicitly, use --host cloud1. `
      + "To learn its id, run rig host doctor cloud1.",
      "This machine's network connections couldn't be read from its daemon (the daemon answered HTTP 500), so OpenRig didn't check whether a "
      + "machine on a network is also called 'cloud1'."];
    const r = await resolve("team-lead@acme@cloud1", unreadable("the daemon answered HTTP 500"));
    // Red before: the route was taken with no notice at all.
    expect(r).toMatchObject({ ok: true, target: "team-lead@acme", sugarHost: "cloud1", hint: undefined });
    if (r.ok) expect(r.notice?.split("\n")).toEqual(lines("Sent"));
    const read = await resolveCrossHostTarget("team-lead@acme@cloud1", undefined, registry, SELF, learned, unreadable("the daemon answered HTTP 500"), "Reached");
    if (read.ok) expect(read.notice?.split("\n")).toEqual(lines("Reached"));
    // --host is the explicit choice: no words, and the view isn't read.
    const network = unreadable("the daemon answered HTTP 500");
    expect(await resolve("team-lead@acme@cloud1", network, "cloud1")).toEqual({ ok: true, target: "team-lead@acme", sugarHost: "cloud1", hint: undefined });
    expect(network).not.toHaveBeenCalled();
  });

  it("--host naming that alias is the explicit choice, with no notice", async () => {
    const r = await resolve("orch-lead@acme@cloud1", activeOnNet(), "cloud1");
    expect(r).toEqual({ ok: true, target: "orch-lead@acme", sugarHost: "cloud1", hint: undefined });
  });

  // Red before: the words said the whole address "isn't a host this machine knows".
  it("a location nothing here knows, on a machine with an active network binding, is refused in words naming the location", async () => {
    const network = activeOnNet();
    expect(await resolve("orch-lead@acme@box-c", network)).toEqual({ ok: false, error: NETWORK_WORDS("orch-lead@acme@box-c") });
    expect(network).toHaveBeenCalledTimes(1);
  });

  // --host is the explicit transport selector: the address goes to that host unchanged, as before 0.8.2, and the network isn't
  // read. Red before: the active binding refused it. Without --host the row above still refuses, and an alias of another
  // machine beside a different --host is still a conflict.
  it("a location nothing here knows, with --host on a machine with an active network binding, goes to that host unchanged", async () => {
    const network = activeOnNet();
    expect(await resolve("orch-lead@acme@box-c", network, "studio")).toEqual({ ok: true, target: "orch-lead@acme@box-c",
      sugarHost: undefined, hint: expect.stringContaining("no registered host 'box-c'") });
    expect(network).not.toHaveBeenCalled();
    expect(await resolve("orch-lead@acme@cloud1", activeOnNet(), "studio"))
      .toEqual({ ok: false, error: "ambiguous host: --host studio conflicts with the target's host qualifier @cloud1 — name one host" });
  });

  it("a location nothing here knows, with no active network binding: today's pass-through and hint, unchanged", async () => {
    for (const network of [noNetwork, onNetwork({ state: "revoked", networkId: NET }, { state: "disconnected", networkId: null })]) {
      const r = await resolve("orch-lead@acme@box-c", network);
      expect(r.ok).toBe(true);
      if (!r.ok) continue;
      expect(r.target).toBe("orch-lead@acme@box-c");
      expect(r.sugarHost).toBeUndefined();
      expect(r.hint).toContain("no registered host 'box-c'");
    }
  });

  // These verbs never reach the network, so not knowing whether this machine is on one refuses nothing. Red before: the
  // target was refused, though it would have gone exactly as it does off a network.
  it("a location nothing here knows, when the daemon can't say which bindings exist: today's pass-through and hint, and one line saying so", async () => {
    const r = await resolve("orch-lead@acme@box-c", unreadable("Cannot connect to the OpenRig daemon"));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.target).toBe("orch-lead@acme@box-c");
    expect(r.sugarHost).toBeUndefined();
    expect(r.hint).toContain("no registered host 'box-c'");
    expect(r.notice).toBe("This machine's network connections couldn't be read from its daemon (Cannot connect to the OpenRig daemon), "
      + "so OpenRig didn't check whether 'box-c' is a machine on your network.");
  });

  it("a provider location like claude takes the same rows as any other unknown location", async () => {
    expect(await resolve("orch-lead@acme@claude", activeOnNet())).toEqual({ ok: false, error: NETWORK_WORDS("orch-lead@acme@claude") });
    const r = await resolve("orch-lead@acme@claude", noNetwork);
    expect(r).toMatchObject({ ok: true, target: "orch-lead@acme@claude", sugarHost: undefined });
    if (r.ok) expect(r.hint).toContain("no registered host 'claude'");
  });

  it("@<network id> of an active binding here is stripped, then the rows above apply", async () => {
    expect(await resolve(`orch-lead@acme@${SELF}@${NET}`, activeOnNet()))
      .toEqual({ ok: true, target: "orch-lead@acme", sugarHost: undefined, localHost: true, hint: undefined });
    expect(await resolve(`orch-lead@acme@host-1a2b3c4d@${NET}`, activeOnNet()))
      .toEqual({ ok: true, target: "orch-lead@acme", sugarHost: "laptop", hint: undefined });
    // An unknown location on this machine's own network: the network row, worded for the address without the network.
    const network = activeOnNet();
    expect(await resolve(`orch-lead@acme@box-c@${NET}`, network)).toEqual({ ok: false, error: NETWORK_WORDS("orch-lead@acme@box-c") });
    expect(network).toHaveBeenCalledTimes(1);
  });

  it("@<network id> that isn't this machine's network is refused: crossing networks isn't supported yet", async () => {
    const elsewhere = `orch-lead@acme@box-c@net0b0b0b`;
    expect(await resolve(elsewhere, activeOnNet())).toEqual({
      ok: false,
      error: `'${elsewhere}' names the network 'net0b0b0b', but this machine is connected only to '${NET}'. Crossing networks isn't `
        + "supported yet. For a seat on your own network, use orch-lead@acme@box-c.",
    });
    expect(await resolve(elsewhere, noNetwork)).toEqual({
      ok: false,
      error: `'${elsewhere}' names the network 'net0b0b0b', but this machine isn't connected to any network. Crossing networks isn't `
        + "supported yet. For a seat on your own network, use orch-lead@acme@box-c.",
    });
    // A binding whose network id isn't learned yet can't confirm it either way: refused, saying so.
    const unlearned = await resolve(elsewhere, onNetwork({ state: "active", networkId: null }));
    expect(unlearned.ok).toBe(false);
    if (!unlearned.ok) {
      expect(unlearned.error).toContain("network id OpenRig hasn't learned yet, so it can't tell whether that's 'net0b0b0b'");
      expect(unlearned.error).toContain("Crossing networks isn't supported yet.");
    }
    // Even a known host with a foreign network qualifier is refused: nothing is sent to a second place.
    expect((await resolve(`orch-lead@acme@laptop@net0b0b0b`, activeOnNet())).ok).toBe(false);
  });

  // --host is the explicit transport selector for a 4-part address too: a location nothing here knows goes to that host as the
  // whole address, @<network id> included, and the network isn't read. Red before: refused as crossing networks, or sent on with
  // @<network id> stripped. A location that names a machine here still takes the network check, then the host matching above.
  it("a 4-part address whose location nothing here knows, with --host, goes to that host whole, without reading the network", async () => {
    for (const networkId of ["net0b0b0b", NET]) {
      for (const network of [activeOnNet(), onNetwork(), unreadable("the daemon answered HTTP 500")]) {
        expect(await resolve(`orch-lead@acme@box-c@${networkId}`, network, "studio")).toEqual({ ok: true,
          target: `orch-lead@acme@box-c@${networkId}`, sugarHost: undefined, hint: expect.stringContaining("no registered host 'box-c'") });
        expect(network).not.toHaveBeenCalled();
      }
    }
    expect(await resolve(`orch-lead@acme@laptop@net0b0b0b`, activeOnNet(), "laptop")).toEqual({ ok: false,
      error: `'orch-lead@acme@laptop@net0b0b0b' names the network 'net0b0b0b', but this machine is connected only to '${NET}'. `
        + "Crossing networks isn't supported yet. For a seat on your own network, use orch-lead@acme@laptop." });
    expect(await resolve(`orch-lead@acme@laptop@${NET}`, activeOnNet(), "laptop"))
      .toEqual({ ok: true, target: "orch-lead@acme", sugarHost: "laptop", hint: undefined });
    expect(await resolve(`orch-lead@acme@cloud1@${NET}`, activeOnNet(), "studio"))
      .toEqual({ ok: false, error: "ambiguous host: --host studio conflicts with the target's host qualifier @cloud1 — name one host" });
    expect(await resolve(`orch-lead@acme@${SELF}@${NET}`, activeOnNet(), "studio"))
      .toEqual({ ok: false, error: `ambiguous host: --host studio conflicts with the target's host qualifier @${SELF} — name one host` });
  });

  // Whether the network is this machine's can't be told, so the address goes on without it, as the steps above route it,
  // and one line says what wasn't checked. Red before: refused, though these verbs never reach the network.
  it("@<network id> with the daemon unreadable: the address goes on without it, and one line says so", async () => {
    const line = "This machine's network connections couldn't be read from its daemon (HTTP 500), so OpenRig didn't check that "
      + `'${NET}' is your network.`;
    expect(await resolve(`orch-lead@acme@host-1a2b3c4d@${NET}`, unreadable("HTTP 500")))
      .toEqual({ ok: true, target: "orch-lead@acme", sugarHost: "laptop", hint: undefined, notice: line });
    expect(await resolve(`orch-lead@acme@${SELF}@${NET}`, unreadable("HTTP 500")))
      .toEqual({ ok: true, target: "orch-lead@acme", sugarHost: undefined, localHost: true, hint: undefined, notice: line });
    // An alias whose id is known keeps its words, and the line follows them.
    const viaAlias = await resolve(`orch-lead@acme@laptop@${NET}`, unreadable("HTTP 500"));
    expect(viaAlias).toMatchObject({ ok: true, target: "orch-lead@acme", sugarHost: "laptop" });
    if (viaAlias.ok) expect(viaAlias.notice?.split("\n")).toEqual([expect.stringContaining("which is the machine 'host-1a2b3c4d'"), line]);
    // A location nothing here knows passes through as the address without the network, with the line said once.
    const unknown = await resolve(`orch-lead@acme@box-c@${NET}`, unreadable("HTTP 500"));
    expect(unknown).toMatchObject({ ok: true, target: "orch-lead@acme@box-c", sugarHost: undefined, notice: line });
    if (unknown.ok) expect(unknown.hint).toContain("no registered host 'box-c'");
  });

  it("more parts than an address has, or an empty part beside a network id, is refused as not an address", async () => {
    for (const target of ["a@b@c@d@e", "orch-lead@acme@@net7f3a9c", "orch-lead@acme@laptop@"]) {
      const r = await resolve(target, activeOnNet());
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("isn't an agent's address: an address is pod-seat@rig@location, with @<network id> added only to leave a network");
    }
  });

  // An account may name this computer's location on its network (`orch-lead@acme@mac-mini`): an address there, typed on this
  // same computer, is this computer's seat, as one at its id is. Red before: refused as a machine this one doesn't know.
  it("a location an account names this computer by routes home, as its own id does; another location is still refused", async () => {
    const here = () => vi.fn(async (): Promise<CrossHostNetworkView> => ({ ok: true, bindings: [{ state: "active", networkId: NET }], locations: ["mac-mini"] }));
    const home = { ok: true, target: "orch-lead@acme", sugarHost: undefined, localHost: true, hint: undefined };
    expect(await resolve("orch-lead@acme@mac-mini", here())).toEqual(home);
    expect(await resolve(`orch-lead@acme@mac-mini@${NET}`, here())).toEqual(home);
    expect(await resolve("orch-lead@acme@mac-studio", here())).toEqual({ ok: false, error: NETWORK_WORDS("orch-lead@acme@mac-studio") });
    // --host stays the explicit choice: the address goes to that host as typed.
    expect(await resolve("orch-lead@acme@mac-mini", here(), "studio")).toMatchObject({ ok: true, target: "orch-lead@acme@mac-mini", sugarHost: undefined });
  });

  it("reads the network view at most once per target", async () => {
    const network = activeOnNet();
    await resolve(`orch-lead@acme@box-c@${NET}`, network);
    expect(network).toHaveBeenCalledTimes(1);
  });
});

describe("loadCrossHostNetworkView — what the daemon says about this machine's bindings", () => {
  const client = (get: () => Promise<{ status: number; data: unknown }>) => ({ get: vi.fn(get) }) as never;

  it("reads each binding's state and network id from GET /api/network/bindings", async () => {
    const c = client(async () => ({ status: 200, data: { bindings: [{ state: "active", networkId: "net7f3a9c", hubSeat: "x" }, { state: "revoked" }] } }));
    expect(await loadCrossHostNetworkView(c)).toEqual({ ok: true, bindings: [{ state: "active", networkId: "net7f3a9c" }, { state: "revoked", networkId: null }] });
  });

  it("reads the locations accounts name this computer by from the same answer's enrollments, once each", async () => {
    const c = client(async () => ({ status: 200, data: { bindings: [{ state: "active", networkId: "net7f3a9c" }],
      installations: [{ id: "neti-1", location: "mac-mini" }, { id: "neti-2", location: null }, { id: "neti-3", location: "mac-mini" }, { id: "neti-4" }] } }));
    expect(await loadCrossHostNetworkView(c)).toEqual({ ok: true, bindings: [{ state: "active", networkId: "net7f3a9c" }], locations: ["mac-mini"] });
  });

  it("an error answer, an answer without the list, or no answer at all is unreadable, never an empty list", async () => {
    expect(await loadCrossHostNetworkView(client(async () => ({ status: 503, data: { error: "starting" } }))))
      .toEqual({ ok: false, error: "the daemon answered HTTP 503: starting" });
    expect(await loadCrossHostNetworkView(client(async () => ({ status: 200, data: {} }))))
      .toEqual({ ok: false, error: "the daemon's answer had no list of network connections" });
    const down = await loadCrossHostNetworkView(client(async () => { throw new DaemonConnectionError("Cannot connect to the OpenRig daemon at http://127.0.0.1:7433"); }));
    expect(down).toEqual({ ok: false, error: "Cannot connect to the OpenRig daemon at http://127.0.0.1:7433" });
  });
});
