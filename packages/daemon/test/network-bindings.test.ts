// `rig network` bindings: a selected local seat joined to one hub participant. The credential lives in a private file
// and never comes back over the API; disconnect stops the binding and removes the credential, and local work stays. The
// participant's address is `pod-seat@rig@location`; it's known by the connection the hub issued it, one active binding
// per connection, and the hub's later answers are written on the same binding.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import { bindingAddress, bindingSeat, memberKey, NetworkBindingError, NetworkBindingStore, networkCredentialFile, readNetworkCredential } from "../src/domain/network/network-bindings.js";
import { networkRoutes } from "../src/routes/network.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { isHostedMemberAt } from "../src/domain/rosters.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";

describe("network bindings", () => {
  let db: Database.Database;
  let rigs: RigRepository;
  let home: string;
  let store: NetworkBindingStore;
  let seq = 0;
  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    rigs = new RigRepository(db);
    home = mkdtempSync(join(tmpdir(), "openrig-network-"));
    store = new NetworkBindingStore(db, home);
  });
  afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

  function seat(session: string) {
    const rig = rigs.listRigs().find((r) => r.name === "lab") ?? rigs.createRig("lab");
    const node = rigs.addNode(rig.id, `n${++seq}`, { runtime: "claude-code" });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(`s${seq}`, node.id, session);
    return node;
  }
  /** A seat whose pod and member keep the network's name rule: its node is `<pod>.<member>` in that pod, and its session
   *  `<pod>-<member>@<rig>`. */
  function podSeat(pod: string, member: string, rigName = "lab") {
    const rig = rigs.listRigs().find((r) => r.name === rigName) ?? rigs.createRig(rigName);
    const podId = `pod-${rig.id}-${pod}`;
    db.prepare("INSERT OR IGNORE INTO pods (id, rig_id, namespace, label) VALUES (?, ?, ?, ?)").run(podId, rig.id, pod, pod);
    const node = rigs.addNode(rig.id, `${pod}.${member}`, { runtime: "claude-code", podId });
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, 'running')").run(`s${++seq}`, node.id, `${pod}-${member}@${rigName}`);
    return node;
  }
  const HUB_SEAT = "dev-impl@lab@host-1a2b3c4d";
  const connect = (session: string, over: Record<string, unknown> = {}) =>
    store.create({ session, hubUrl: "https://hub.example/mcp", hubSeat: HUB_SEAT, token: "tok-123", ...over });

  it("binds a local seat by its node, keeps the token in a private file, and never lists it", () => {
    const node = seat("dev-impl@lab");
    const binding = connect("dev-impl@lab");
    // Bound with a hub URL and token, it has no connection or network until the hub says them.
    expect(binding).toMatchObject({ nodeId: node.id, localSession: "dev-impl@lab", hubUrl: "https://hub.example/mcp", hubSeat: HUB_SEAT,
      connectionId: null, networkId: null, state: "active", lastContactAt: null });
    expect(binding.id).toMatch(/^netb-[0-9a-f]{20}$/);
    const file = networkCredentialFile(home, binding.id);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(file, "..")).mode & 0o777).toBe(0o700);
    expect(readNetworkCredential(home, binding.id)).toBe("tok-123");
    expect(JSON.stringify(store.list())).not.toContain("tok-123");
  });

  it("refuses an unknown seat, a second binding for a seat or a participant's connection, and a credential in the URL", () => {
    expect(() => connect("nobody@lab")).toThrow(expect.objectContaining({ code: "seat_not_found", status: 404 }));
    seat("a@lab"); seat("b@lab");
    connect("a@lab", { connection: "con_alex", network: "net7f3a9c" });
    expect(() => connect("a@lab", { hubSeat: "other-seat@lab@host-1a2b3c4d" })).toThrow(expect.objectContaining({ code: "seat_already_connected", status: 409 }));
    expect(() => connect("b@lab", { connection: "con_alex" })).toThrow(expect.objectContaining({ code: "participant_already_connected", status: 409 }));
    expect(() => connect("b@lab", { hubSeat: "dev-c@lab@host-1a2b3c4d", hubUrl: "https://user:secret@hub.example/mcp" })).toThrow(expect.objectContaining({ code: "invalid_hub_url" }));
    expect(() => connect("b@lab", { hubSeat: "dev-c@lab@host-1a2b3c4d", token: "two words" })).toThrow(expect.objectContaining({ code: "invalid_token" }));
    expect(() => connect("b@lab", { hubSeat: "not-an-address" })).toThrow(expect.objectContaining({ code: "invalid_hub_seat" }));
    expect(() => connect("b@lab", { connection: "two words" })).toThrow(expect.objectContaining({ code: "invalid_connection" }));
    expect(() => connect("b@lab", { network: "" })).toThrow(expect.objectContaining({ code: "invalid_network" }));
    // Every refusal above left no credential behind.
    expect(store.list()).toHaveLength(1);
  });

  it("a hub seat is an agent's address, pod-seat@rig@location: three non-empty parts, kept byte for byte", () => {
    seat("a@lab");
    for (const hubSeat of ["alex@team", "alex@n-net7f3a9c", "alex", "dev-a@lab@host-1a2b3c4d@net7f3a9c", "dev-a@@host-1a2b3c4d", "@lab@host-1a2b3c4d", "dev a@lab@host-1a2b3c4d"]) {
      expect(() => connect("a@lab", { hubSeat })).toThrow(expect.objectContaining({ code: "invalid_hub_seat" }));
    }
    let message = "";
    try { connect("a@lab", { hubSeat: "alex@team" }); } catch (error) { message = (error as Error).message; }
    expect(message).toBe("'alex@team' isn't an agent's address on the network: pod-seat@rig@location, three parts, as the hub assigned it.");
    expect(store.list()).toHaveLength(0);
    // Case is kept: an uppercase rig or location is another address, never folded.
    expect(connect("a@lab", { hubSeat: " dev-a@Lab@HostSeven " }).hubSeat).toBe("dev-a@Lab@HostSeven");
  });

  it("one active binding per connection, never per address: the same connection is refused with both addresses named, the same address isn't", () => {
    seat("a@lab"); seat("b@lab"); seat("c@lab");
    const first = connect("a@lab", { connection: "con_alex", network: "net7f3a9c" });
    expect(first).toMatchObject({ hubSeat: HUB_SEAT, connectionId: "con_alex", networkId: "net7f3a9c" });
    let message = "";
    try { connect("b@lab", { hubSeat: "dev-other@lab@host-1a2b3c4d", connection: "con_alex", network: "net7f3a9c" }); } catch (error) {
      expect(error).toMatchObject({ code: "participant_already_connected", status: 409 });
      message = (error as Error).message;
    }
    expect(message).toBe(`dev-other@lab@host-1a2b3c4d at https://hub.example/mcp is already connected here as ${HUB_SEAT} (${first.id}), the same participant: the hub gave both the connection con_alex. Disconnect ${first.id} first.`);
    // A binding still waiting for the hub's ids is never refused by the address it was given: a freed address binds again.
    expect(connect("b@lab")).toMatchObject({ hubSeat: HUB_SEAT, connectionId: null, networkId: null, state: "active" });
    // An ended binding's connection is free to bind again.
    store.disconnect(first.id);
    expect(connect("c@lab", { connection: "con_alex", network: "net7f3a9c" })).toMatchObject({ connectionId: "con_alex", state: "active" });
    expect(store.active().map((b) => b.connectionId).sort()).toEqual(["con_alex", null].sort());
  });

  describe("the hub's answer, written on the same binding", () => {
    const requests = (nodeId: string) => {
      const insert = db.prepare(`INSERT INTO network_requests (local_qitem_id, binding_id, node_id, hub_url, hub_seat, peer, hub_qitem_id, body_sha256, created_at, settled_at)
        VALUES (?, ?, ?, 'https://hub.example/mcp', ?, 'peer-seat@lab@host-5e6f7a8b', ?, 'sha', '2026-12-01T00:00:00.000Z', ?)`);
      return (id: string, bindingId: string, settledAt: string | null = null) => insert.run(id, bindingId, nodeId, HUB_SEAT, `hub-${id}`, settledAt);
    };
    const requestConnections = () => Object.fromEntries((db.prepare("SELECT local_qitem_id AS id, connection_id AS connection FROM network_requests ORDER BY local_qitem_id").all() as
      Array<{ id: string; connection: string | null }>).map((r) => [r.id, r.connection]));

    it("keeps the binding's id while its address moves, and its requests, settled ones too, take the connection it learns", () => {
      const node = seat("a@lab");
      const binding = connect("a@lab");
      const record = requests(node.id);
      record("q-open", binding.id);
      record("q-settled", binding.id, "2026-12-02T00:00:00.000Z");
      record("q-other", "netb-00000000000000000099");
      const learned = store.updateFromHub(binding.id, { hubSeat: HUB_SEAT, connection: "con_alex", network: "net7f3a9c" });
      expect(learned).toMatchObject({ id: binding.id, hubSeat: HUB_SEAT, connectionId: "con_alex", networkId: "net7f3a9c", state: "active" });
      // Only this binding's requests, recorded before it had a connection, take it: settled ones too, so a same-id retry of one
      // is read as that request. Red before: q-settled kept no connection.
      expect(requestConnections()).toEqual({ "q-open": "con_alex", "q-other": null, "q-settled": "con_alex" });

      // A rename moves the address on the same connection, and the name it's listed as.
      const moved = store.updateFromHub(binding.id, { hubSeat: "dev-renamed@lab@host-1a2b3c4d", connection: "con_alex", network: "net7f3a9c", participantName: "dev-renamed@lab" });
      expect(moved).toMatchObject({ id: binding.id, hubSeat: "dev-renamed@lab@host-1a2b3c4d", connectionId: "con_alex", participantName: "dev-renamed@lab" });
      // A held answer names no address: the one the binding has stays.
      expect(store.updateFromHub(binding.id, { connection: "con_alex", network: "net7f3a9c" }).hubSeat).toBe("dev-renamed@lab@host-1a2b3c4d");
      // Once it has a connection, a later request isn't stamped again by an answer.
      record("q-later", binding.id);
      store.updateFromHub(binding.id, { hubSeat: HUB_SEAT, connection: "con_alex", network: "net7f3a9c" });
      expect(requestConnections()["q-later"]).toBeNull();
      expect(store.list()).toHaveLength(1);
    });

    it("a binding with no connection yet that the account revives with a new key: its requests, settled ones too, take that connection", () => {
      const node = seat("a@lab");
      const binding = connect("a@lab");
      const record = requests(node.id);
      record("q-open", binding.id);
      record("q-settled", binding.id, "2026-12-02T00:00:00.000Z");
      record("q-other", "netb-00000000000000000099");
      const revived = store.reconnected(binding.id, { token: "tok-new", hubSeat: HUB_SEAT, connection: "con_alex", network: "net7f3a9c" });
      expect(revived).toMatchObject({ id: binding.id, connectionId: "con_alex", state: "active" });
      // Red before: q-open and q-settled kept no connection, so a later binding for con_alex never took the open one, and a
      // same-id retry of either was refused as another request.
      expect(requestConnections()).toEqual({ "q-open": "con_alex", "q-other": null, "q-settled": "con_alex" });
    });

    it("refuses, changing nothing, a connection another active binding holds, an answer that isn't an address, and an ended binding", () => {
      seat("a@lab"); seat("b@lab");
      const alex = connect("a@lab", { connection: "con_alex", network: "net7f3a9c" });
      const other = connect("b@lab", { hubSeat: "dev-b@lab@host-1a2b3c4d" });
      const before = store.get(other.id);
      expect(() => store.updateFromHub(other.id, { hubSeat: "dev-b@lab@host-1a2b3c4d", connection: "con_alex", network: "net7f3a9c" }))
        .toThrow(expect.objectContaining({ code: "participant_already_connected", status: 409 }));
      expect(() => store.updateFromHub(other.id, { hubSeat: "alex@team", connection: "con_bea", network: "net7f3a9c" }))
        .toThrow(expect.objectContaining({ code: "invalid_hub_seat" }));
      expect(() => store.updateFromHub(other.id, { hubSeat: "dev-b@lab@host-1a2b3c4d", connection: "con_bea", network: "" }))
        .toThrow(expect.objectContaining({ code: "invalid_network" }));
      expect(store.get(other.id)).toEqual(before);
      store.disconnect(alex.id);
      expect(() => store.updateFromHub(alex.id, { hubSeat: HUB_SEAT, connection: "con_alex", network: "net7f3a9c" }))
        .toThrow(expect.objectContaining({ code: "binding_not_active", status: 409 }));
      // With the first ended, its connection is free for the other.
      expect(store.updateFromHub(other.id, { hubSeat: "dev-b@lab@host-1a2b3c4d", connection: "con_alex", network: "net7f3a9c" })).toMatchObject({ id: other.id, connectionId: "con_alex" });
    });
  });

  it("plain http needs the person's choice: refused with the remedy, then recorded and marked unencrypted with --allow-http", () => {
    seat("a@lab");
    const http = { hubUrl: "http://hub.internal:7433/mcp" };
    let message = "";
    try { connect("a@lab", http); } catch (error) {
      expect(error).toMatchObject({ code: "http_not_allowed", status: 400 });
      message = (error as Error).message;
    }
    expect(message).toContain("unencrypted");
    expect(message).toContain("https URL");
    expect(message).toContain("--allow-http");
    expect(store.list()).toHaveLength(0);
    expect(existsSync(join(home, "network-secrets"))).toBe(false);

    const binding = connect("a@lab", { ...http, allowHttp: true });
    // The scheme is kept as given, never switched.
    expect(binding).toMatchObject({ hubUrl: "http://hub.internal:7433/mcp", allowHttp: true, unencrypted: true });
    expect(store.list()).toEqual([expect.objectContaining({ id: binding.id, allowHttp: true, unencrypted: true })]);
    expect(JSON.stringify(store.list())).not.toContain("tok-123");
    // https needs no choice and isn't marked.
    seat("b@lab");
    expect(connect("b@lab", { hubSeat: "dev-b@lab@host-1a2b3c4d" })).toMatchObject({ hubUrl: "https://hub.example/mcp", allowHttp: false, unencrypted: false });
  });

  it("disconnect ends the binding by id or by seat, removes the credential, and frees the seat to connect again", () => {
    seat("a@lab");
    const first = connect("a@lab");
    const ended = store.disconnect("a@lab", "moving to another account");
    expect(ended).toMatchObject({ id: first.id, state: "disconnected", stateReason: "moving to another account" });
    expect(existsSync(networkCredentialFile(home, first.id))).toBe(false);
    expect(() => readNetworkCredential(home, first.id)).toThrow(expect.objectContaining({ code: "credential_missing" }));
    // A second disconnect is the same answer, not an error.
    expect(store.disconnect(first.id).state).toBe("disconnected");
    const again = connect("a@lab");
    expect(again.id).not.toBe(first.id);
    expect(store.active().map((b) => b.id)).toEqual([again.id]);
    // Two binds in the same millisecond list in id order, so compare by id.
    expect(Object.fromEntries(store.list().map((b) => [b.id, b.state]))).toEqual({ [first.id]: "disconnected", [again.id]: "active" });
  });

  it("a binding is also found by its seat's address on the network, after its id and its local seat", () => {
    seat("dev-impl@lab");
    seat("dev-qa@lab");
    const bound = connect("dev-impl@lab");
    // Red before (08516bc75): the bind above was refused there (a hub seat was member@rig); find took only a binding id or a
    // local session, so the address whoami and status print found nothing ("No network binding or connected seat is named ...").
    expect(store.find(HUB_SEAT)?.id).toBe(bound.id);
    expect(store.find(bound.id)?.id).toBe(bound.id);
    expect(store.find("dev-impl@lab")?.id).toBe(bound.id);
    // The local seat comes before an address: a binding whose address happens to spell another seat's session isn't it.
    const other = connect("dev-qa@lab", { hubSeat: "dev-impl@lab@host-5e6f7a8b" });
    expect(store.find("dev-qa@lab")?.id).toBe(other.id);
    expect(store.find("dev-impl@lab@host-5e6f7a8b")?.id).toBe(other.id);
    // Only an active binding is found by its address, and byte for byte.
    expect(store.find("Dev-impl@lab@host-1a2b3c4d")).toBeNull();
    store.disconnect(bound.id);
    expect(store.find(HUB_SEAT)).toBeNull();
    // ofSeat is the seat's own binding only, never one found by an address.
    expect(store.ofSeat("dev-qa@lab")?.id).toBe(other.id);
    expect(store.ofSeat("dev-impl@lab@host-5e6f7a8b")).toBeNull();
  });

  it("an address two active bindings share names neither: find refuses it in words, and each is still found by its id or seat", () => {
    seat("a@lab"); seat("b@lab");
    const first = connect("a@lab", { connection: "con_alex", network: "net7f3a9c" });
    const second = connect("b@lab");
    const both = [first, second].sort((x, y) => (x.createdAt === y.createdAt ? (x.id < y.id ? -1 : 1) : x.createdAt < y.createdAt ? -1 : 1));
    // Red before: find took the older of the two, so an address named whichever binding happened to be made first.
    expect(() => store.find(HUB_SEAT)).toThrow(expect.objectContaining({ code: "binding_ambiguous", status: 409,
      message: `${HUB_SEAT} is the address of more than one active binding here (${both.map((b) => b.id).join(", ")}), so it names neither. Use the binding's id.` }));
    expect(store.find(first.id)?.id).toBe(first.id);
    expect(store.find("b@lab")?.id).toBe(second.id);
    // With one of them ended, the address names the other again.
    store.disconnect(first.id);
    expect(store.find(HUB_SEAT)?.id).toBe(second.id);
  });

  it("local disconnect records provider removal before returning", () => {
    seat("a@lab");
    const binding = connect("a@lab", { provider: { id: "example", installation: "local", participant: "alex" }, removal: { revision: "r1", token: "remove-only" } });
    expect(store.disconnect(binding.id)).toMatchObject({ state: "disconnected", providerRemoval: "pending", providerRemovalRevision: "r1" });
  });

  it("a revoked binding is ended the same way, and contact and errors are recorded on the active one", () => {
    seat("a@lab");
    const binding = connect("a@lab");
    store.recordError(binding.id, "hub answered 503");
    expect(store.get(binding.id)!.lastError).toBe("hub answered 503");
    // Hub text can carry terminal escapes; status prints it, so control characters are replaced.
    store.recordError(binding.id, "hub said \u001b[31mred\u0007");
    expect(store.get(binding.id)!.lastError).toBe("hub said  [31mred ");
    store.recordContact(binding.id, new Date("2026-11-11T18:30:00.000Z"));
    expect(store.get(binding.id)).toMatchObject({ lastContactAt: "2026-11-11T18:30:00.000Z", lastError: null });
    expect(store.markRevoked(binding.id, "the hub refused the credential")).toMatchObject({ state: "revoked", stateReason: "the hub refused the credential" });
    expect(existsSync(networkCredentialFile(home, binding.id))).toBe(false);
  });

  it("refuses a credential file that others can read", async () => {
    seat("a@lab");
    const binding = connect("a@lab");
    const { chmodSync } = await import("node:fs");
    chmodSync(networkCredentialFile(home, binding.id), 0o644);
    expect(() => readNetworkCredential(home, binding.id)).toThrow(NetworkBindingError);
    expect(readFileSync(networkCredentialFile(home, binding.id), "utf8")).toContain("tok-123");
  });

  it("a refused bind removes only what it created: a file already at the path stays, and a failed insert takes its credential with it", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    seat("a@lab");
    const fixed = "netb-00000000000000000001";
    const pinned = new NetworkBindingStore(db, home, () => new Date(), () => fixed);
    const path = networkCredentialFile(home, fixed);
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(path, "someone else's file", { mode: 0o600 });
    expect(() => pinned.create({ session: "a@lab", hubUrl: "https://hub.example/mcp", hubSeat: HUB_SEAT, token: "tok" })).toThrow(/EEXIST/);
    expect(readFileSync(path, "utf8")).toBe("someone else's file");
    expect(store.list()).toHaveLength(0);

    db.exec("CREATE TRIGGER refuse_bind BEFORE INSERT ON network_bindings BEGIN SELECT RAISE(ABORT, 'refused for the test'); END;");
    const other = new NetworkBindingStore(db, home, () => new Date(), () => "netb-00000000000000000002");
    expect(() => other.create({ session: "a@lab", hubUrl: "https://hub.example/mcp", hubSeat: HUB_SEAT, token: "tok" })).toThrow(/refused for the test/);
    expect(existsSync(networkCredentialFile(home, "netb-00000000000000000002"))).toBe(false);
    expect(store.list()).toHaveLength(0);
  });

  it("a disconnect whose credential can't be removed still ends the binding, says so, and the retry it names removes it", async () => {
    const { chmodSync } = await import("node:fs");
    seat("a@lab");
    const binding = connect("a@lab");
    const secrets = join(home, "network-secrets");
    chmodSync(secrets, 0o500);
    let message = "";
    try {
      try { store.disconnect("a@lab"); } catch (error) {
        expect(error).toMatchObject({ code: "credential_cleanup_failed", status: 500 });
        message = (error as Error).message;
      }
      expect(store.get(binding.id)!.state).toBe("disconnected");
      expect(store.active()).toHaveLength(0);
    } finally {
      chmodSync(secrets, 0o700);
    }
    // The seat's name no longer finds an ended binding, so the message names the id to retry with.
    expect(() => store.disconnect("a@lab")).toThrow(expect.objectContaining({ code: "binding_not_found" }));
    const retry = /`rig network disconnect (\S+)`/.exec(message)?.[1];
    expect(retry).toBe(binding.id);
    expect(store.disconnect(retry!).state).toBe("disconnected");
    expect(existsSync(networkCredentialFile(home, binding.id))).toBe(false);
  });

  it("a failed bind into a folder that was already there removes only its own credential file", async () => {
    const { mkdirSync, readFileSync: read, writeFileSync } = await import("node:fs");
    seat("a@lab");
    const id = "netb-00000000000000000004";
    const path = networkCredentialFile(home, id);
    mkdirSync(join(path, ".."), { recursive: true, mode: 0o700 });
    writeFileSync(join(path, "..", "other.txt"), "keep me");
    db.exec("CREATE TRIGGER refuse_bind BEFORE INSERT ON network_bindings BEGIN SELECT RAISE(ABORT, 'refused for the test'); END;");
    const pinned = new NetworkBindingStore(db, home, () => new Date(), () => id);
    expect(() => pinned.create({ session: "a@lab", hubUrl: "https://hub.example/mcp", hubSeat: HUB_SEAT, token: "tok" })).toThrow(/refused for the test/);
    expect(existsSync(path)).toBe(false);
    expect(read(join(path, "..", "other.txt"), "utf8")).toBe("keep me");
  });

  it("the credential sweep removes folders whose binding isn't active and leaves the active one and other names", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    seat("a@lab"); seat("b@lab");
    const kept = connect("a@lab");
    const ended = connect("b@lab", { hubSeat: "dev-b@lab@host-1a2b3c4d" });
    store.disconnect(ended.id);
    // An ended binding whose removal failed, a folder a stop left before its row, and a name that isn't a binding.
    const leftovers = [ended.id, "netb-00000000000000000009"];
    for (const id of leftovers) {
      mkdirSync(join(networkCredentialFile(home, id), ".."), { recursive: true, mode: 0o700 });
      writeFileSync(networkCredentialFile(home, id), "{}", { mode: 0o600 });
    }
    mkdirSync(join(home, "network-secrets", "notes"));
    expect(store.sweepCredentials()).toEqual({ removed: [...leftovers].sort(), failed: [] });
    for (const id of leftovers) expect(existsSync(join(networkCredentialFile(home, id), ".."))).toBe(false);
    expect(readNetworkCredential(home, kept.id)).toBe("tok-123");
    expect(existsSync(join(home, "network-secrets", "notes"))).toBe(true);
  });

  it("a corrupt credential file is refused by its path alone, without quoting what it holds", async () => {
    const { writeFileSync } = await import("node:fs");
    seat("a@lab");
    const binding = connect("a@lab");
    writeFileSync(networkCredentialFile(home, binding.id), "tok-SECRET-not-json", { mode: 0o600 });
    let message = "";
    try { readNetworkCredential(home, binding.id); } catch (error) {
      expect(error).toMatchObject({ code: "credential_invalid" });
      message = (error as Error).message;
    }
    expect(message).toContain(networkCredentialFile(home, binding.id));
    expect(message).not.toContain("SECRET");
  });

  describe("routes", () => {
    const SELF = "host-1a2b3c4d";
    const app = (bearerToken: string | null = null, selfHostId: string | null = SELF) => {
      const router = new Hono();
      router.use("*", async (c, next) => { c.set("rigRepo" as never, rigs as never); await next(); });
      router.route("/api/network", networkRoutes({ bearerToken, home, selfHostId: () => selfHostId }));
      return router;
    };
    const post = (a: Hono, path: string, body: unknown, auth?: string) => a.request(path, {
      method: "POST", headers: { "Content-Type": "application/json", ...(auth ? { Authorization: `Bearer ${auth}` } : {}) }, body: JSON.stringify(body),
    });

    it("connects, lists without the token, refuses with the store's code, and disconnects", async () => {
      podSeat("dev", "impl");
      const a = app();
      const created = await post(a, "/api/network/bindings", { session: "dev-impl@lab", hubUrl: "https://hub.example/mcp", hubSeat: HUB_SEAT, token: "tok-9" });
      expect(created.status).toBe(201);
      const binding = await created.json() as { id: string };
      // Made with a hub URL and token, it waits for the hub's ids (its first rig_team answer) before it takes work.
      expect(binding).toMatchObject({ hubSeat: HUB_SEAT, connectionId: null, networkId: null, state: "active" });
      const listed = await (await a.request("/api/network/bindings")).text();
      expect(listed).toContain(binding.id);
      expect(listed).not.toContain("tok-9");
      const dup = await post(a, "/api/network/bindings", { session: "dev-impl@lab", hubUrl: "https://hub.example/mcp", hubSeat: "dev-x@lab@host-1a2b3c4d", token: "tok-9" });
      expect(dup.status).toBe(409);
      expect(await dup.json()).toMatchObject({ error: "seat_already_connected" });
      const ended = await post(a, `/api/network/bindings/${binding.id}/disconnect`, { reason: "done" });
      expect(ended.status).toBe(200);
      expect(await ended.json()).toMatchObject({ state: "disconnected", stateReason: "done" });
    });

    it("with an operator bearer configured, writes need it and reads don't", async () => {
      podSeat("dev", "impl");
      const a = app("op-secret");
      const body = { session: "dev-impl@lab", hubUrl: "https://hub.example/mcp", hubSeat: HUB_SEAT, token: "tok-9" };
      expect((await post(a, "/api/network/bindings", body)).status).toBe(401);
      expect((await a.request("/api/network/bindings")).status).toBe(200);
      const created = await post(a, "/api/network/bindings", body, "op-secret");
      expect(created.status).toBe(201);
      const { id } = await created.json() as { id: string };
      expect((await post(a, `/api/network/bindings/${id}/disconnect`, {})).status).toBe(401);
      expect((await post(a, `/api/network/bindings/${id}/disconnect`, {}, "op-secret")).status).toBe(200);
    });

    // --hub --as <address>: the address the hub assigned is checked as the account's answer is, before anything is stored.
    it("with a hub URL, the address must be the seat's own name at this machine's id, byte for byte; anything else is refused in words and nothing is stored", async () => {
      podSeat("dev", "impl");
      const a = app();
      const refusal = async (hubSeat: unknown, session = "dev-impl@lab", to: Hono = a) => {
        const res = await post(to, "/api/network/bindings", { session, hubUrl: "https://hub.example/mcp", token: "tok-9", ...(hubSeat === undefined ? {} : { hubSeat }) });
        return { status: res.status, body: await res.json() as { error: string; message: string } };
      };
      const remedy = `a seat joins as its own name at this machine's id, ${HUB_SEAT}. Connect with --as ${HUB_SEAT}, the address the hub must have assigned it.`;
      const RULE = "A seat's name on a network is pod-seat@rig with exactly one dash: its pod and its member are each lowercase letters and digits only (a-z, 0-9), and its rig is letters, digits, dashes and underscores, at most 128 characters in all.";
      for (const [given, words] of [
        ["dev-impl@lab@host-5e6f7a8b", `'dev-impl@lab@host-5e6f7a8b' isn't this seat's address on the network: ${remedy}`],
        ["dev-other@lab@host-1a2b3c4d", `'dev-other@lab@host-1a2b3c4d' isn't this seat's address on the network: ${remedy}`],
        ["dev-impl@Lab@host-1a2b3c4d", `'dev-impl@Lab@host-1a2b3c4d' isn't this seat's address on the network: ${remedy}`],
        ["dev-impl@lab", `'dev-impl@lab' isn't this seat's address on the network: ${remedy}`],
        ["alex@team", `'alex@team' isn't this seat's address on the network: ${remedy}`],
        // Red before: "No address isn't this seat's address on the network: ...".
        [undefined, `No address was given. A seat joins as its own name at this machine's id, ${HUB_SEAT}: connect with --as ${HUB_SEAT}.`],
      ] as const) {
        expect(await refusal(given)).toEqual({ status: 400, body: { error: "address_not_this_seat", message: words } });
      }
      // A seat whose name breaks the network's rule has no address there to give. It has no binding, so the words say how to
      // connect the renamed seat. Red before: they told it to carry a binding with --binding.
      podSeat("dev", "research-helper");
      expect(await refusal("dev-research-helper@lab@host-1a2b3c4d", "dev-research-helper@lab")).toEqual({ status: 400, body: { error: "address_not_this_seat",
        message: `dev-research-helper@lab can't join the network: its member 'research-helper' has a dash. ${RULE} A rename of its member in its rig spec, then launching the rig again, makes a new seat to connect with rig network connect <new seat>.` } });
      // A daemon that hasn't resolved its own id, or whose id can't be a location, can't check it.
      expect((await refusal(HUB_SEAT, "dev-impl@lab", app(null, null))).body).toEqual({ error: "address_not_this_seat",
        message: "This daemon hasn't resolved its host id yet. Try again once it's fully up." });
      expect((await refusal("dev-impl@lab@Kernel", "dev-impl@lab", app(null, "Kernel"))).body).toMatchObject({ error: "address_not_this_seat",
        message: expect.stringContaining("This machine's id, 'Kernel', can't be its location on a network") });
      expect(store.list()).toHaveLength(0);
      expect(existsSync(join(home, "network-secrets"))).toBe(false);

      const bound = await post(a, "/api/network/bindings", { session: "dev-impl@lab", hubUrl: "https://hub.example/mcp", hubSeat: HUB_SEAT, token: "tok-9" });
      expect(bound.status).toBe(201);
      expect(await bound.json()).toMatchObject({ localSession: "dev-impl@lab", hubSeat: HUB_SEAT });
    });

    it("without a hub URL or token the connect goes through the account as the seat's own name: a participant name or an address given there is refused, and nothing is sent", async () => {
      podSeat("dev", "impl");
      const a = app();
      const words = "A seat connects through the account as its own name, so there's no participant name to give: run rig network connect <seat> without --as. Its address on the network is its name at this machine's id.";
      for (const body of [{ session: "dev-impl@lab", participantName: "alex" }, { session: "dev-impl@lab", hubSeat: HUB_SEAT }]) {
        const res = await post(a, "/api/network/bindings", body);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: "name_not_chosen", message: words });
      }
      // With neither, it's the account path: here, with no enrollment, that says how to enroll.
      const plain = await post(a, "/api/network/bindings", { session: "dev-impl@lab" });
      expect(plain.status).toBe(404);
      expect(await plain.json()).toMatchObject({ error: "not_enrolled" });
      expect(store.list()).toHaveLength(0);
    });

    it("lists a held binding with the network rule's words beside it, and disconnects a binding named by its seat's address", async () => {
      podSeat("dev", "impl");
      podSeat("dev", "researchhelper");
      const helper = podSeat("dev", "research-helper");
      const account = (session: string, hubSeat: string, connection: string) => store.create({ session, hubUrl: "https://hub.example/n/team/mcp",
        hubSeat, token: "tok-1", connection, network: "net7f3a9c", installation: { id: "neti-0123456789abcdef0123", name: session, account: "acct-1" } });
      // A held seat keeps the address it had before the switch: its binding is active, and Core says why it's held.
      const held = account("dev-research-helper@lab", `helper@acme@${SELF}`, "con_helper");
      // As the 0.8.0 row it came from left it: the old flat seat, which only the migration's data has.
      db.prepare("UPDATE network_bindings SET hub_seat = ? WHERE id = ?").run("helper@n-net7f3a9c", held.id);
      const fine = account("dev-researchhelper@lab", `dev-researchhelper@lab@${SELF}`, "con_fine");
      const direct = store.create({ session: "dev-impl@lab", hubUrl: "https://hub.example/mcp", hubSeat: HUB_SEAT, token: "tok-2" });
      const listed = await (await app().request("/api/network/bindings")).json() as { bindings: Array<{ id: string; nodeId: string; held: string | null }> };
      const heldOf = (id: string) => listed.bindings.find((b) => b.id === id)?.held;
      // Red before (08516bc75): these binds were refused there (a hub seat was member@rig); no binding carried `held`, so a
      // reader such as Studio saw an active binding with an old-shape address and nothing saying why.
      expect(heldOf(held.id)).toBe("dev-research-helper@lab can't join the network: its member 'research-helper' has a dash. A seat's name on a network is pod-seat@rig with exactly one dash: its pod and its member are each lowercase letters and digits only (a-z, 0-9), and its rig is letters, digits, dashes and underscores, at most 128 characters in all. A rename of its member in its rig spec makes a new seat; rig network connect <new seat> --binding <binding id> moves this binding and work there.");
      expect(listed.bindings.find((b) => b.id === held.id)?.nodeId).toBe(helper.id);
      expect(heldOf(fine.id)).toBeNull();
      expect(heldOf(direct.id)).toBeNull();
      // Red before (08516bc75): a seat's network address wasn't a binding reference.
      const res = await post(app(), `/api/network/bindings/${encodeURIComponent(HUB_SEAT)}/disconnect`, {});
      expect(res.status).toBe(200);
      expect(store.get(direct.id)?.state).toBe("disconnected");
    });

    it("a disconnect named by an address two active bindings share is refused in words, and neither ends", async () => {
      seat("a@lab"); seat("b@lab");
      const first = connect("a@lab", { connection: "con_alex", network: "net7f3a9c" });
      const second = connect("b@lab");
      const res = await post(app(), `/api/network/bindings/${encodeURIComponent(HUB_SEAT)}/disconnect`, {});
      // Red before: 200, and the older binding was ended.
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "binding_ambiguous", message: expect.stringContaining(`${HUB_SEAT} is the address of more than one active binding here`) });
      expect([store.get(first.id)?.state, store.get(second.id)?.state]).toEqual(["active", "active"]);
    });
  });

  // A hosted member: a roster member with no node and no terminal, such as an outside agent reaching the team over MCP. Its
  // binding's local end is its roster seat on this machine, stored as the key member:<seat>. The rosters here are real files
  // read by the queue's own roster reader, by seat and this machine's id.
  describe("a hosted member as a binding's local end", () => {
    const SELF = "host-1a2b3c4d";
    const MEMBER = "planner@my-rig";
    const ADDRESS = `${MEMBER}@${SELF}`;
    let rosters: string;
    let members: NetworkBindingStore;
    /** The roster file on this machine, listing these hosted members (seat and the machine each is on). */
    const roster = (listed: Array<{ seat: string; host?: string }>) => writeFileSync(join(rosters, "team.json"), JSON.stringify({
      version: 1, id: "my-rig", purpose: "Fixture team", curator: { seat: "lead@my-rig", host: SELF }, updated_at: "2026-12-01T00:00:00.000Z",
      members: listed.map(({ seat, host }) => ({ seat, host: host ?? SELF, capabilities: ["planning"], engagement: ["delegate"], use_when: "planning",
        why: "fixture", hosted: true })) }));
    const hosted = { isHostedMember: (seat: string) => isHostedMemberAt(seat, rosters, SELF) };
    beforeEach(() => {
      rosters = join(home, "rosters");
      mkdirSync(rosters);
      roster([{ seat: MEMBER }, { seat: "helper@my-rig", host: "host-5e6f7a8b" }]);
      members = new NetworkBindingStore(db, home, undefined, undefined, hosted);
    });
    const bindMember = (session = MEMBER, over: Record<string, unknown> = {}) =>
      members.create({ session, hubUrl: "https://hub.example/mcp", hubSeat: `${session}@${SELF}`, token: "tok-m", ...over });

    it("binds a member a roster here lists by its seat, and finds, lists and disconnects it the way a seat's is", () => {
      const binding = bindMember();
      // Red before: seat_not_found, since a member has no node or session.
      expect(binding).toMatchObject({ nodeId: memberKey(MEMBER), member: MEMBER, localSession: MEMBER, hubSeat: ADDRESS, state: "active" });
      expect(readNetworkCredential(home, binding.id)).toBe("tok-m");
      expect(members.ofSeat(MEMBER)?.id).toBe(binding.id);
      expect(members.find(MEMBER)?.id).toBe(binding.id);
      expect(members.find(ADDRESS)?.id).toBe(binding.id);
      // Where its work goes is its seat while a roster lists it; who the binding is for doesn't depend on the roster.
      expect(bindingAddress(db, binding, hosted)).toBe(MEMBER);
      expect(bindingSeat(db, binding.nodeId)).toBe(MEMBER);
      // One active binding per member, as per seat.
      expect(() => bindMember()).toThrow(expect.objectContaining({ code: "seat_already_connected", status: 409 }));
      // A store that can't tell who's a hosted member still finds the binding by its seat, so it can still be disconnected.
      expect(new NetworkBindingStore(db, home).ofSeat(MEMBER)?.id).toBe(binding.id);
      // The roster stops listing it: no new work goes to it, and it can still be disconnected by its seat.
      roster([]);
      expect(bindingAddress(db, binding, hosted)).toBeNull();
      expect(bindingSeat(db, binding.nodeId)).toBe(MEMBER);
      expect(members.disconnect(MEMBER)).toMatchObject({ id: binding.id, state: "disconnected" });
      expect(existsSync(networkCredentialFile(home, binding.id))).toBe(false);
      // Not listed any more, it can't be connected again.
      expect(() => bindMember()).toThrow(expect.objectContaining({ code: "seat_not_found" }));
    });

    it("refuses, in words and storing nothing, another machine's member, a seat no roster lists, an unreadable roster, and a member when the store can't tell", () => {
      const refusal = (seat: string) => `No local seat is named '${seat}', and the rosters on this machine don't list it as a hosted member here, or can't be read.`;
      for (const seat of ["helper@my-rig", "nobody@my-rig"]) {
        expect(() => bindMember(seat)).toThrow(expect.objectContaining({ code: "seat_not_found", status: 404, message: refusal(seat) }));
      }
      writeFileSync(join(rosters, "team.json"), "{not json");
      expect(() => bindMember()).toThrow(expect.objectContaining({ code: "seat_not_found", message: refusal(MEMBER) }));
      roster([{ seat: MEMBER }]);
      // Without the queue's check (a store made without it), only a node can be bound, as before, in the words before.
      expect(() => new NetworkBindingStore(db, home).create({ session: MEMBER, hubUrl: "https://hub.example/mcp", hubSeat: ADDRESS, token: "tok-m" }))
        .toThrow(expect.objectContaining({ code: "seat_not_found", message: `No local seat is named '${MEMBER}'.` }));
      expect(members.list()).toHaveLength(0);
      expect(existsSync(join(home, "network-secrets"))).toBe(false);
    });

    it("a seat with a node of the same name comes first, as the queue's own destination reading does", () => {
      const node = seat(MEMBER);
      expect(bindMember()).toMatchObject({ nodeId: node.id, member: null });
    });

    it("a member's binding isn't carried to another seat, and no binding is carried to a member: each is refused in words", () => {
      const mine = bindMember();
      podSeat("dev", "impl");
      expect(() => members.carry(mine.id, mine.nodeId, "dev-impl@lab")).toThrow(expect.objectContaining({ code: "member_not_carried", status: 409,
        message: `${mine.id} is the hosted member ${MEMBER}'s binding, and a hosted member's binding isn't carried to another seat: it stays with the seat its roster names. `
          + `To connect dev-impl@lab instead, run rig network disconnect ${mine.id}, then rig network connect dev-impl@lab. Its open network work stays with ${MEMBER} until it's handled.` }));
      expect(members.get(mine.id)).toMatchObject({ nodeId: memberKey(MEMBER), state: "active" });
      members.disconnect(mine.id);
      const theirs = members.create({ session: "dev-impl@lab", hubUrl: "https://hub.example/mcp", hubSeat: HUB_SEAT, token: "tok-s" });
      expect(() => members.carry(theirs.id, theirs.nodeId, MEMBER)).toThrow(expect.objectContaining({ code: "member_not_carried",
        message: `${MEMBER} is a hosted member, and a binding isn't carried to one: a hosted member connects as its roster seat with its own binding. Run rig network connect ${MEMBER} to connect it; ${theirs.id} stays where it is.` }));
      expect(members.get(theirs.id)).toMatchObject({ localSession: "dev-impl@lab", member: null });
    });

    // The --hub connect (D3) goes through the route as a seat's does: the address must be the member's seat at this machine's
    // id. A member has no pod, so its name needs no pod dash (D2); the rest of the rule still applies.
    it("connects through the route with --hub as its seat at this machine's id, with or without a dash; another address or a name the rule refuses stores nothing", async () => {
      const queueRepo = new QueueRepository(db, new EventBus(db), { validateRig: () => true, isHostedMember: (s) => hosted.isHostedMember(s) });
      const router = new Hono();
      router.use("*", async (c, next) => { c.set("rigRepo" as never, rigs as never); c.set("queueRepo" as never, queueRepo as never); await next(); });
      router.route("/api/network", networkRoutes({ home, selfHostId: () => SELF }));
      const connect = async (session: string, hubSeat: string) => {
        const res = await router.request("/api/network/bindings", { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ session, hubUrl: "https://hub.example/mcp", hubSeat, token: "tok-m" }) });
        return { status: res.status, body: await res.json() as Record<string, unknown> };
      };
      roster([{ seat: MEMBER }, { seat: "trip-planner@my-rig" }, { seat: "Planner@my-rig" }, { seat: "a-b-c@my-rig" }]);
      expect(await connect(MEMBER, `${MEMBER}@host-5e6f7a8b`)).toEqual({ status: 400, body: { error: "address_not_this_seat",
        message: `'${MEMBER}@host-5e6f7a8b' isn't this seat's address on the network: a seat joins as its own name at this machine's id, ${ADDRESS}. Connect with --as ${ADDRESS}, the address the hub must have assigned it.` } });
      const rule = "A hosted member's name on a network is its roster seat, name@rig: its name is lowercase letters and digits (a-z, 0-9) with at most one dash, and its rig is letters, digits, dashes and underscores, at most 128 characters in all.";
      for (const bad of ["Planner@my-rig", "a-b-c@my-rig"]) {
        expect(await connect(bad, `${bad}@${SELF}`)).toEqual({ status: 400, body: { error: "address_not_this_seat",
          message: `${bad} can't join the network: ${rule} Its seat is the one its roster names; a member under a seat that keeps the rule is connected with rig network connect <seat>.` } });
      }
      expect(members.list()).toHaveLength(0);
      for (const session of [MEMBER, "trip-planner@my-rig"]) {
        const made = await connect(session, `${session}@${SELF}`);
        expect(made).toMatchObject({ status: 201, body: { member: session, nodeId: memberKey(session), localSession: session, hubSeat: `${session}@${SELF}`, state: "active" } });
      }
      // Listed with nothing held, and disconnected by its seat.
      const listed = await (await router.request("/api/network/bindings")).json() as { bindings: Array<{ localSession: string; held: string | null }> };
      expect(listed.bindings.map((b) => [b.localSession, b.held]).sort()).toEqual([[MEMBER, null], ["trip-planner@my-rig", null]]);
      const ended = await router.request(`/api/network/bindings/${encodeURIComponent(MEMBER)}/disconnect`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      expect(ended.status).toBe(200);
      expect(await ended.json()).toMatchObject({ localSession: MEMBER, state: "disconnected" });
    });
  });
});
