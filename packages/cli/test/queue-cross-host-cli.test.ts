// OPR.0.4.6.MH3 C3 — the CLI edge of cross-host queue routing (D-2/D-3).
// Pins:
//   - resolveQueueHostDestination: human-seat classifier FIRST; <2 `@` =
//     passthrough; member@rig@<host> = the host stripped into hostId
//     (unconditional — queue destinations are canonical-only, so a typo dies
//     loud as an unknown HOST, not a rig-shaped error); 0.8.2:
//     pod-seat@rig@location@<network id> adds networkId beside hostId, and more
//     parts than that are refused here; --host adds hostExplicit: true and a
//     location taken from the address hostExplicit: false (a daemon reads a
//     host with no flag as an older CLI's --host);
//     --host + a DIFFERENT qualifier = structured ambiguity error;
//     empty trailing segment = structured error;
//   - the 3-part string NEVER leaves the CLI edge: the request body carries
//     the 2-part destination + the out-of-band hostId envelope (BR-1);
//   - D-2 explicit-only: no persisted-selection lookup anywhere on this path
//     (the resolver is pure; the commands add no selection fallback);
//   - local invocations post byte-identical bodies (no hostId key at all).

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QueueDeps } from "../src/commands/queue.js";
import { resolveQueueHostDestination } from "../src/commands/queue.js";
import { createProgram } from "../src/index.js";
import { DaemonConnectionError } from "../src/client.js";
import { queueRecoveryCommand } from "../src/queue-recovery-command.js";

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return {
    ...actual,
    getDaemonStatus: vi.fn(async () => ({ state: "running", healthy: true, pid: 1234, port: 7433 })),
    getDaemonUrl: vi.fn(() => "http://localhost:7433"),
  };
});

function makeDeps(): { deps: QueueDeps; calls: Array<{ method: string; path: string; body?: unknown }> } {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  return {
    calls,
    deps: {
      lifecycleDeps: {} as QueueDeps["lifecycleDeps"],
      clientFactory: () => ({
        get: vi.fn(async (path: string) => { calls.push({ method: "GET", path }); return { status: 200, data: {} }; }),
        getText: vi.fn(async () => ({ status: 200, data: "" })),
        post: vi.fn(async (path: string, body: unknown) => {
          calls.push({ method: "POST", path, body });
          return { status: 201, data: { qitemId: "qitem-test-1" } };
        }),
        delete: vi.fn(async () => ({ status: 204, data: null })),
        postText: vi.fn(async () => ({ status: 200, data: "" })),
        postExpectText: vi.fn(async () => ({ status: 200, data: "" })),
      }) as unknown as ReturnType<QueueDeps["clientFactory"]>,
    },
  };
}

