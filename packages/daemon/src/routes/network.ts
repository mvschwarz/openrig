import { hostname as osHostname } from "node:os";
import { resolveQueueWriterIdentity } from "./queue-writer-runtime.js";
import { Hono, type Context } from "hono";
import type { RigRepository } from "../domain/rig-repository.js";
import { NetworkBindingError, NetworkBindingStore, seatGone, type NetworkBinding } from "../domain/network/network-bindings.js";
import { carryHeldBinding, networkClosedElsewhere, retiredSeatNote } from "../domain/network/network-connector.js";
import { directAddressProblem, goneSeatWords, networkLocalOf, NetworkInstallationStore, RenewedElsewhere, type AccountFetch } from "../domain/network/network-installations.js";
import { listNetworkPeers, listNetworkReports, noteEndedBindingRequests, originateNetworkRequest, answeredElsewhereNetworkRequest } from "../domain/network/network-requests.js";
import { closeEndedNetworkInstructions, networkInstructionsState } from "../domain/network/network-instructions.js";
import { connectMcpHub, hubFirstContact, type HubConnect } from "../domain/network/hub-client.js";
import type { AllowlistRoot } from "../domain/files/path-safety.js";
import type { QueueRepository } from "../domain/queue-repository.js";
import { getSelfHostId } from "../domain/hosts/fanout-contract.js";
import { authBearerTokenMiddleware } from "../middleware/auth-bearer-token.js";
import { conversationIssuedAddress, issuedReturnAddress, isConversationKeyTag } from "../domain/return-route.js";
import { evidenceRefRootsFrom, fromLocalClient, requireSenderIdentity } from "./require-sender-identity.js";
import { OPENRIG_HOME } from "../openrig-compat.js";
import { thisMachineDisplayName, thisMachineName } from "../domain/hosts/machine-name.js";
import type { SettingsStore } from "../domain/user-settings/settings-store.js";

/** A local seat's connections to a remote hub (`rig network`). Reads list every binding with its state and last contact,
 *  and the account enrollments; tokens and keys are accepted and never returned. Writes are gated like the hosts routes:
 *  enforced when an operator bearer is configured, passed through on a loopback or tailnet-trusted daemon. */
/** A binding's enrollment, with its network only when that network is the binding's own: an enrollment replaced onto another
 *  network still holds the old bindings, which keep naming their own network (by id) rather than the replacement's. */
function ownNetworkOf(enrolled: { networkOf(b: NetworkBinding): ReturnType<NetworkInstallationStore["networkOf"]> }, binding: NetworkBinding) {
  const of = enrolled.networkOf(binding);
  return of && of.network && binding.networkId && of.network.id !== binding.networkId ? { ...of, network: null } : of;
}