describe("resolveQueueHostDestination (D-3)", () => {
  it("plain 2-part destination passes through untouched (with or without --host)", () => {
    expect(resolveQueueHostDestination("dev@rig-b")).toEqual({ ok: true, destination: "dev@rig-b", hostId: undefined });
    expect(resolveQueueHostDestination("dev@rig-b", "vps-b")).toEqual({ ok: true, destination: "dev@rig-b", hostId: "vps-b", hostExplicit: true });
  });

  it("3-part form splits on the LAST @ — trailing segment becomes hostId, said to be a location; the session stays 2-part", () => {
    // Red before: the location rode with no hostExplicit, which a daemon now reads as an older CLI's --host.
    expect(resolveQueueHostDestination("dev@rig-b@vps-b")).toEqual({ ok: true, destination: "dev@rig-b", hostId: "vps-b", hostExplicit: false });
  });

  // 0.8.2: an address adds @<network id> only to leave a network. The CLI splits it out of band; the daemon decides.
  it("4-part form: pod-seat@rig@location@<network id> splits into destination, hostId and networkId", () => {
    expect(resolveQueueHostDestination("orch-lead@acme@box-c@net7f3a9c"))
      .toEqual({ ok: true, destination: "orch-lead@acme", hostId: "box-c", hostExplicit: false, networkId: "net7f3a9c" });
    expect(resolveQueueHostDestination("a@b@c@d")).toEqual({ ok: true, destination: "a@b", hostId: "c", hostExplicit: false, networkId: "d" });
    // The 3-part form carries no networkId key at all.
    expect("networkId" in (resolveQueueHostDestination("orch-lead@acme@box-c") as object)).toBe(false);
  });

  it("4-part form with --host: the location is what --host must match", () => {
    expect(resolveQueueHostDestination("orch-lead@acme@box-c@net7f3a9c", "box-c"))
      .toEqual({ ok: true, destination: "orch-lead@acme", hostId: "box-c", hostExplicit: true, networkId: "net7f3a9c" });
    const res = resolveQueueHostDestination("orch-lead@acme@box-c@net7f3a9c", "net7f3a9c");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("host_qualifier_conflict");
  });

  it("more parts than an address has are refused locally, in words", () => {
    const res = resolveQueueHostDestination("a@b@c@d@e");
    expect(res).toEqual({
      ok: false,
      error: "invalid_host_qualified_destination",
      // One spelling of an address wherever a person reads it. Red before: these words said member@rig@<host>.
      message: "destination 'a@b@c@d@e' isn't an agent's address: an address is pod-seat@rig@location, with @<network id> added only to leave a network",
    });
  });

  it("an empty host or network segment beside a network id is refused locally", () => {
    for (const destination of ["orch-lead@acme@@net7f3a9c", "orch-lead@acme@box-c@"]) {
      const res = resolveQueueHostDestination(destination);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error).toBe("invalid_host_qualified_destination");
    }
  });

  it("human-seat refs are classified FIRST and never captured", () => {
    expect(resolveQueueHostDestination("human@kernel")).toEqual({ ok: true, destination: "human@kernel", hostId: undefined });
    expect(resolveQueueHostDestination("human-ops.1@host", "vps-b")).toEqual({ ok: true, destination: "human-ops.1@host", hostId: "vps-b", hostExplicit: true });
  });

  it("reserved trailing segment 'local' resolves to the explicit local envelope (daemon treats as the local path)", () => {
    expect(resolveQueueHostDestination("dev@rig-b@local")).toEqual({ ok: true, destination: "dev@rig-b", hostId: "local", hostExplicit: false });
  });

  it("--host + a DIFFERENT host qualifier = structured ambiguity error (never a silent precedence pick)", () => {
    const res = resolveQueueHostDestination("dev@rig-b@vps-b", "vps-c");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("host_qualifier_conflict");
  });

  it("--host + the MATCHING qualifier is fine (one host named twice)", () => {
    expect(resolveQueueHostDestination("dev@rig-b@vps-b", "vps-b")).toEqual({ ok: true, destination: "dev@rig-b", hostId: "vps-b", hostExplicit: true });
  });

  // An agent learns the address forms from --help first. Red before: --destination said only "Destination session (the seat
  // that owns the work)", and --to "Destination seat receiving the new qitem".
  it("create --destination and both handoffs' --to teach the address forms", () => {
    const queue = createProgram({ queueDeps: makeDeps().deps }).commands.find((c) => c.name() === "queue")!;
    const said = (verb: string, flag: string) => queue.commands.find((c) => c.name() === verb)!.options.find((o) => o.long === flag)!.description;
    expect(said("create", "--destination")).toContain("pod-seat@rig for a seat on this machine, or pod-seat@rig@location for one on another machine or on your network");
    for (const verb of ["handoff", "handoff-and-complete"]) {
      expect(said(verb, "--to")).toContain("pod-seat@rig on this machine, or pod-seat@rig@location on another registered machine");
      expect(said(verb, "--to")).toContain("A handoff doesn't cross the network: create work there with rig queue create --destination");
    }
  });

  it("empty trailing host segment = structured error", () => {
    const res = resolveQueueHostDestination("dev@rig-b@");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error).toBe("invalid_host_qualified_destination");
  });
});

describe("rig queue cross-host CLI wiring (C3)", () => {
  beforeEach(() => {
    // P21 HERMETIC: cross-host queue verbs derive the origin/actor from the seat env (X-OpenRig-Session);
    // stub a deterministic seat so an env-less harness doesn't abort pre-POST (was masked by the ambient env).
    vi.stubEnv("OPENRIG_SESSION_NAME", "seat@rig");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    process.exitCode = undefined;
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it("create --host <id>: body carries the 2-part destination + the hostId envelope", async () => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ queueDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "queue", "create",
      "--source", "orch@rig-a", "--destination", "dev@rig-b",
      "--host", "vps-b", "--body", "do thing", "--json",
    ]);
    const body = calls.find((c) => c.path === "/api/queue/create")!.body as Record<string, unknown>;
    expect(body.destinationSession).toBe("dev@rig-b");
    expect(body.hostId).toBe("vps-b");
  });

  it("create with the 3-part destination form: same envelope — the 3-part string never leaves the CLI", async () => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ queueDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "queue", "create",
      "--source", "orch@rig-a", "--destination", "dev@rig-b@vps-b",
      "--body", "do thing", "--json",
    ]);
    const body = calls.find((c) => c.path === "/api/queue/create")!.body as Record<string, unknown>;
    expect(body.destinationSession).toBe("dev@rig-b");
    expect(body.hostId).toBe("vps-b");
    expect(JSON.stringify(body)).not.toContain("dev@rig-b@vps-b");
  });

  it("local create posts NO hostId key at all (byte-identical local body)", async () => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ queueDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "queue", "create",
      "--source", "orch@rig-a", "--destination", "dev@rig-a",
      "--body", "do thing", "--json",
    ]);
    const body = calls.find((c) => c.path === "/api/queue/create")!.body as Record<string, unknown>;
    expect("hostId" in body).toBe(false);
    expect("hostExplicit" in body).toBe(false);
  });

  it("handoff --to member@rig@host: 2-part toSession + hostId envelope", async () => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ queueDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "queue", "handoff", "qitem-src-1",
      "--from", "worker@rig-a", "--to", "dev@rig-b@vps-b", "--json",
    ]);
    const body = calls.find((c) => c.path === "/api/queue/qitem-src-1/handoff")!.body as Record<string, unknown>;
    expect(body.toSession).toBe("dev@rig-b");
    expect(body.hostId).toBe("vps-b");
  });

  it("handoff-and-complete --host <id>: same envelope", async () => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ queueDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "queue", "handoff-and-complete", "qitem-src-1",
      "--from", "worker@rig-a", "--to", "dev@rig-b", "--host", "vps-b", "--json",
      "--resolution", "Accepted", "--note", "Audit only", "--summary", "Next step",
    ]);
    const body = calls.find((c) => c.path === "/api/queue/qitem-src-1/handoff-and-complete")!.body as Record<string, unknown>;
    expect(body.toSession).toBe("dev@rig-b");
    expect(body.hostId).toBe("vps-b");
    expect(body.resolution).toBe("Accepted");
    expect(body.transitionNote).toBe("Audit only");
    expect(body.body).toBeUndefined();
  });

  // 0.8.2: --host is the explicit transport selector, which the daemon never refuses or reroutes; it says so out of band. A
  // location taken from the address says so too, as false: a daemon reads a host with no flag as an older CLI's --host.
  it("create --host cloud1: hostExplicit true rides beside hostId; the destination's location alone sends false", async () => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ queueDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "queue", "create",
      "--source", "orch@rig-a", "--destination", "dev@rig-b", "--host", "cloud1", "--body", "do thing", "--json",
    ]);
    const body = calls.find((c) => c.path === "/api/queue/create")!.body as Record<string, unknown>;
    expect(body).toMatchObject({ destinationSession: "dev@rig-b", hostId: "cloud1", hostExplicit: true });

    const suffixOnly = makeDeps();
    const again = createProgram({ queueDeps: suffixOnly.deps });
    again.exitOverride();
    await again.parseAsync([
      "node", "rig", "queue", "create",
      "--source", "orch@rig-a", "--destination", "dev@rig-b@cloud1", "--body", "do thing", "--json",
    ]);
    const suffixBody = suffixOnly.calls.find((c) => c.path === "/api/queue/create")!.body as Record<string, unknown>;
    expect(suffixBody.hostId).toBe("cloud1");
    // Red before: no hostExplicit key at all, so the daemon read the location as --host cloud1.
    expect(suffixBody.hostExplicit).toBe(false);
  });

  it("handoff and handoff-and-complete send hostExplicit both ways: true for --host, false for a location in the address", async () => {
    for (const verb of ["handoff", "handoff-and-complete"]) {
      const sent = async (argv: string[]) => {
        const { deps, calls } = makeDeps();
        const program = createProgram({ queueDeps: deps });
        program.exitOverride();
        await program.parseAsync(["node", "rig", "queue", verb, "qitem-src-1", ...argv, "--summary", "Next step", "--json"]);
        return calls.find((c) => c.path === `/api/queue/qitem-src-1/${verb}`)!.body as Record<string, unknown>;
      };
      expect(await sent(["--to", "dev@rig-b", "--host", "cloud1"])).toMatchObject({ toSession: "dev@rig-b", hostId: "cloud1", hostExplicit: true });
      // Red before: the truthy spread dropped false, so the location went with no hostExplicit and read as --host cloud1.
      expect(await sent(["--to", "dev@rig-b@cloud1"])).toMatchObject({ toSession: "dev@rig-b", hostId: "cloud1", hostExplicit: false });
      // A seat on this machine carries no host, and so no flag.
      expect("hostExplicit" in await sent(["--to", "dev@rig-b"])).toBe(false);
    }
  });

  it("create with the 4-part form: destination, hostId and networkId out of band; the address string never leaves the CLI", async () => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ queueDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "queue", "create",
      "--source", "orch@rig-a", "--destination", "orch-lead@acme@box-c@net7f3a9c", "--body", "do thing", "--json",
    ]);
    const body = calls.find((c) => c.path === "/api/queue/create")!.body as Record<string, unknown>;
    expect(body).toMatchObject({ destinationSession: "orch-lead@acme", hostId: "box-c", hostExplicit: false, networkId: "net7f3a9c" });
    expect(JSON.stringify(body)).not.toContain("@box-c");
  });

  it("handoff and handoff-and-complete with the 4-part form carry networkId beside hostId", async () => {
    for (const verb of ["handoff", "handoff-and-complete"]) {
      const { deps, calls } = makeDeps();
      const program = createProgram({ queueDeps: deps });
      program.exitOverride();
      await program.parseAsync([
        "node", "rig", "queue", verb, "qitem-src-1", "--to", "orch-lead@acme@box-c@net7f3a9c", "--summary", "Next step", "--json",
      ]);
      const body = calls.find((c) => c.path === `/api/queue/qitem-src-1/${verb}`)!.body as Record<string, unknown>;
      expect(body).toMatchObject({ toSession: "orch-lead@acme", hostId: "box-c", hostExplicit: false, networkId: "net7f3a9c" });
    }
  });

  it("a destination with more parts than an address: refused locally in words, NOTHING posted, exit 1", async () => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ queueDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "queue", "create", "--source", "orch@rig-a", "--destination", "a@b@c@d@e", "--body", "do thing",
    ]);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain("isn't an agent's address");
    expect(process.exitCode).toBe(1);
  });

  it("conflicting --host + qualifier: local structured error, NOTHING posted, exit 1", async () => {
    const { deps, calls } = makeDeps();
    const program = createProgram({ queueDeps: deps });
    program.exitOverride();
    await program.parseAsync([
      "node", "rig", "queue", "handoff", "qitem-src-1",
      "--from", "worker@rig-a", "--to", "dev@rig-b@vps-b", "--host", "vps-c", "--json",
    ]);
    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(process.exitCode).toBe(1);
  });
});