export function networkRoutes(opts?: { bearerToken?: string | null; home?: string; accountFetch?: AccountFetch; selfHostId?: () => string | null; accountTimeoutMs?: number;
  hubConnect?: HubConnect; hubProbeTimeoutMs?: number; hostname?: () => string; osDisplayName?: () => Promise<string | null> }): Hono {
  const router = new Hono();
  const requireAuth = authBearerTokenMiddleware({ expectedToken: opts?.bearerToken ?? null });
  router.use("/bindings", async (c, next) => (c.req.method === "GET" ? next() : requireAuth(c, next)));
  router.use("/bindings/:id/disconnect", requireAuth);
  router.use("/bindings/:id/requests", requireAuth);
  router.use("/bindings/:id/credential", requireAuth);
  router.use("/bindings/:id", async (c, next) => (c.req.method === "GET" ? next() : requireAuth(c, next)));
  router.use("/installations", requireAuth);
  router.use("/installations/:id/unenroll", requireAuth);
  router.use("/installations/:id/sharing", requireAuth);
  router.use("/invite", requireAuth);

  const home = opts?.home ?? OPENRIG_HOME;
  const db = (c: Context) => (c.get("rigRepo" as never) as RigRepository).db;
  const store = (c: Context) => new NetworkBindingStore(db(c), home);
  const installations = (c: Context) => new NetworkInstallationStore(db(c), home, { fetch: opts?.accountFetch, selfHostId: opts?.selfHostId ?? getSelfHostId, timeoutMs: opts?.accountTimeoutMs,
    onBindingEnded: (ended) => {
      const queueRepo = c.get("queueRepo" as never) as QueueRepository | undefined;
      if (queueRepo) noteEndedBindingRequests({ db: db(c), queueRepo }, ended, (line) => console.warn(`[network] ${line}`));
    },
    machineName: () => thisMachineName({
      setting: () => (c.get("settingsStore" as never) as SettingsStore | undefined)?.resolveOne("host.name"),
      rigNames: () => (c.get("rigRepo" as never) as RigRepository | undefined)?.listUnarchivedRigNames() ?? [],
      hostname: opts?.hostname,
    }),
    displayName: () => thisMachineDisplayName({
      setting: () => (c.get("settingsStore" as never) as SettingsStore | undefined)?.resolveOne("host.name"),
      osName: opts?.osDisplayName,
    }) });
  const refused = (c: Context, error: unknown) => {
    if (error instanceof NetworkBindingError) return c.json({ error: error.code, message: error.message }, error.status);
    throw error;
  };
  const json = async (c: Context): Promise<Record<string, unknown> | null> => {
    try { return await c.req.json(); } catch { return null; }
  };

  // The connector's own view (next pass, backoff, last pass) when it runs in this daemon; null otherwise. The same for
  // the fleet inventory export: what each enrolled account last answered, and when it's sent next.
  router.get("/bindings", (c) => {
    const connector = c.get("networkConnector" as never) as { snapshot(): unknown } | undefined;
    const inventory = c.get("fleetInventory" as never) as { status(): unknown } | undefined;
    // Hub items someone else closed before a binding's result reached them: a conflict the person sees.
    const enrolled = installations(c);
    // A seat on an account's network whose name breaks the network's rule is held there: its binding is
    // kept and active, and `held` says why in the rule's words, for any reader that shows the binding.
    const held = (b: { installationId: string | null; state: string; nodeId: string }): string | null => {
      if (!b.installationId || b.state !== "active") return null;
      const named = networkLocalOf(db(c), b.nodeId, true);
      return named.ok ? null : named.message;
    };
    // An active binding whose seat was removed or archived here (a rename's rig down and up): `retired` says what to do.
    // Where each binding's standing instructions stand (network-instructions.ts): given isn't read.
    const bindings = store(c).list().map((b) => ({ ...b, closedElsewhere: networkClosedElsewhere(db(c), b.id), accountRemoval: enrolled.removalOf(b),
      network: ownNetworkOf(enrolled, b), held: held(b), retired: retiredSeatNote(db(c), b), instructions: networkInstructionsState(db(c), b) }));
    return c.json({ bindings, installations: enrolled.list(), connector: connector?.snapshot() ?? null, inventory: inventory?.status() ?? null });
  });

  // With a hub URL and token, bind to that hub directly, as the address the hub assigned (`hubSeat`, three parts); with
  // neither, through an enrolled account, as the seat's own name (`network` names which enrollment when there are several).
  // With `binding`, carry that held binding, with its connection and open work, to the seat (carryHeldBinding).
  router.post("/bindings", async (c) => {
    const body = await json(c);
    if (!body) return c.json({ error: "invalid_body", message: "The body must be JSON." }, 400);
    try {
      if (body.binding !== undefined) {
        if (body.hubUrl !== undefined || body.token !== undefined || body.hubSeat !== undefined || body.network !== undefined) {
          throw new NetworkBindingError("invalid_carry", "A carried binding stays on its own network and connection: give the seat and the binding only.");
        }
        const queueRepo = c.get("queueRepo" as never) as QueueRepository | undefined;
        if (!queueRepo) throw new NetworkBindingError("queue_unavailable", "This daemon's queue isn't available, so the binding's work can't be moved with it.", 503);
        const enrolled = installations(c);
        const carried = await carryHeldBinding({ db: db(c), queueRepo, bindings: store(c), home, installations: enrolled }, { session: body.session, binding: body.binding });
        // Its next pass takes its work now, not at the next poll.
        (c.get("networkConnector" as never) as { resultReady?(ids: string[]): void } | undefined)?.resultReady?.([carried.binding.id]);
        const { binding, ...carry } = carried;
        return c.json({ ...binding, network: ownNetworkOf(enrolled, binding), carried: carry });
      }
      if (body.hubUrl === undefined && body.token === undefined) {
        // A seat joins an account's network as its own name, so there's no other name to give.
        if (body.participantName !== undefined || body.hubSeat !== undefined) {
          throw new NetworkBindingError("name_not_chosen", "A seat connects through the account as its own name, so there's no participant name to give: run rig network connect <seat> without --as. Its address on the network is its name at this machine's id.");
        }
        // With the enrollment it went through, as status shows it, so a choice made without a selector is visible.
        const enrolled = installations(c);
        const binding = await enrolled.connect(store(c), { session: body.session, network: body.network });
        return c.json({ ...binding, network: ownNetworkOf(enrolled, binding) }, 201);
      }
      // A seat confirmed removed or in an archived rig is refused as it is through the account; a stopped or unknown one connects.
      // Then the address the hub assigned is checked as the account's answer is: the seat's own name at this machine's id.
      const bindings = store(c);
      const seat = bindings.freeSeat(body.session);
      const gone = seatGone(db(c), seat.nodeId);
      if (gone) throw new NetworkBindingError("seat_not_current", goneSeatWords(seat.session, gone), 409);
      const problem = directAddressProblem(db(c), seat.nodeId, body.hubSeat, (opts?.selfHostId ?? getSelfHostId)());
      if (problem) throw new NetworkBindingError("address_not_this_seat", problem, 400);
      // The binding's own checks first (the URL's scheme and --allow-http among them), so a token is never sent where the
      // binding would refuse it. Then one first contact, and the binding is saved whatever it found: one answer doesn't prove a
      // real hub is the wrong endpoint. Anything but a hub's answer comes back as firstContact (what happened, in its own words),
      // so the person hears "saved", never "connected", with the problem.
      const checked = bindings.checkDirect({ session: body.session, hubUrl: body.hubUrl, hubSeat: body.hubSeat, token: body.token,
        allowHttp: body.allowHttp, provider: body.provider, removal: body.removal });
      const contact = await hubFirstContact(opts?.hubConnect ?? connectMcpHub, checked.hubUrl, checked.token, opts?.hubProbeTimeoutMs);
      // Removed or archived while the hub answered: refused the same way, so no binding is saved for a seat nobody serves. The
      // seat is resolved again as the create resolves it.
      const atCreate = bindings.freeSeat(body.session);
      const goneNow = seatGone(db(c), atCreate.nodeId);
      if (goneNow) throw new NetworkBindingError("seat_not_current", goneSeatWords(atCreate.session, goneNow), 409);
      const made = bindings.create({ session: body.session, hubUrl: body.hubUrl, hubSeat: body.hubSeat, token: body.token, allowHttp: body.allowHttp, provider: body.provider, removal: body.removal });
      return c.json({ ...made, ...(contact && contact.result !== "hub" ? { firstContact: { result: contact.result, why: contact.why } } : {}) }, 201);
    } catch (error) { return refused(c, error); }
  });

  router.post("/bindings/:id/credential", async (c) => {
    const body = await json(c);
    if (!body) return c.json({ error: "invalid_body", message: "The body must be JSON." }, 400);
    try { return c.json(store(c).rotateCredential(c.req.param("id"), { expectedRevision: body.expectedRevision, provider: body.provider, token: body.token, removal: body.removal })); }
    catch (error) { return refused(c, error); }
  });

  router.patch("/bindings/:id", async (c) => {
    const body = await json(c);
    if (!body) return c.json({ error: "invalid_body", message: "The body must be JSON." }, 400);
    try { return c.json(store(c).reportProviderRemoval(c.req.param("id"), { provider: body.provider, removalRevision: body.removalRevision, status: body.providerRemoval, reason: body.reason })); }
    catch (error) { return refused(c, error); }
  });

  router.post("/installations", async (c) => {
    const body = await json(c);
    if (!body) return c.json({ error: "invalid_body", message: "The body must be JSON." }, 400);
    try {
      const result = await installations(c).enroll(store(c), { code: body.code, site: body.site, allowHttp: body.allowHttp, replace: body.replace,
        shareInventory: body.shareInventory });
      // A new or replaced enrollment gets the fleet inventory soon, not at the next refresh.
      (c.get("fleetInventory" as never) as { kick(installation: string): void } | undefined)?.kick(result.id);
      return c.json(result, 201);
    } catch (error) {
      // A replace whose code renewed another enrollment kept that one's new key, so its export resumes with it.
      if (error instanceof RenewedElsewhere) (c.get("fleetInventory" as never) as { kick(installation: string): void } | undefined)?.kick(error.renewed);
      return refused(c, error);
    }
  });

  // The person's choice about sharing this machine's fleet inventory with one network: on, off, or auto (only on a network
  // they own). The export starts that enrollment over, so the choice reaches the account at once.
  router.post("/installations/:id/sharing", async (c) => {
    const body = await json(c);
    if (!body) return c.json({ error: "invalid_body", message: "The body must be JSON." }, 400);
    try {
      const result = installations(c).setInventorySharing(c.req.param("id"), body.sharing);
      (c.get("fleetInventory" as never) as { kick(installation: string, opts?: { fresh?: boolean }): void } | undefined)?.kick(result.id, { fresh: true });
      return c.json(result);
    } catch (error) { return refused(c, error); }
  });

  // An invitation to an enrollment's network for this computer's person (`rig network invite`): the link to give them, never mailed.
  // Body { network?, name, opId, agent? }; network names the enrollment as the others do, and may be left out with one enrollment.
  router.post("/invite", async (c) => {
    const body = await json(c);
    if (!body) return c.json({ error: "invalid_body", message: "The body must be JSON." }, 400);
    try { return c.json(await installations(c).invite(body.network, { name: body.name, opId: body.opId, agent: body.agent })); }
    catch (error) { return refused(c, error); }
  });

  // One enrollment ends: its bindings here first, then its installation at the account. The other enrollments are untouched.
  router.post("/installations/:id/unenroll", async (c) => {
    try { return c.json(await installations(c).unenroll(store(c), c.req.param("id"))); }
    catch (error) { return refused(c, error); }
  });

  // The binding ends here first, then a binding made through the account is dropped there, which revokes its name.
  router.post("/bindings/:id/disconnect", async (c) => {
    const body = (await json(c)) ?? {};
    const bindings = store(c);
    let target;
    try { target = bindings.find(c.req.param("id")); } catch (error) { return refused(c, error); }
    if (!target) return refused(c, new NetworkBindingError("binding_not_found", `No network binding or connected seat is named '${c.req.param("id")}'.`, 404));
    let cleanup: unknown = null;
    try { bindings.disconnect(target.id, typeof body.reason === "string" ? body.reason : undefined); } catch (error) { cleanup = error; }
    // The seat's open standing instructions were for this connection: they close with it. One that can't is said on the binding,
    // or in the log when even that write fails; either way the account removal below still runs.
    const queueRepo = c.get("queueRepo" as never) as QueueRepository | undefined;
    const left = bindings.get(target.id);
    const unclosed = queueRepo && left ? closeEndedNetworkInstructions({ db: db(c), queueRepo }, left) : null;
    if (unclosed) {
      try { bindings.recordError(target.id, unclosed); } catch (error) {
        console.warn(`[network] ${target.id}: ${unclosed} It couldn't be recorded on the binding: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    try {
      const enrolled = installations(c);
      const ended = await enrolled.removeAtAccount(bindings, bindings.get(target.id)!);
      // Its network as status and connect name it, so the CLI's first line reads the network's name, never its raw id.
      return cleanup ? refused(c, cleanup) : c.json({ ...ended, network: ownNetworkOf(enrolled, ended), accountRemoval: enrolled.removalOf(ended) });
    } catch (error) { return refused(c, cleanup ?? error); }
  });

  // A connected seat's peers, and a request to one: the daemon reaches the hub as the seat's participant, so the agent
  // never holds the participant's token. A request's answer comes back to its local item (network-requests.ts).
  const bound = (c: Context) => {
    const target = store(c).find(c.req.param("id")!);
    if (!target) throw new NetworkBindingError("binding_not_found", `No network binding or connected seat is named '${c.req.param("id")}'.`, 404);
    return target;
  };
  const requestDeps = (c: Context) => {
    const queueRepo = c.get("queueRepo" as never) as QueueRepository | undefined;
    if (!queueRepo) throw new NetworkBindingError("queue_unavailable", "This daemon's queue isn't available, so no request can be recorded.", 503);
    return { db: db(c), queueRepo, bindings: store(c), home, connect: opts?.hubConnect, installations: installations(c),
      // A request's file is read only inside the daemon's shared roots (files.allowlist), as an answer's is.
      filesAllowlist: () => (c.get("filesAllowlist" as never) as AllowlistRoot[] | undefined) ?? [] };
  };
  // A read's answers can carry direct messages the hub then counts as shown: with the queue at hand they're delivered at once.
  const carriedDeps = (c: Context) => {
    const queueRepo = c.get("queueRepo" as never) as QueueRepository | undefined;
    return queueRepo ? { db: db(c), queueRepo } : {};
  };
  router.get("/bindings/:id/peers", async (c) => {
    try {
      const target = bound(c);
      return c.json(await listNetworkPeers({ home, connect: opts?.hubConnect, ...carriedDeps(c) }, target));
    } catch (error) { return refused(c, error); }
  });
  // Who has filed a report on the network, in one hub read (Studio's first-pass line pairs it with its own roster's chats). Read-only.
  router.get("/bindings/:id/reports", async (c) => {
    try {
      const target = bound(c);
      return c.json(await listNetworkReports({ home, connect: opts?.hubConnect, ...carriedDeps(c) }, target));
    } catch (error) { return refused(c, error); }
  });
  router.post("/bindings/:id/requests", async (c) => {
    const body = await json(c);
    if (!body) return c.json({ error: "invalid_body", message: "The body must be JSON." }, 400);
    try {
      const target = bound(c);
      const deps = requestDeps(c);
      // The same issued-address and attribution rules as queue create. Nothing changes the request's owner:
      // OpenRig keeps it until the hub answers; the caller reads that same id, not a second answer item.
      const tags = fromLocalClient(c) && Array.isArray(body.tags) ? body.tags.filter(isConversationKeyTag) : [];
      const issued = body.returnRoute === "auto" && typeof body.requestId === "string"
        ? conversationIssuedAddress(deps.db, tags) ?? issuedReturnAddress(body.requestId.trim()) : null;
      const derived = requireSenderIdentity(c, { verb: "network request" });
      const identity = derived.ok ? derived : { ok: true as const, session: issued ?? target.localSession, provenance: "claimed:v1" as const };
      const result = await originateNetworkRequest(deps, target, {
        peer: body.peer, peerConnection: body.peerConnection, requesterOf: body.requesterOf, requestId: body.requestId, body: body.body, summary: body.summary,
        // A request to this seat's own person, with its questions and the tags it carries to the hub (a Studio's Approve).
        // askPerson and questions always reach the request, so a bad value or questions without askPerson are refused there, never
        // dropped. Tags go to the hub only with askPerson: on any other request, body.tags are the caller's conversation tags (above).
        // mirrorOf: a local card copied to the network (network-mirror.ts); its words come from the card, and its answer is recorded there.
        ...(body.askPerson !== undefined ? { askPerson: body.askPerson } : {}),
        ...(body.mirrorOf !== undefined ? { mirrorOf: body.mirrorOf } : {}),
        ...(body.humanQuestions !== undefined ? { humanQuestions: body.humanQuestions } : {}),
        ...(body.askPerson === true ? { tags: body.tags } : {}),
        // A scoped caller's file comes only from the roots its grant names, as its close's evidence does.
        file: body.file, attachments: body.attachments, fileRoots: evidenceRefRootsFrom(c),
        continuation: body.continuation,
        caller: { sourceSession: identity.session, ...resolveQueueWriterIdentity(c, identity), tags,
          ...(issued ? { returnRoute: issued, returnRouteBasis: derived.ok ? "issued" : "issued-actor" } : {}) },
      });
      // Read the stored attribution on retries too: a retry never replaces the first caller or its route.
      const local = deps.queueRepo.getById(result.localQitemId);
      return c.json({ ...result, sourceSession: local?.sourceSession ?? null,
        returnRoute: local?.returnRoute ?? null, returnRouteBasis: local?.returnRouteBasis ?? null }, 201);
    } catch (error) { return refused(c, error); }
  });

  // A mirrored card answered or withdrawn here: its network copy closes from the card's own record. The body is empty; nothing
  // the caller sends is read (no words or answerer from outside the card).
  // The operator's bearer on the route itself: router.use("/bindings/:id/requests") matches only that path, never this one under it
  // (CodeRabbit on #5601: a caller without Authorization reached it and could close a mirrored card's network copy).
  router.post("/bindings/:id/requests/:requestId/answered-elsewhere", requireAuth, async (c) => {
    try {
      const target = bound(c);
      const machineName = (() => { try { return opts?.hostname?.() ?? osHostname(); } catch { return ""; } })();
      return c.json(await answeredElsewhereNetworkRequest(requestDeps(c), target, c.req.param("requestId"), { machineName }));
    } catch (error) { return refused(c, error); }
  });

  return router;
}