// 0.8.2: the daemon decides a queue destination. These pin how this CLI prints what it answers.
describe("rig queue: the daemon's answers for network destinations (0.8.2)", () => {
  const NETWORK_ANSWER = {
    network: { bindingId: "bind-1", networkId: "net7f3a9c", address: "orch-lead@acme@box-c" },
    localQitemId: "qitem-local-1", hubQitemId: "hub-1", peer: "orch-lead@acme@box-c", state: "sent",
    message: "Sent to orch-lead@acme@box-c over the network.",
  };
  let stdout: string[];
  let stderr: string[];
  beforeEach(() => {
    vi.stubEnv("OPENRIG_SESSION_NAME", "seat@rig");
    stdout = []; stderr = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { stdout.push(a.map(String).join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { stderr.push(a.map(String).join(" ")); });
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    process.exitCode = undefined;
  });
  afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); process.exitCode = undefined; });

  function answering(status: number, data: unknown) {
    const { deps, calls } = makeDeps();
    const client = deps.clientFactory("http://localhost:7433");
    (client.post as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (path: string, body: unknown) => {
      calls.push({ method: "POST", path, body });
      return { status, data };
    });
    return { deps: { ...deps, clientFactory: () => client }, calls };
  }
  const create = async (deps: QueueDeps, ...extra: string[]) => {
    const program = createProgram({ queueDeps: deps });
    program.exitOverride();
    await program.parseAsync(["node", "rig", "queue", "create", "--source", "orch@rig-a", "--destination", "orch-lead@acme@box-c", "--body", "do thing", ...extra]);
  };

  it("a create the daemon sent to the network prints its words and skips the read-back and delivery wait", async () => {
    const { deps, calls } = answering(201, NETWORK_ANSWER);
    await create(deps, "--verify");
    expect(stdout).toEqual(["Sent to orch-lead@acme@box-c over the network."]);
    expect(stderr.join("\n")).toContain("--verify has no delivery to wait for here: this work went to the network.");
    // One write and nothing read back: there's no local row addressed to the destination.
    expect(calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual(["/api/queue/create"]);
    expect(calls.filter((c) => c.method === "GET" && c.path.startsWith("/api/queue/"))).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  // A create whose answer was lost, for a location no host in this CLI's registry names: the daemon it reached may have
  // sent it to the network as a request, which that daemon keeps under the create's id, so that's where it's read.
  it("a lost answer to a create for a location no host here names: the recovery reads the request on the daemon reached", async () => {
    const home = mkdtempSync(join(tmpdir(), "openrig-no-hosts-"));
    vi.stubEnv("OPENRIG_HOME", home);
    try {
      const { deps, calls } = makeDeps();
      const client = deps.clientFactory("http://localhost:7433");
      (client.post as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (path: string, body: unknown) => {
        calls.push({ method: "POST", path, body });
        throw new DaemonConnectionError("Reply connection lost");
      });
      await create({ ...deps, clientFactory: () => client }, "--id", "qitem-net-lost").catch(() => undefined);
      const said = stderr.join("\n");
      // Red before: the only read named was OPENRIG_URL='<destination-daemon-url>', a daemon URL no entry gives box-c.
      expect(said).toContain("'box-c' isn't a host in this CLI's registry, so the daemon this command reached may have sent this create to the network "
        + `as a request, which it keeps under this id: at the same endpoint and OPENRIG_HOME, run ${queueRecoveryCommand("qitem-net-lost")}.`);
      // The same-id retry and the registered-host read stay.
      expect(said).toContain("--id 'qitem-net-lost'");
      expect(said).toContain("For destination host 'box-c', replace <destination-daemon-url> with its registered daemon URL");
      // Nothing was sent again.
      expect(calls.filter((c) => c.path === "/api/queue/create")).toHaveLength(1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("--json prints the daemon's whole answer", async () => {
    const { deps } = answering(201, NETWORK_ANSWER);
    await create(deps, "--json");
    expect(JSON.parse(stdout[0]!)).toEqual(NETWORK_ANSWER);
  });

  // A return route given with work for the network is delivered without (a network request carries none), and the daemon
  // says so beside its answer. Red before: text output printed only the message, so the person never saw it.
  it("the daemon's words that a return route wasn't carried print on stderr beside the result", async () => {
    const words = "A network request carries no return route; the requester reads its answer on the request item.";
    const { deps } = answering(201, { ...NETWORK_ANSWER, returnRouteNotCarried: words });
    await create(deps);
    expect(stdout).toEqual(["Sent to orch-lead@acme@box-c over the network."]);
    expect(stderr).toContain(`Note: ${words}`);
    expect(process.exitCode).toBeUndefined();
  });

  // So are its words that a priority, tier, tags or lineage weren't carried. Red before: text output never printed them.
  it("the daemon's words that options weren't carried print on stderr beside the result", async () => {
    const words = "Network requests carry only their body, summary and id, so these options aren't carried: priority critical.";
    const { deps } = answering(201, { ...NETWORK_ANSWER, optionsNotCarried: words });
    await create(deps, "--priority", "critical");
    expect(stdout).toEqual(["Sent to orch-lead@acme@box-c over the network."]);
    expect(stderr).toContain(`Note: ${words}`);
    expect(process.exitCode).toBeUndefined();
  });

  // And its words that the same id was pushed to a host earlier and may have arrived there, so this may be a second
  // delivery. Red before: text output never printed them.
  it("the daemon's possible-duplicate advisory prints on stderr beside the result", async () => {
    const words = "qitem qitem-local-1 was pushed from here to host 'box-c' earlier, and whether that push arrived there isn't known, so this request may be a second delivery of the same work.";
    const { deps } = answering(201, { ...NETWORK_ANSWER, advisories: [{ code: "possible_duplicate", message: words }] });
    await create(deps);
    expect(stdout).toEqual(["Sent to orch-lead@acme@box-c over the network."]);
    expect(stderr).toContain(`Note: ${words}`);
    expect(process.exitCode).toBeUndefined();
  });

  it("a network create the hub refused prints its words on stderr and exits 1", async () => {
    const { deps } = answering(201, { ...NETWORK_ANSWER, state: "refused", message: "No agent at orch-lead@acme@box-c on this network." });
    await create(deps);
    expect(stderr).toContain("No agent at orch-lead@acme@box-c on this network.");
    expect(stdout).toEqual([]);
    expect(process.exitCode).toBe(1);
  });

  it("the daemon's notice (an alias whose machine id it doesn't know yet) prints on stderr beside the result", async () => {
    const notice = "Sent through your registered host 'cloud1'. Its machine id isn't known yet, so OpenRig can't confirm it's the machine 'cloud1' on your network. To choose it explicitly, use --host cloud1. To learn its id, run rig host doctor cloud1.";
    for (const verb of ["create", "handoff"]) {
      stderr.length = 0;
      const { deps } = answering(201, { qitemId: "qitem-test-1", notice });
      const program = createProgram({ queueDeps: deps });
      program.exitOverride();
      await program.parseAsync(verb === "create"
        ? ["node", "rig", "queue", "create", "--source", "orch@rig-a", "--destination", "dev@rig-b@cloud1", "--body", "do thing", "--json"]
        : ["node", "rig", "queue", "handoff", "qitem-src-1", "--to", "dev@rig-b@cloud1", "--summary", "Next step", "--json"]);
      expect(stderr).toContain(notice);
    }
  });

  it("a handoff to a network address: the daemon's refusal words are printed and the exit is 1", async () => {
    for (const verb of ["handoff", "handoff-and-complete"]) {
      stdout.length = 0;
      process.exitCode = undefined;
      const message = "a handoff across the network isn't supported yet; create the work there with rig queue create --destination orch-lead@acme@box-c";
      const { deps } = answering(400, { error: "network_handoff_unsupported", message });
      const program = createProgram({ queueDeps: deps });
      program.exitOverride();
      await program.parseAsync(["node", "rig", "queue", verb, "qitem-src-1", "--to", "orch-lead@acme@box-c", "--summary", "Next step"]);
      expect(stdout.join("\n")).toContain(message);
      expect(stdout.join("\n")).toContain("network_handoff_unsupported");
      expect(process.exitCode).toBe(1);
    }
  });
});
