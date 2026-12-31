/**
 * Urgent text route beside a person's unchanged primary channel: whole-capability tests through a real daemon.
 *
 * Checked against the urgent text route design (sections 1, 3, 4, 6, 7 and its proof contract, section 8) and the
 * choices selected for it: alongside only, text-provenance words on a permission ask always go to
 * an agent, an uncorrelated text with exactly one open candidate goes to that ask's asker (else the route's reader),
 * summary plus code by default. Each case says in a comment what failure would look like.
 *
 * Shape: one person, `pat`, with a PRIMARY relay binding (`main-relay`, its own recording bridge) and a SECONDARY relay
 * binding (`phone-text`, handle `pat-phone`, its own recording bridge) carrying the text route. Slack isn't needed:
 * the primary relay stands in for the person's primary channel, and the text route's rules are the same whichever
 * transport is primary (one loudness decision, then a separate delivery for the route). The recording bridge is the
 * test fixture in ./fixtures/recording-relay.ts; replies from the phone are posted here directly, without a replyRef,
 * as a text bridge would.
 *
 * Proof contract coverage in this file (the unit file text-route.test.ts covers the route file, codes and correlation):
 *   P1  partial: a person with no text route gets today's single primary post and the text bridge is never called, and
 *       the primary post's content is unchanged by a text route. NOT run here: the Slack byte-identical diff against a
 *       pinned run, which needs Slack. The fragment keeping its closed key set is in the unit file.
 *   P2, P3, P5 (off only), P6, P7, P8, P9, P10, P11, P12, P13, P14, P16, P17, P20 (stale content), P22, P25, P26, P30,
 *   P32: one or more cases each, named in the test titles.
 *   P21 at the write-contract level, in its own describe at the end (why is said there).
 *   P27 (if-slack-fails): NOT APPLICABLE. Alongside only was selected.
 *   P29 (rollback to an older released daemon on a copy of the home): can't run here; it needs a published older
 *       daemon. Its precondition (no new key in any person fragment; the route lives in a side file) is in the unit file.
 *   P31 (iMessage inline reply): follow-on. The `inReplyTo` correlation it relies on is covered in the unit file.
 *   Not written here (not in this brief): P4 quiet hours, P5 focus and away, P15 reordering by sentAt, P18/P19 with a
 *   real Slack, P23 indeterminate send (bridge-side), and the native cases P24 and P28.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { serve, type ServerType } from "@hono/node-server";
import { Hono } from "hono";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createRequire } from "node:module";
import { humanAnswerText } from "@openrig/work-rules/human-questions";
import { OPENRIG_HOME } from "../src/openrig-compat.js";
import { createDaemon } from "../src/startup.js";
import {
  addHumanFragment,
  HUMAN_ALERT_TAG,
  loadHumanRegistry,
  parseBindingSpec,
  setHumanField,
} from "../src/domain/gateway/human-registry.js";
import { DELIVERY_TERMINATION_PREFIX, isEscalationClass } from "../src/domain/gateway/delivery-rules-engine.js";
import { setTextRoute, textRoutesPath } from "../src/domain/gateway/text-routes.js";
import { TEXT_PROVENANCE, TextRouteStore } from "../src/domain/gateway/text-route-store.js";
import { SlackOutboundDriver, OUTBOUND_OP } from "../src/domain/gateway/slack/outbound-driver.js";
import { buildDeferralFirePayload } from "../src/domain/gateway/operator-delivery-engine.js";
import { fireDeliveryDeferralIfDue } from "../src/domain/policies/delivery-deferral.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { makeQueuePorts } from "../src/domain/gateway/slack/queue-access.js";
import { configPathFor, DEFAULT_CONFIG, loadConfig, saveConfig } from "../src/domain/gateway/slack/config.js";
import { SeenStore } from "../src/domain/gateway/slack/state-store.js";
import { DispatchBuffer } from "../src/domain/gateway/dispatch-buffer.js";
import { HumanQuietStore } from "../src/domain/gateway/human-quiet-windows.js";
import { relayStatePaths } from "../src/domain/gateway/relay-outbound.js";

import { parseRelayOwnerNotificationTransportFailed } from "../src/domain/queue-transition-log.js";
import { QueueRepository, type QueueItem } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { MissionControlWriteContract } from "../src/domain/mission-control/mission-control-write-contract.js";
import { MissionControlActionLog } from "../src/domain/mission-control/mission-control-action-log.js";
import { missionControlRoutes } from "../src/routes/mission-control.js";
import { activityRoutes } from "../src/routes/activity.js";
import { StreamStore } from "../src/domain/stream-store.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import {
  startRecordingRelay,
  type BridgeCustodyRecord,
  type RecordingRelayHandle,
} from "./fixtures/recording-relay.js";

// ── The daemon and bridge harness (copied from gateway-relay-integration.test.ts, whose helpers are file-local) ──

type DaemonInstance = Awaited<ReturnType<typeof createDaemon>>;

interface RunningDaemon {
  daemon: DaemonInstance;
  server: ServerType;
  baseUrl: string;
  dbPath: string;
  stop: () => Promise<void>;
}

const activeDaemons: RunningDaemon[] = [];
const activeBridges: RecordingRelayHandle[] = [];
let testScratchDir = "";
let wroteSlackConfig = false;

function cleanFixtureGatewayState(): void {
  // Preserve `.openrig-fixture` and runtime stubs established by `test/hermetic-env.setup.ts`
  for (const sub of ["gateway", "state"]) {
    rmSync(join(OPENRIG_HOME, sub), { recursive: true, force: true });
  }
}

async function waitForCondition(predicate: () => boolean | Promise<boolean>, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

function writeRelaySecretsFile(filePath: string, vars: { url: string; outboundToken: string; inboundToken: string }): string {
  const body = [
    `OPENRIG_RELAY_URL=${vars.url}`,
    `OPENRIG_RELAY_OUTBOUND_TOKEN=${vars.outboundToken}`,
    `OPENRIG_RELAY_INBOUND_TOKEN=${vars.inboundToken}`,
    "",
  ].join("\n");
  writeFileSync(filePath, body, { encoding: "utf8", mode: 0o600 });
  chmodSync(filePath, 0o600);
  return filePath;
}

async function bootProductionDaemon(opts: { dbPath: string }): Promise<RunningDaemon> {
  const daemon = await createDaemon({
    dbPath: opts.dbPath,
    // Labeled fake terminal adapters: no live tmux/cmux server or native provider is touched.
    tmuxExec: async () => "",
    cmuxFactory: async () => {
      throw Object.assign(new Error("fake-cmux-adapter: no live terminal socket in text route integration test"), { code: "ENOENT" });
    },
  });
  if (daemon.deps.sessionTransport) {
    daemon.deps.sessionTransport.send = async (sessionName: string) => ({ ok: true, sessionName, sent: true, verified: true });
  }
  let server!: ServerType;
  const port = await new Promise<number>((resolve) => {
    server = serve({ fetch: daemon.app.fetch, hostname: "127.0.0.1", port: 0 }, (info: AddressInfo) => resolve(info.port));
  });
  daemon.deps.gatewaySubsystem?.startServices();
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    try { daemon.contextMonitor.stop(); } catch {}
    try { daemon.eventLoopMonitor.stop(); } catch {}
    try { daemon.deps.watchdogScheduler?.stop(); } catch {}
    try { daemon.deps.modelDivergenceMonitor?.stopPolling(); } catch {}
    try { daemon.deps.gatewaySubsystem?.stop(); } catch {}
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try { daemon.db.close(); } catch {}
  };
  const handle: RunningDaemon = { daemon, server, baseUrl: `http://127.0.0.1:${port}`, dbPath: opts.dbPath, stop };
  activeDaemons.push(handle);
  return handle;
}

async function sweepOutboundOnce(daemon: DaemonInstance): Promise<void> {
  const queueRepo = daemon.deps.queueRepo!;
  const subsystem = daemon.deps.gatewaySubsystem!;
  const cfg = loadConfig(OPENRIG_HOME);
  const driver = new SlackOutboundDriver({
    home: OPENRIG_HOME,
    queue: makeQueuePorts(queueRepo, { loadHumanRegistry: () => loadHumanRegistry(OPENRIG_HOME) }),
    seen: new SeenStore(join(OPENRIG_HOME, "state", "slack-outbound-seen.jsonl")),
    filter: { minimumLevel: cfg.minimumLevelThatPosts },
    dispatch: (op, ref, payload) => subsystem.dispatch(op, ref, payload),
  });
  await driver.sweepOnce();
}

async function postJson(url: string, token: string | null, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { parsed = { rawText: text }; }
  return { status: res.status, body: parsed };
}

// ── The text route fixture ──

const RIG = "test-rig";
const ASKER = `asker@${RIG}`;
const READER = `reader@${RIG}`;
const PAT = "pat";
const PAT_ADDRESS = "pat@external";
/** Pat's primary channel. A relay here, standing in for Slack. */
const MAIN = "main-relay";
const PAT_MAIN_HANDLE = "pat";
/** Pat's text route: a relay binding with role secondary and the alias the text bridge maps the phone to. */
const PHONE = "phone-text";
const PAT_PHONE_HANDLE = "pat-phone";
const TOKENS = {
  mainOut: "test-main-relay-outbound-token",
  mainIn: "test-main-relay-inbound-token",
  phoneOut: "test-phone-text-outbound-token",
  phoneIn: "test-phone-text-inbound-token",
};
const CODE_AT_FRONT = /^\[([A-HJKMNP-Z]+[2-9])\] /;
const CODE_SHAPE = /^[A-HJKMNP-Z]+[2-9]$/;
/** What the relay appends to words whose ordering it couldn't verify (relay-inbound.ts formatDecisionText). */
const UNCERTAIN_SUFFIX = " [relay ordering=uncertain: timing relative to question was not verified by relay]";

interface TextFixture {
  running: RunningDaemon;
  daemon: DaemonInstance;
  queueRepo: QueueRepository;
  store: TextRouteStore;
  main: RecordingRelayHandle;
  phone: RecordingRelayHandle;
  dbPath: string;
}

function relayBinding(spec: string) {
  const parsed = parseBindingSpec(spec);
  if (!parsed.ok) throw new Error(parsed.error);
  return parsed.binding;
}

function addPerson(entityId: string, connectorBindings: unknown[]): void {
  const added = addHumanFragment({
    entityId, class: "human", displayName: entityId === PAT ? "Pat" : entityId, address: `${entityId}@external`,
    connectorBindings, prefs: { deliveryClass: "A" },
  }, OPENRIG_HOME);
  expect(added.ok, added.ok ? "" : added.error).toBe(true);
}

/** Pat (and any `others`, primary on main-relay only, with no text route), a booted daemon, and by default a text
 *  route that has been joined and verified through the daemon's own endpoints. */
async function setupPat(opts: { verified?: boolean; others?: Array<{ entityId: string; handle: string }>; beforeBoot?: () => void } = {}): Promise<TextFixture> {
  const main = await startRecordingRelay({ custodyFilePath: join(testScratchDir, "main-custody.jsonl"), outboundToken: TOKENS.mainOut, inboundToken: TOKENS.mainIn });
  activeBridges.push(main);
  const phone = await startRecordingRelay({ custodyFilePath: join(testScratchDir, "phone-custody.jsonl"), outboundToken: TOKENS.phoneOut, inboundToken: TOKENS.phoneIn });
  activeBridges.push(phone);
  const mainEnv = writeRelaySecretsFile(join(testScratchDir, "main-relay.env"), { url: main.outboundUrl, outboundToken: TOKENS.mainOut, inboundToken: TOKENS.mainIn });
  const phoneEnv = writeRelaySecretsFile(join(testScratchDir, "phone-text.env"), { url: phone.outboundUrl, outboundToken: TOKENS.phoneOut, inboundToken: TOKENS.phoneIn });
  addPerson(PAT, [
    relayBinding(`relay:${MAIN}:file:${mainEnv}:primary:handle=${PAT_MAIN_HANDLE}`),
    relayBinding(`relay:${PHONE}:file:${phoneEnv}:secondary:handle=${PAT_PHONE_HANDLE}`),
  ]);
  for (const other of opts.others ?? []) addPerson(other.entityId, [relayBinding(`relay:${MAIN}:file:${mainEnv}:primary:handle=${other.handle}`)]);
  const set = setTextRoute(PAT, "text-route", PHONE, OPENRIG_HOME);
  expect(set.ok, set.ok ? "" : set.error).toBe(true);
  opts.beforeBoot?.();
  const dbPath = join(testScratchDir, "daemon.sqlite");
  const running = await bootProductionDaemon({ dbPath });
  running.daemon.deps.rigRepo.createRig(RIG);
  const queueRepo = running.daemon.deps.queueRepo!;
  const f: TextFixture = { running, daemon: running.daemon, queueRepo, store: new TextRouteStore(queueRepo.db), main, phone, dbPath };
  if (opts.verified !== false) {
    const joined = await joinRoute(f);
    expect(joined.status).toBe(200);
    const verified = await sendText(f, { eventId: "evt-setup-verify", text: `${String(joined.body.replyCode)} OK` });
    expect(verified).toMatchObject({ status: 200, body: { ok: true, verified: true } });
  }
  return f;
}

/** The text bridge reports that the person's join phrase came from the phone it maps to `handle`. */
const joinRoute = (f: TextFixture, handle = PAT_PHONE_HANDLE, token = TOKENS.phoneIn) =>
  postJson(`${f.running.baseUrl}/api/gateway/relay/text-route/joined`, token, { handle });

/** The text bridge posts a reply from the phone: no replyRef (a phone conversation has none), no ordering. */
const sendText = (f: TextFixture, input: { eventId: string; text: string; handle?: string; sentAt?: string }, token = TOKENS.phoneIn) =>
  postJson(`${f.running.baseUrl}/api/gateway/relay/inbound`, token, {
    eventId: input.eventId, sender: { handle: input.handle ?? PAT_PHONE_HANDLE }, text: input.text, ...(input.sentAt ? { sentAt: input.sentAt } : {}),
  });

/** A sender_not_bound refusal on the text route names the route's own command: a secondary relay binding with the
 *  phone's alias, set on the person, never `rig gateway human add` with a primary binding. */
function expectTextRouteBindingFix(message: string, alias: string): void {
  expect(message).toContain(`rig gateway human set <entityId> binding.<n> "relay:${PHONE}:file:<abs>/relay.env:secondary:handle=${alias}"`);
  expect(message).toContain(`rig gateway human set <entityId> text-route ${PHONE}`);
  expect(message).not.toContain("human add");
  expect(message).not.toContain(":primary:");
}

const readiness = async (f: TextFixture) => {
  const res = await fetch(`${f.running.baseUrl}/api/gateway/human/${PAT}/readiness`);
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
};

function askPat(f: TextFixture, input: { summary: string; alert?: boolean; tags?: string[]; source?: string; to?: string; intent?: "decision" | "update"; body?: string }): Promise<QueueItem> {
  return f.queueRepo.create({
    sourceSession: input.source ?? ASKER,
    destinationSession: input.to ?? PAT_ADDRESS,
    summary: input.summary,
    body: input.body ?? `${input.summary} (the full ask, as the primary channel shows it)`,
    humanIntent: input.intent ?? "decision",
    ...(input.alert ? { humanAlert: true } : {}),
    ...(input.tags ? { tags: input.tags } : {}),
    nudge: false,
  });
}

const pendingDecisions = () => new DispatchBuffer(OPENRIG_HOME).pending();

/** One outbound sweep, then wait until the primary bridge holds `mainCount` posts and the dispatch buffer is empty.
 *  A text decision is buffered before its primary post is sent, and the primary decision leaves the buffer only after
 *  that post, so an empty buffer here means every text this sweep decided on has been sent too: the phone bridge's
 *  count is final when this returns, not racing. */
async function deliver(f: TextFixture, mainCount: number): Promise<void> {
  await sweepOutboundOnce(f.daemon);
  await waitForCondition(() => f.main.getCustodyRecords().length === mainCount && pendingDecisions().length === 0);
}

const textsFor = (f: TextFixture, qitemId: string) => f.phone.getCustodyRecords().filter((r) => r.envelope.qitemId === qitemId);
const mainPostFor = (f: TextFixture, qitemId: string) => f.main.getCustodyRecords().find((r) => r.envelope.qitemId === qitemId)!;

/** The one text a qitem got, and the reply code it leads with. */
function textOf(f: TextFixture, qitemId: string): { record: BridgeCustodyRecord; code: string } {
  const records = textsFor(f, qitemId);
  expect(records, `exactly one text for ${qitemId}`).toHaveLength(1);
  const code = CODE_AT_FRONT.exec(records[0]!.envelope.summary)?.[1] ?? "";
  expect(code, "the text's summary leads with its reply code in brackets").toMatch(CODE_SHAPE);
  return { record: records[0]!, code };
}

const baseKeyOf = (f: TextFixture, qitemId: string) => f.queueRepo.currentHumanRequiredEpisode(qitemId)!.key;
const revisionOf = (f: TextFixture, qitemId: string) => f.queueRepo.decisionRevision(f.queueRepo.getById(qitemId)!);
/** The person's recorded words on an ask: their answer row's text without its footer. */
const answerWords = (f: TextFixture, qitemId: string) => {
  const row = f.queueRepo.getHumanAnswer(qitemId, PAT_ADDRESS);
  return row ? humanAnswerText(row.body ?? "") : null;
};
/** Rows the person's texts landed as (words that answered nothing). */
const landedRows = (f: TextFixture) =>
  (f.queueRepo.db.prepare("SELECT qitem_id FROM queue_items WHERE source_session = ?").all(PAT_ADDRESS) as Array<{ qitem_id: string }>)
    .map((r) => f.queueRepo.getById(r.qitem_id)!)
    .filter((row) => row.tags?.includes("text-reply"));
const rowCount = (f: TextFixture) => (f.queueRepo.db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;

/** The route's reader: the configured inbound seat, the one a person's top-level Slack message goes to. */
function configureInboundSeat(seat: string): void {
  saveConfig({ ...DEFAULT_CONFIG, inboundDestination: seat }, OPENRIG_HOME);
  wroteSlackConfig = true;
}

describe("urgent text route beside the primary channel: whole capability through a real daemon", () => {
  beforeAll(() => { process.env.OPENRIG_NO_KERNEL = "1"; });
  afterAll(() => {
    delete process.env.OPENRIG_NO_KERNEL;
    cleanFixtureGatewayState();
  });
  beforeEach(() => {
    cleanFixtureGatewayState();
    const userHome = process.env.HOME ?? OPENRIG_HOME;
    mkdirSync(userHome, { recursive: true });
    testScratchDir = mkdtempSync(join(userHome, "text-route-int-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    while (activeDaemons.length > 0) await activeDaemons.pop()!.stop();
    while (activeBridges.length > 0) await activeBridges.pop()!.stop();
    if (testScratchDir) {
      rmSync(testScratchDir, { recursive: true, force: true });
      testScratchDir = "";
    }
    if (wroteSlackConfig) {
      rmSync(configPathFor(OPENRIG_HOME), { force: true });
      wroteSlackConfig = false;
    }
    cleanFixtureGatewayState();
  });

  describe("setup and verification", () => {
    it.each([null, "", "join/invalid", "x".repeat(257)])("refuses an invalid join event identity without recording an enrollment (%j)", async (eventId) => {
      const f = await setupPat({ verified: false });
      expect(await postJson(`${f.running.baseUrl}/api/gateway/relay/text-route/joined`, TOKENS.phoneIn,
        { handle: PAT_PHONE_HANDLE, eventId })).toMatchObject({ status: 400, body: { error: "invalid_envelope" } });
      expect(f.store.verification(PAT, PHONE)).toEqual({ joinedAt: null, testDeliveryId: null, verifiedAt: null });
    }, 30_000);

    it("a new consumed join event gets a fresh test and code, while each event's retries survive a daemon restart", async () => {
      const f = await setupPat({ verified: false });
      const joined = (eventId: string) => postJson(`${f.running.baseUrl}/api/gateway/relay/text-route/joined`, TOKENS.phoneIn,
        { handle: PAT_PHONE_HANDLE, eventId });
      const first = await joined("glinet:101");
      expect(first).toMatchObject({ status: 200, body: { joined: true, deliveryId: expect.any(String), replyCode: expect.stringMatching(CODE_SHAPE) } });
      const firstJoinedAt = f.store.verification(PAT, PHONE).joinedAt;
      // The bridge accepted this test, but the person didn't receive it or reply. A fresh phrase is a fresh event.
      const second = await joined("glinet:102");
      expect(second.status).toBe(200);
      expect(second.body.deliveryId).not.toBe(first.body.deliveryId);
      expect(second.body.replyCode).not.toBe(first.body.replyCode);
      expect(String(second.body.text)).toContain(String(second.body.replyCode));
      expect(f.store.verification(PAT, PHONE)).toMatchObject({ joinedAt: firstJoinedAt, testDeliveryId: second.body.deliveryId, verifiedAt: null });

      await f.running.stop();
      const rebooted = await bootProductionDaemon({ dbPath: f.dbPath });
      f.running = rebooted; f.daemon = rebooted.daemon;
      f.queueRepo = rebooted.daemon.deps.queueRepo!; f.store = new TextRouteStore(f.queueRepo.db);
      expect(await joined("glinet:102")).toMatchObject({ status: 200, body: second.body });
      expect(await joined("glinet:101")).toMatchObject({ status: 200, body: first.body });
      expect(await joined("glinet:102")).toMatchObject({ status: 200, body: second.body });
      expect(f.store.findByCode(PAT, String(second.body.replyCode))).toMatchObject({ deliveryId: second.body.deliveryId, purpose: "verify" });

      // Enrollment still gates only texts: the existing main channel works until the new test's actual code returns.
      const alert = await askPat(f, { summary: "Ship while texts are unverified?", alert: true });
      await deliver(f, 1);
      expect(mainPostFor(f, alert.qitemId).envelope.recipient.handle).toBe(PAT_MAIN_HANDLE);
      expect(f.phone.getSanitizedStats().relayPostCount).toBe(0);
      expect(await sendText(f, { eventId: "evt-new-join-verified", text: `${String(second.body.replyCode)} OK` }))
        .toMatchObject({ status: 200, body: { ok: true, verified: true } });
      expect(await joined("glinet:103")).toMatchObject({ status: 200, body: { alreadyVerified: true } });
    }, 30_000);

    it("P26/P32: an unverified route texts nothing; the join returns one test text with its code, a repeat join the same one, and the reply verifies the route", async () => {
      const f = await setupPat({ verified: false });
      // Failure: no textRoute on the readiness report, or a route reading as verified before anyone joined.
      expect(await readiness(f)).toMatchObject({ status: 200, body: { ok: true, textRoute: { configured: true, state: "awaiting-join", verifiedAt: null } } });

      const ask = await askPat(f, { summary: "Ship the hotfix now?", alert: true });
      await deliver(f, 1);
      // Failure: any text to the phone, or a reply code allocated, while the route isn't verified (design 6, req. 16).
      expect(mainPostFor(f, ask.qitemId).envelope.recipient.handle).toBe(PAT_MAIN_HANDLE);
      expect(f.phone.getSanitizedStats().relayPostCount).toBe(0);
      expect(f.store.askCodes(PAT, PHONE)).toEqual([]);

      const first = await joinRoute(f);
      expect(first).toMatchObject({ status: 200, body: { ok: true, joined: true, deliveryId: expect.any(String), replyCode: expect.stringMatching(CODE_SHAPE) } });
      const code = String(first.body.replyCode);
      // The test text names the code to reply with. Failure: a text without it, which the person couldn't answer.
      expect(String(first.body.text)).toContain(code);
      // P32: the phrase sent again before the reply gets the same test text and code, not a second one.
      expect(await joinRoute(f)).toMatchObject({ status: 200, body: { deliveryId: first.body.deliveryId, replyCode: code } });
      expect(await readiness(f)).toMatchObject({ body: { textRoute: { state: "awaiting-reply", joinedAt: expect.any(String), verifiedAt: null } } });

      // A phone the bridge maps to no registered alias is nobody; a join through a connector that isn't pat's text route
      // is refused. Failure: either one joining (or verifying) pat's route.
      const unbound = await joinRoute(f, "unknown-phone");
      expect(unbound).toMatchObject({ status: 403, body: { error: "sender_not_bound" } });
      // Failure: the fix pointing at `human add … :primary:`, which would rewrite the person and make the bridge primary.
      expectTextRouteBindingFix(String(unbound.body.message), "unknown-phone");
      expect(await joinRoute(f, PAT_MAIN_HANDLE, TOKENS.mainIn)).toMatchObject({ status: 409, body: { error: "text_route_not_configured" } });

      // The reply to the test text proves the round trip. Failure: anything but verified, or a row created for it.
      const rowsBefore = rowCount(f);
      expect(await sendText(f, { eventId: "evt-verify-1", text: `${code.toLowerCase()} ok` })).toMatchObject({ status: 200, body: { ok: true, verified: true } });
      expect(rowCount(f)).toBe(rowsBefore);
      const verified = (await readiness(f)).body.textRoute as Record<string, unknown>;
      expect(verified).toMatchObject({ configured: true, state: "verified", joinedAt: expect.any(String), verifiedAt: expect.any(String) });
      // Verifying doesn't text the alert that went out before it.
      expect(f.phone.getSanitizedStats().relayPostCount).toBe(0);

      // P32: a join after verification does nothing; the route stays as first verified.
      expect(await joinRoute(f)).toMatchObject({ status: 200, body: { ok: true, joined: false, alreadyVerified: true, verifiedAt: verified.verifiedAt } });
      expect(f.store.verification(PAT, PHONE).verifiedAt).toBe(verified.verifiedAt);
    }, 30_000);

    it("a reply to the test text that says more than OK verifies the route and lands the rest as words that answer nothing", async () => {
      const f = await setupPat({ verified: false, beforeBoot: () => configureInboundSeat(READER) });
      const code = String((await joinRoute(f)).body.replyCode);
      const said = `${code} ok, don't text after 9pm`;
      const reply = await sendText(f, { eventId: "evt-verify-words", text: said });
      // Failure: verified, with what the person said after the code dropped.
      expect(reply).toMatchObject({ status: 200, body: { ok: true, verified: true, landed: "uncorrelated", destination: READER } });
      expect(f.queueRepo.getById(String(reply.body.qitemId))!.body).toContain("don't text after 9pm");
      expect(f.store.verification(PAT, PHONE).verifiedAt).not.toBeNull();
      // The bridge sends it again: the same row, not a second one.
      expect(await sendText(f, { eventId: "evt-verify-words", text: said })).toMatchObject({ status: 200, body: { deduplicated: true, qitemId: reply.body.qitemId } });
      expect(landedRows(f)).toHaveLength(1);
    }, 30_000);
  });

  describe("which items text the person", () => {
    it("P2: urgent-only texts an --alert ask exactly once beside its primary post, with its own key, code and receipt; never a plain ask or an update", async () => {
      const f = await setupPat();

      // Pat is class A, so a plain ask interrupts; it still isn't urgent. Failure: a text for it.
      const plain = await askPat(f, { summary: "Which region first?" });
      await deliver(f, 1);
      expect(mainPostFor(f, plain.qitemId).envelope.outcome).toBe("interrupt");
      expect(f.phone.getCustodyRecords()).toHaveLength(0);

      const alert = await askPat(f, { summary: "Approve the release now?", alert: true, body: "Full ask body with BODY-ONLY-DETAIL-41." });
      expect(alert.tags).toContain(HUMAN_ALERT_TAG);
      await deliver(f, 2);
      const baseKey = baseKeyOf(f, alert.qitemId);
      const mainPost = mainPostFor(f, alert.qitemId);
      const { record, code } = textOf(f, alert.qitemId);

      // The primary post is exactly what it would be without a text route: its own key and its own content.
      expect(mainPost.envelope).toMatchObject({ notificationKey: baseKey, recipient: { handle: PAT_MAIN_HANDLE }, summary: "Approve the release now?", outcome: "interrupt" });
      expect(mainPost.envelope.body).toContain("BODY-ONLY-DETAIL-41");
      // The text: its own delivery, a route-scoped key, the alias handle, an answerable decision, and the code first.
      // Failure: a shared deliveryId or key (one receipt standing in for the other), or no replyRef (nothing to answer).
      expect(record.deliveryId).not.toBe(mainPost.deliveryId);
      expect(record.envelope).toMatchObject({ notificationKey: `${baseKey}#text:${PHONE}`, recipient: { handle: PAT_PHONE_HANDLE }, intent: "decision", outcome: "interrupt", replyRef: expect.any(String) });
      expect(record.envelope.replyRef).not.toBe(mainPost.envelope.replyRef);
      expect(record.envelope.summary).toMatch(new RegExp(`^\\[${code}\\] asker asks: Approve the release now\\?`));
      expect(record.envelope.body).toContain(`Reply ${code}`);
      // Pat's primary channel here is a relay, not Slack. Failure: the text telling them the full ask is in Slack.
      expect(record.envelope.body).toContain("The full ask went to your main channel.");
      expect(record.envelope.body).not.toContain("Slack");
      // Summary plus code by default (choice 6): the full body doesn't cross the carrier. Failure: the body's detail here.
      expect(record.envelope.body).not.toContain("BODY-ONLY-DETAIL-41");
      // The code is stored with that delivery's replyRef before it was sent (design 4, step 3.1).
      expect(f.store.findByDeliveryId(record.deliveryId)).toMatchObject({ code, purpose: "ask", qitemId: alert.qitemId, connectorRef: PHONE, replyRef: record.envelope.replyRef, notificationKey: baseKey });

      // Two receipts, one per route, each its own. Failure: one missing, or the text's receipt under the base key (it
      // would hide or replace the primary channel's).
      const mainReceipt = f.queueRepo.getRelayOwnerNotificationReceipt(alert.qitemId, baseKey);
      const textReceipt = f.queueRepo.getRelayOwnerNotificationReceipt(alert.qitemId, `${baseKey}#text:${PHONE}`);
      expect(mainReceipt).toMatchObject({ connectorRef: MAIN, deliveryId: mainPost.deliveryId, replyRef: mainPost.envelope.replyRef, episodeKey: baseKey });
      expect(textReceipt).toMatchObject({ connectorRef: PHONE, deliveryId: record.deliveryId, replyRef: record.envelope.replyRef, episodeKey: baseKey });
      // Both froze the same version of the one question.
      expect(textReceipt!.revision).toBe(mainReceipt!.revision);

      // Another sweep sends nothing again. Failure: a second text (or post) for the same ask.
      await deliver(f, 2);
      expect(textsFor(f, alert.qitemId)).toHaveLength(1);

      // An update never texts. Failure: a phone envelope for it.
      const update = await askPat(f, { summary: "FYI: the deploy finished", intent: "update" });
      await deliver(f, 3);
      expect(mainPostFor(f, update.qitemId).envelope.intent).toBe("update");
      expect(f.phone.getCustodyRecords()).toHaveLength(1);
      expect(f.store.askCodes(PAT, PHONE).map((r) => r.qitemId)).toEqual([alert.qitemId]);
    }, 30_000);

    it("P3: an escalation-tagged ask texts at once", async () => {
      const f = await setupPat();
      expect(isEscalationClass(["escalation"])).toBe(true);
      const ask = await askPat(f, { summary: "Production is down: roll back?", tags: ["escalation"] });
      expect(ask.tags).not.toContain(HUMAN_ALERT_TAG);
      await deliver(f, 1);
      // Failure: no text for an escalation under urgent-only.
      const { record, code } = textOf(f, ask.qitemId);
      expect(record.envelope.outcome).toBe("interrupt");
      expect(f.store.findByCode(PAT, code)?.qitemId).toBe(ask.qitemId);
    });

    it("P5 (off): availability off never texts, not even an escalation; the primary post goes out unmentioned and the termination is recorded", async () => {
      const f = await setupPat();
      expect(setHumanField(PAT, "availability", "off", OPENRIG_HOME).ok).toBe(true);
      const alert = await askPat(f, { summary: "Approve while off?", alert: true });
      const escalation = await askPat(f, { summary: "Escalation while off", tags: ["escalation"] });
      await deliver(f, 2);
      // Failure: a text under off (the engine never interrupts under off, and texts follow the engine's one decision).
      expect(f.phone.getSanitizedStats().relayPostCount).toBe(0);
      expect(mainPostFor(f, alert.qitemId).envelope.outcome).toBe("notify");
      expect(mainPostFor(f, escalation.qitemId).envelope.outcome).toBe("notify");
      expect(f.queueRepo.listTransitions(escalation.qitemId).some((t) => (t.transitionNote ?? "").startsWith(DELIVERY_TERMINATION_PREFIX))).toBe(true);
    });

    it.each([
      ["off", "off", true, "notify", 0],
      ["available", "off", true, "notify", 0],
      ["available", "available", true, "interrupt", 1],
      ["away", "off", false, "interrupt", 1],
    ] as const)("delayed alert text follows its outcome: %s -> %s, permission delay %s", async (initial, atFire, permissionDelay, outcome, textCount) => {
      const f = await setupPat({ beforeBoot: () => {
        expect(setHumanField(PAT, "delivery-class", "B", OPENRIG_HOME).ok).toBe(true);
        expect(setHumanField(PAT, "availability", initial, OPENRIG_HOME).ok).toBe(true);
        if (permissionDelay) expect(setHumanField(PAT, "permission-alert-delay", "10", OPENRIG_HOME).ok).toBe(true);
      } });
      const alert = await askPat(f, { summary: "Still waiting at a permission prompt", tags: ["escalation",
        ...(permissionDelay ? ["wake-prompt-refusal", `prompt-destination:${READER}`,
          `prompt-episode:${READER}|permission-hook:delay-occupant|after:start`] : [])] });
      const jobs = new WatchdogJobsRepository(f.queueRepo.db);
      const delays = () => (f.queueRepo.db.prepare("SELECT job_id AS jobId FROM watchdog_jobs WHERE policy = 'delivery-deferral'")
        .all() as Array<{ jobId: string }>).filter(j => jobs.getById(j.jobId)!.specYaml.includes(alert.qitemId));
      await sweepOutboundOnce(f.daemon);
      await waitForCondition(() => delays().length === 1 && pendingDecisions().length === 0);
      expect(f.main.getCustodyRecords()).toHaveLength(0);
      expect(f.phone.getCustodyRecords()).toHaveLength(0);
      expect(f.store.verification(PAT, PHONE).verifiedAt).not.toBeNull();
      const arm = f.queueRepo.listTransitions(alert.qitemId).map(t => t.transitionNote ?? "")
        .find(n => n.startsWith("delivery-deferral-armed "))!;
      expect(arm.includes("kind=permission-alert-delay")).toBe(permissionDelay);
      const fireAt = /fire_at=(\S+)/.exec(arm)![1]!;
      const key = /notification_key=(\S+)/.exec(arm)![1]!;
      expect(setHumanField(PAT, "availability", atFire, OPENRIG_HOME).ok).toBe(true);
      await fireDeliveryDeferralIfDue({ jobsRepo: jobs, queueRepo: f.queueRepo, jobId: delays()[0]!.jobId,
        now: new Date(Date.parse(fireAt) + 1_000),
        // The fixture models a prompt still waiting; no native provider or real clock delay is needed.
        permissionAlertState: () => "owed",
        deliverInterrupt: async (qitemId, notificationKey, opts) => {
          const payload = buildDeferralFirePayload(f.queueRepo.getById(qitemId)!, notificationKey, opts);
          return { ok: f.daemon.deps.gatewaySubsystem!.dispatch(OUTBOUND_OP, PAT_ADDRESS, payload,
            { decisionId: `deferral:${notificationKey}` }).ok };
        } });
      await waitForCondition(() => f.main.getCustodyRecords().length === 1 && pendingDecisions().length === 0);
      expect(mainPostFor(f, alert.qitemId).envelope.outcome).toBe(outcome);
      expect(textsFor(f, alert.qitemId)).toHaveLength(textCount);
      const code = f.store.findByDeliveryId(`text:${key}#${PHONE}`);
      if (textCount === 0) {
        // No secondary decision or reply code is allocated for a notify-only permission alert.
        expect(code).toBeNull();
      } else {
        expect(textOf(f, alert.qitemId).record.envelope.outcome).toBe("interrupt");
        expect(code).not.toBeNull();
      }
      expect(delays()).toHaveLength(1); // The fire did not arm a second wait.
    }, 30_000);

    it("P5 (focus): a class-B person in focus isn't texted for an --alert ask, but an escalation texts at once, each as the engine decided", async () => {
      const f = await setupPat();
      expect(setHumanField(PAT, "delivery-class", "B", OPENRIG_HOME).ok).toBe(true);
      expect(setHumanField(PAT, "availability", "focus", OPENRIG_HOME).ok).toBe(true);
      const alert = await askPat(f, { summary: "Approve while focused?", alert: true });
      const escalation = await askPat(f, { summary: "Escalation while focused", tags: ["escalation"] });
      await deliver(f, 2);
      // Failure: a text for an ask the engine didn't interrupt for (focus holds a class-B alert), or no text for the
      // escalation it did interrupt for. A text follows the engine's one decision, never its own.
      expect(mainPostFor(f, alert.qitemId).envelope.outcome).not.toBe("interrupt");
      expect(mainPostFor(f, escalation.qitemId).envelope.outcome).toBe("interrupt");
      expect(textsFor(f, alert.qitemId)).toHaveLength(0);
      expect(textsFor(f, escalation.qitemId)).toHaveLength(1);
    });

    it("the person's own pause and removal stop texts, and unpausing resumes them", async () => {
      const f = await setupPat();
      expect(setTextRoute(PAT, "text-route.paused", "true", OPENRIG_HOME).ok).toBe(true);
      await askPat(f, { summary: "While paused", alert: true });
      await deliver(f, 1);
      // Failure: a text while the person has paused the route.
      expect(f.phone.getCustodyRecords()).toHaveLength(0);

      expect(setTextRoute(PAT, "text-route.paused", "false", OPENRIG_HOME).ok).toBe(true);
      const resumed = await askPat(f, { summary: "After unpausing", alert: true });
      await deliver(f, 2);
      textOf(f, resumed.qitemId);

      expect(setTextRoute(PAT, "text-route", "none", OPENRIG_HOME).ok).toBe(true);
      await askPat(f, { summary: "After removal", alert: true });
      await deliver(f, 3);
      // Failure: a text after the person removed the route.
      expect(f.phone.getCustodyRecords()).toHaveLength(1);
    }, 30_000);

    it("P1 (partial): a person with no text route gets today's single primary post, and the text bridge is never called", async () => {
      const f = await setupPat({ others: [{ entityId: "quinn", handle: "quinn" }] });
      const ask = await askPat(f, { summary: "Quinn, approve the release?", alert: true, to: "quinn@external" });
      await deliver(f, 1);
      // Failure: any call to the text bridge, a code allocated, or a second receipt for someone without a text route.
      expect(f.phone.getSanitizedStats().relayPostCount).toBe(0);
      expect(mainPostFor(f, ask.qitemId).envelope).toMatchObject({ recipient: { handle: "quinn" }, summary: "Quinn, approve the release?", notificationKey: baseKeyOf(f, ask.qitemId) });
      expect(f.queueRepo.db.prepare("SELECT COUNT(*) AS n FROM text_reply_codes WHERE entity_id = 'quinn'").get()).toEqual({ n: 0 });
      expect(f.queueRepo.listRelayOwnerNotificationReceipts(ask.qitemId)).toHaveLength(1);
    });

    it("readiness: the route's last accepted text is its own, never a receipt on another connector whose name starts the same", async () => {
      const f = await setupPat();
      const alert = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1);
      textOf(f, alert.qitemId);
      const key = `${baseKeyOf(f, alert.qitemId)}#text:${PHONE}`;
      const own = f.queueRepo.listTransitions(alert.qitemId).find((t) => (t.transitionNote ?? "").startsWith(`relay-owner-notification-accepted notification_key=${key} `));
      expect(own).toBeDefined();
      expect((await readiness(f)).body.textRoute).toMatchObject({ lastAcceptedAt: own!.ts });
      f.queueRepo.db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, 'pending', 'daemon@kernel', ?)")
        .run(alert.qitemId, "2099-01-01T00:00:00.000Z", `relay-owner-notification-accepted notification_key=${key}2 delivery_id=other connector_ref=${PHONE}2`);
      // Failure: 2099, read from phone-text2's receipt by a prefix match on the connector.
      expect((await readiness(f)).body.textRoute).toMatchObject({ lastAcceptedAt: own!.ts });
    });

    it("readiness: the route's last accepted text is this person's own, never another text's receipt on the same item and connector", async () => {
      const f = await setupPat();
      const alert = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1);
      textOf(f, alert.qitemId);
      const key = `${baseKeyOf(f, alert.qitemId)}#text:${PHONE}`;
      const own = f.queueRepo.listTransitions(alert.qitemId).find((t) => (t.transitionNote ?? "").startsWith(`relay-owner-notification-accepted notification_key=${key} `));
      expect(own).toBeDefined();
      f.queueRepo.db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, actor_session, transition_note) VALUES (?, ?, 'pending', 'daemon@kernel', ?)")
        .run(alert.qitemId, "2099-01-01T00:00:00.000Z", `relay-owner-notification-accepted notification_key=${alert.qitemId}:999999#text:${PHONE} delivery_id=other connector_ref=${PHONE}`);
      // Failure: 2099, the receipt of a text for another notification on the same item and connector (another person's)
      // read as this person's.
      expect((await readiness(f)).body.textRoute).toMatchObject({ lastAcceptedAt: own!.ts });
    });

    it("readiness retains archived acceptance receipts with the same person, item, notification-key and connector scope", async () => {
      const f = await setupPat();
      const alert = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1); textOf(f, alert.qitemId);
      const key = `${baseKeyOf(f, alert.qitemId)}#text:${PHONE}`;
      const own = f.queueRepo.listTransitions(alert.qitemId).find((t) => (t.transitionNote ?? "").startsWith(`relay-owner-notification-accepted notification_key=${key} `))!;
      expect((await readiness(f)).body.textRoute).toMatchObject({ lastAcceptedAt: own.ts });
      const db = f.queueRepo.db;
      db.transaction(() => {
        db.prepare(`INSERT INTO queue_transitions_archive (transition_id,qitem_id,ts,state,actor_session,transition_note,archived_at)
          SELECT transition_id,qitem_id,ts,state,actor_session,transition_note,? FROM queue_transitions WHERE transition_id=?`).run("2099-01-01T00:00:00.000Z", own.transitionId);
        db.prepare("DELETE FROM queue_transitions WHERE transition_id=?").run(own.transitionId);
      })();
      expect((await readiness(f)).body.textRoute).toMatchObject({ lastAcceptedAt: own.ts });
      // Later unrelated receipts in the archive must not replace this person's acceptance.
      const insert = db.prepare("INSERT INTO queue_transitions_archive(qitem_id,ts,state,actor_session,transition_note,archived_at) VALUES (?,?,'done','daemon@kernel',?,?)");
      for (const [item, notification] of [[alert.qitemId, `${key}2`], [alert.qitemId, `other-key#text:${PHONE}`], ["other-item", key]]) {
        insert.run(item, "2099-02-01T00:00:00.000Z", `relay-owner-notification-accepted notification_key=${notification} delivery_id=other`, "2099-03-01T00:00:00.000Z");
      }
      expect((await readiness(f)).body.textRoute).toMatchObject({ lastAcceptedAt: own.ts });
      db.prepare("INSERT INTO queue_transitions(qitem_id,ts,state,actor_session,transition_note) VALUES (?,?,'done','daemon@kernel',?)")
        .run(alert.qitemId,"2099-04-01T00:00:00.000Z", `relay-owner-notification-accepted notification_key=${key} delivery_id=newer`);
      expect((await readiness(f)).body.textRoute).toMatchObject({ lastAcceptedAt: "2099-04-01T00:00:00.000Z" });
    });

    it("readiness: a route whose record can't be read is indeterminate, with the reason, never awaiting-join", async () => {
      const f = await setupPat();
      const unreadable = vi.spyOn(TextRouteStore.prototype, "verification").mockImplementation(() => { throw new Error("database is locked"); });
      const unknown = await readiness(f);
      unreadable.mockRestore();
      // Failure: awaiting-join, which says the person hasn't joined when nobody knows.
      expect(unknown).toMatchObject({ status: 200, body: { textRoute: { configured: true, state: "indeterminate", problem: expect.stringContaining("database is locked") } } });
      // Its null times are unknown, and the report says so. Failure: no recordUnread, so they read as "not yet" and "none".
      expect(unknown.body.textRoute).toMatchObject({ recordUnread: "database is locked", joinedAt: null, verifiedAt: null });
      const read = await readiness(f);
      expect(read).toMatchObject({ body: { textRoute: { state: "verified" } } });
      expect(read.body.textRoute).not.toHaveProperty("recordUnread");

      // A paused route reads as paused first, and a record it couldn't read is still unknown. Failure: no recordUnread.
      expect(setTextRoute(PAT, "text-route.paused", "true", OPENRIG_HOME).ok).toBe(true);
      const pausedUnread = vi.spyOn(TextRouteStore.prototype, "verification").mockImplementation(() => { throw new Error("database is locked"); });
      const paused = await readiness(f);
      pausedUnread.mockRestore();
      expect(paused.body.textRoute).toMatchObject({ state: "paused", recordUnread: "database is locked" });
    });

    it("the wake result on a row to pat names pat's primary relay and its bridge, never the Slack connector", async () => {
      const f = await setupPat();
      const row = await f.queueRepo.create({ sourceSession: ASKER, destinationSession: PAT_ADDRESS, summary: "Ready for the cut?", body: "Ready for the cut? (woken, as any row to pat is)" });
      await waitForCondition(() => f.queueRepo.getById(row.qitemId)!.lastNudgeResult !== null, 15_000);
      const result = f.queueRepo.getById(row.qitemId)!.lastNudgeResult!;
      // Failure: "(Slack connector)" for a person whose primary channel is a relay.
      expect(result).toMatch(/^gateway-owned: /);
      expect(result).toContain(`relay connector '${MAIN}', which hands it to that relay's bridge`);
      expect(result).not.toContain("Slack");
    }, 30_000);
  });

  describe("an exact reply: the message leads with the code", () => {
    it("P6: '<code> yes' with no replyRef answers exactly that ask as pat's, through the text's frozen revision, and the asker gets the answer", async () => {
      const f = await setupPat();
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      const other = await askPat(f, { summary: "A different question", alert: true });
      await deliver(f, 2);
      const { code } = textOf(f, ask.qitemId);
      const baseKey = baseKeyOf(f, ask.qitemId);

      const reply = await sendText(f, { eventId: "evt-p6", text: `${code} yes` });
      // Failure: a 400 for the missing replyRef, a landed row instead of an answer, or another actor.
      expect(reply).toMatchObject({ status: 200, body: { ok: true, qitemId: ask.qitemId, verb: "answer", actorSession: PAT_ADDRESS, deduplicated: false } });
      expect(f.queueRepo.getById(ask.qitemId)?.state).toBe("done");
      expect(f.queueRepo.getById(other.qitemId)?.state).toBe("pending");
      // The asker gets the answer row, from pat.
      expect(f.queueRepo.getHumanAnswer(ask.qitemId, PAT_ADDRESS)).toMatchObject({ sourceSession: PAT_ADDRESS, destinationSession: ASKER, replyTo: ask.qitemId });
      expect(f.queueRepo.listTransitions(ask.qitemId).find((t) => t.state === "done")?.actorSession).toBe(PAT_ADDRESS);
      // The act ran as the text route's reply: text provenance, the text route's connector and alias, the episode the
      // text was sent for, ordered after the question (a code can only be typed after its text arrived).
      const audit = f.daemon.deps.missionControlActionLog!.listForQitem(ask.qitemId, 10).find((e) => e.actionVerb === "answer");
      expect(audit).toMatchObject({ actorSession: PAT_ADDRESS, identityProvenance: TEXT_PROVENANCE,
        auditNotes: { connectorRef: PHONE, senderHandle: PAT_PHONE_HANDLE, episodeKey: baseKey, ordering: "after-question" } });
    });

    it("P6 (attribution): the answer row and the ask's close carry text provenance, as Slack's carry gateway:slack:v1", async () => {
      const f = await setupPat();
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1);
      const { code } = textOf(f, ask.qitemId);
      expect(await sendText(f, { eventId: "evt-p6-attr", text: `${code} yes` })).toMatchObject({ status: 200, body: { verb: "answer" } });
      // Failure: the person's answer on record with no channel provenance (null), so nothing on the row says it came by
      // text (design 4, step 3: "attributed to them, with a channel provenance such as gateway:text:v1").
      const answer = f.queueRepo.getHumanAnswer(ask.qitemId, PAT_ADDRESS)!;
      expect(f.queueRepo.listTransitions(answer.qitemId)[0]?.identityProvenance).toBe(TEXT_PROVENANCE);
      const close = f.queueRepo.listTransitions(ask.qitemId).find((t) => t.ownerNotificationKind === "human-decision-resolved");
      expect(close).toMatchObject({ actorSession: PAT_ADDRESS, identityProvenance: TEXT_PROVENANCE });
      // The person is recorded by entity id, as a Slack answer records them. Failure: their address here, a second form.
      expect(f.queueRepo.listTransitions(answer.qitemId)[0]?.identityPrincipal).toBe(PAT);
      expect(close?.identityPrincipal).toBe(PAT);
    });

    it("a reply whose optional fields don't read (inReplyTo, sentAt) is taken without them, never refused", async () => {
      const f = await setupPat();
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1);
      const { code } = textOf(f, ask.qitemId);
      const reply = await postJson(`${f.running.baseUrl}/api/gateway/relay/inbound`, TOKENS.phoneIn, { eventId: "evt-odd-fields",
        sender: { handle: PAT_PHONE_HANDLE }, text: `${code} yes`, inReplyTo: "not-an-object", sentAt: "last tuesday" });
      // Failure: a 400 for the whole reply, which sending it again can't change, so the answer is lost.
      expect(reply).toMatchObject({ status: 200, body: { ok: true, qitemId: ask.qitemId, verb: "answer" } });
      expect(answerWords(f, ask.qitemId)).toBe("yes");
    });

    it("P6/P7 (words): the reply code is not part of the person's answer: '<code> yes' is recorded as yes, '[<code>]: no' as no", async () => {
      const f = await setupPat();
      const first = await askPat(f, { summary: "First question", alert: true });
      const second = await askPat(f, { summary: "Second question", alert: true });
      await deliver(f, 2);
      const c1 = textOf(f, first.qitemId).code;
      const c2 = textOf(f, second.qitemId).code;
      expect(await sendText(f, { eventId: "evt-words-1", text: `${c1} yes` })).toMatchObject({ status: 200, body: { verb: "answer" } });
      expect(await sendText(f, { eventId: "evt-words-2", text: `[${c2.toLowerCase()}]: no` })).toMatchObject({ status: 200, body: { verb: "answer" } });
      // Failure: the asker reading "A3 yes" (the routing code in the person's answer), where the design records "yes"
      // (P6) and "no" (P7).
      expect(answerWords(f, first.qitemId)).toBe("yes");
      expect(answerWords(f, second.qitemId)).toBe("no");
    });

    it("P7/P8/P13: lower case and punctuation around the code, whole conditional words kept, and three asks answered out of order each settle only their own", async () => {
      const f = await setupPat();
      const a1 = await askPat(f, { summary: "Question one", alert: true });
      const a2 = await askPat(f, { summary: "Question two", alert: true });
      const a3 = await askPat(f, { summary: "Question three", alert: true });
      await deliver(f, 3);
      const [c1, c2, c3] = [a1, a2, a3].map((a) => textOf(f, a.qitemId).code);
      expect(new Set([c1, c2, c3]).size).toBe(3);

      // P7: lower case with a colon. Failure: not matched as exact, or settling another ask.
      expect(await sendText(f, { eventId: "evt-p7", text: `${c2!.toLowerCase()}: no` })).toMatchObject({ status: 200, body: { qitemId: a2.qitemId, verb: "answer" } });
      expect([a1, a2, a3].map((a) => f.queueRepo.getById(a.qitemId)?.state)).toEqual(["pending", "done", "pending"]);
      // P8: a condition stays whole; nothing extracts a bare yes from it. Failure: recorded as just "yes".
      expect(await sendText(f, { eventId: "evt-p8", text: `${c3} yes, but only after CI passes` })).toMatchObject({ status: 200, body: { qitemId: a3.qitemId } });
      expect([a1, a2, a3].map((a) => f.queueRepo.getById(a.qitemId)?.state)).toEqual(["pending", "done", "done"]);
      expect(await sendText(f, { eventId: "evt-p13", text: `[${c1}] yes` })).toMatchObject({ status: 200, body: { qitemId: a1.qitemId } });

      expect(answerWords(f, a2.qitemId)).toMatch(/no$/);
      expect(answerWords(f, a3.qitemId)).toContain("yes, but only after CI passes");
      expect(answerWords(f, a3.qitemId)).not.toBe("yes");
      expect(answerWords(f, a1.qitemId)).toMatch(/yes$/);
      for (const a of [a1, a2, a3]) expect(f.queueRepo.listHumanAnswers(a.qitemId, PAT_ADDRESS)).toHaveLength(1);
    }, 30_000);
  });

  describe("words that answer nothing: no code, several codes, or a code that isn't the person's", () => {
    it("P9/T4: no code and one open texted ask: the words land on that ask's asker, marked uncertain, the ask stays open with its revision, and the next exact reply still answers it", async () => {
      const f = await setupPat();
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1);
      const { code } = textOf(f, ask.qitemId);
      const revisionBefore = revisionOf(f, ask.qitemId);

      const landed = await sendText(f, { eventId: "evt-p9-words", text: "yes", sentAt: "2026-12-17T09:58:00.000Z" });
      // Failure: a 400 (replyRef required), a guess that answers the only ask, or the words dropped.
      expect(landed).toMatchObject({ status: 200, body: { ok: true, landed: "uncorrelated", destination: ASKER } });
      const row = f.queueRepo.getById(String(landed.body.qitemId))!;
      expect(row).toMatchObject({ sourceSession: PAT_ADDRESS, destinationSession: ASKER });
      expect(row.tags).toEqual(expect.arrayContaining(["text-reply-uncertain", `reply-to:${ask.qitemId}`]));
      // T4: linked by tag, never by reply_to, which would change the open ask's revision.
      expect(row.replyTo ?? null).toBeNull();
      expect(row.body).toContain("yes");
      expect(row.body).toContain(code);
      expect(row.body).toContain("2026-12-17T09:58:00.000Z");
      expect(row.body).toMatch(/answered nothing/);
      expect(f.queueRepo.listTransitions(row.qitemId)[0]?.identityProvenance).toBe(TEXT_PROVENANCE);
      expect(f.queueRepo.listTransitions(row.qitemId)[0]?.identityPrincipal).toBe(PAT);
      // Nothing settled. Failure: the ask closed, an answer recorded, or its revision moved (which would stale the
      // person's next exact reply).
      expect(f.queueRepo.getById(ask.qitemId)?.state).toBe("pending");
      expect(f.queueRepo.getHumanAnswer(ask.qitemId, PAT_ADDRESS)).toBeNull();
      expect(revisionOf(f, ask.qitemId)).toBe(revisionBefore);

      expect(await sendText(f, { eventId: "evt-p9-exact", text: `${code} yes` })).toMatchObject({ status: 200, body: { ok: true, qitemId: ask.qitemId, verb: "answer" } });
      expect(f.queueRepo.getById(ask.qitemId)?.state).toBe("done");
    });

    it("P10/P11: with two open texted asks, a bare yes, and a message naming both codes, each go to the route's reader, list both, and settle nothing", async () => {
      const f = await setupPat({ beforeBoot: () => configureInboundSeat(READER) });
      const one = await askPat(f, { summary: "First ask", alert: true, source: `one@${RIG}` });
      const two = await askPat(f, { summary: "Second ask", alert: true, source: `two@${RIG}` });
      await deliver(f, 2);
      const c1 = textOf(f, one.qitemId).code;
      const c2 = textOf(f, two.qitemId).code;
      const revisions = [revisionOf(f, one.qitemId), revisionOf(f, two.qitemId)];

      // P10. Failure: a guess at either asker (the newest question), or nothing landed.
      const bare = await sendText(f, { eventId: "evt-p10", text: "yes" });
      expect(bare).toMatchObject({ status: 200, body: { ok: true, landed: "uncorrelated", destination: READER } });
      // P11. Failure: the leading code settling its ask although the message also answers the other.
      const both = await sendText(f, { eventId: "evt-p11", text: `${c1} yes ${c2} no` });
      expect(both).toMatchObject({ status: 200, body: { ok: true, landed: "uncorrelated", destination: READER } });

      for (const landed of [bare, both]) {
        const row = f.queueRepo.getById(String(landed.body.qitemId))!;
        expect(row.destinationSession).toBe(READER);
        expect(row.tags).toContain("text-reply-uncertain");
        expect(row.tags?.some((t) => t.startsWith("reply-to:"))).toBe(false);
        for (const fragment of [c1, c2, one.qitemId, two.qitemId]) expect(row.body).toContain(fragment);
      }
      expect([one, two].map((a) => f.queueRepo.getById(a.qitemId)?.state)).toEqual(["pending", "pending"]);
      expect([revisionOf(f, one.qitemId), revisionOf(f, two.qitemId)]).toEqual(revisions);
    }, 30_000);

    it("P12: an unknown code, and a code that is another person's, answer nothing and land as uncertain words naming the code", async () => {
      const f = await setupPat();
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1);
      const { code } = textOf(f, ask.qitemId);
      // Another person's texts, on their own per-person sequence, recorded in the daemon's own store as the daemon records
      // every text it sends: their sequence runs past pat's, so one of their codes isn't pat's at all.
      const othersCodes = Array.from({ length: 6 }, (_, n) => f.store.allocateReplyCode({ entityId: "sam", connectorRef: PHONE,
        deliveryId: `text:another-person-${n}`, purpose: "ask", notificationKey: null, qitemId: null, replyRef: null }).code);
      const notPats = othersCodes.find((c) => f.store.findByCode(PAT, c) === null)!;
      expect(notPats).toMatch(CODE_SHAPE);
      expect(notPats).not.toBe(code);

      for (const [eventId, named] of [["evt-p12-unknown", "Z9"], ["evt-p12-other", notPats]] as const) {
        const landed = await sendText(f, { eventId, text: `${named} yes` });
        // Failure: another person's code (or an unknown one) settling an ask, or a 409 with nothing kept.
        expect(landed).toMatchObject({ status: 200, body: { ok: true, landed: "uncorrelated", destination: ASKER } });
        expect(f.queueRepo.getById(String(landed.body.qitemId))!.body).toContain(named);
      }
      expect(f.queueRepo.getById(ask.qitemId)?.state).toBe("pending");
    });
  });

  describe("a code whose question has moved on: the words land, nothing changes on record", () => {
    it("P14: '<code> yes' after the ask was answered on the primary channel lands on the asker as stale words (200, not 409) and the answer on record stands", async () => {
      const f = await setupPat();
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1);
      const { code } = textOf(f, ask.qitemId);
      const viaMain = await f.main.sendInboundReply(f.running.baseUrl, { eventId: "evt-main-answer", sender: { handle: PAT_MAIN_HANDLE },
        replyRef: mainPostFor(f, ask.qitemId).envelope.replyRef!, text: "Approved from the main channel", ordering: "after-question" });
      expect(viaMain).toMatchObject({ status: 200, body: { ok: true, qitemId: ask.qitemId } });
      const answered = f.queueRepo.getById(ask.qitemId)!;
      expect(answered.state).toBe("done");

      const late = await sendText(f, { eventId: "evt-p14-late", text: `${code} yes` });
      // Failure: today's 409 that keeps nothing, or the late text recorded as a second answer.
      expect(late).toMatchObject({ status: 200, body: { ok: true, landed: "stale", destination: ASKER } });
      const row = f.queueRepo.getById(String(late.body.qitemId))!;
      // A settled ask: linking these words to it by reply_to can't stale anything.
      expect(row).toMatchObject({ sourceSession: PAT_ADDRESS, destinationSession: ASKER, replyTo: ask.qitemId });
      expect(row.tags).toEqual(expect.arrayContaining(["text-reply-stale", `reply-to:${ask.qitemId}`]));
      expect(row.body).toContain(`${code} yes`);
      expect(row.body).toMatch(/answered nothing/);
      expect(f.queueRepo.listHumanAnswers(ask.qitemId, PAT_ADDRESS).map((a) => humanAnswerText(a.body))).toEqual(["Approved from the main channel"]);
      expect(f.queueRepo.getById(ask.qitemId)).toMatchObject({ state: "done", humanAnswers: answered.humanAnswers });
    });

    it("P14/P20 (content): the stale words' row says what is on record and who gave it", async () => {
      const f = await setupPat({ others: [{ entityId: "quinn", handle: "quinn" }] });
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1);
      const { code } = textOf(f, ask.qitemId);
      // Another registered person answers pat's ask on the primary channel first (P20's shape).
      const byQuinn = await f.main.sendInboundReply(f.running.baseUrl, { eventId: "evt-quinn-answer", sender: { handle: "quinn" },
        replyRef: mainPostFor(f, ask.qitemId).envelope.replyRef!, text: "Hold until Monday", ordering: "after-question" });
      expect(byQuinn).toMatchObject({ status: 200, body: { ok: true, actorSession: "quinn@external" } });

      const late = await sendText(f, { eventId: "evt-p20-late", text: `${code} yes` });
      expect(late).toMatchObject({ status: 200, body: { landed: "stale" } });
      // Failure: the asker gets pat's late "yes" with no word of the answer that stands, or of who gave it, so it can't
      // tell that the two disagree (design 4: "what is on record and who gave it; whether these words match it").
      const body = f.queueRepo.getById(String(late.body.qitemId))!.body ?? "";
      expect(body).toContain("quinn@external");
      expect(body).toContain("Hold until Monday");
    });

    /** A park answered by text: episode 1 texted, resolved in Steering, parked again with a new question (episode 2),
     *  texted again with a new code. Uses every-interrupt, so any interrupting item texts (pat is class A). */
    async function parkTwice(f: TextFixture) {
      expect(setTextRoute(PAT, "text-route.filter", "every-interrupt", OPENRIG_HOME).ok).toBe(true);
      const builder = `builder@${RIG}`;
      const work = await f.queueRepo.create({ sourceSession: `lead@${RIG}`, destinationSession: builder, summary: "Cut the release?",
        body: "Waiting on pat's sign-off before the cut.", nudge: false });
      f.queueRepo.claim({ qitemId: work.qitemId, destinationSession: builder });
      const park = (note: string) => f.queueRepo.update({ qitemId: work.qitemId, actorSession: builder, state: "blocked", closureReason: "blocked_on",
        closureTarget: PAT_ADDRESS, blockedOn: PAT_ADDRESS, transitionNote: note, ownerNotificationLevel: "ALERT", ownerNotificationKind: "human-required" });
      park("Parked on pat: episode 1");
      await deliver(f, 1);
      const first = textOf(f, work.qitemId);
      await f.daemon.deps.missionControlWriteContract!.act({ verb: "resolve", qitemId: work.qitemId, actorSession: PAT_ADDRESS,
        decision: "Resolved episode 1 in Steering", identityProvenance: "transport:v1", notify: false });
      park("Parked on pat again: episode 2, a revised question");
      await deliver(f, 2);
      const texts = textsFor(f, work.qitemId);
      expect(texts).toHaveLength(2);
      const secondRecord = texts.find((r) => r.deliveryId !== first.record.deliveryId)!;
      const secondCode = CODE_AT_FRONT.exec(secondRecord.envelope.summary)?.[1] ?? "";
      return { work, builder, firstCode: first.code, secondCode, secondRecord };
    }

    it("P17: after the question is revised (a new park), the old code's reply lands as words and the new code answers the new question", async () => {
      const f = await setupPat();
      const { work, firstCode, secondCode } = await parkTwice(f);
      // A new episode and revision produce a new text with a new code. Failure: the same code reused.
      expect(secondCode).toMatch(CODE_SHAPE);
      expect(secondCode).not.toBe(firstCode);

      const old = await sendText(f, { eventId: "evt-p17-old", text: `${firstCode} yes` });
      // Failure: the old code resolving the revised question, or a 409 that keeps nothing.
      expect(old).toMatchObject({ status: 200, body: { ok: true, landed: "stale" } });
      expect(f.queueRepo.getById(work.qitemId)?.state).toBe("blocked");
      expect(f.queueRepo.getById(String(old.body.qitemId))!.tags).toContain("text-reply-stale");

      expect(await sendText(f, { eventId: "evt-p17-new", text: `${secondCode} yes` })).toMatchObject({ status: 200, body: { ok: true, qitemId: work.qitemId, verb: "resolve" } });
      expect(f.queueRepo.getById(work.qitemId)?.state).toBe("in-progress");
    }, 30_000);

    it("P17 (park): a parked question's stale words go to the seat that parked it, the one its text named as asking", async () => {
      const f = await setupPat();
      const { work, builder, firstCode, secondRecord } = await parkTwice(f);
      // The text named the seat whose work waits on the answer (the park's agent side), not the item's creator.
      expect(secondRecord.envelope.summary).toContain(`${builder.split("@")[0]} asks:`);
      const old = await sendText(f, { eventId: "evt-p17-park", text: `${firstCode} yes` });
      expect(old).toMatchObject({ status: 200, body: { landed: "stale" } });
      // Failure: the words go to the item's creator (lead@test-rig), who didn't ask the person anything; the seat that
      // parked the question, and named in the text, never sees them (design 4: "a row for the asking seat").
      expect(old.body.destination).toBe(builder);
      expect(f.queueRepo.getById(String(old.body.qitemId))!.destinationSession).toBe(builder);
      expect(f.queueRepo.getById(work.qitemId)?.state).toBe("blocked");
    }, 30_000);

    it("P17 (content): the old code's words say the code was for an earlier version, and which code is current", async () => {
      const f = await setupPat();
      const { firstCode, secondCode } = await parkTwice(f);
      const old = await sendText(f, { eventId: "evt-p17-content", text: `${firstCode} yes` });
      expect(old).toMatchObject({ status: 200, body: { landed: "stale" } });
      // Failure: the asker can't tell the person which code to use now (design 4: "that the code was for an earlier
      // version, and which code is current").
      expect(f.queueRepo.getById(String(old.body.qitemId))!.body).toContain(secondCode);
    }, 30_000);
  });

  describe("P16: repeated, reused and repeated-in-words events", () => {
    it("P16: a re-posted exact event is de-duplicated, its id reused with other words is refused, and the same words sent twice answer once", async () => {
      const f = await setupPat();
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1);
      const { code } = textOf(f, ask.qitemId);

      expect(await sendText(f, { eventId: "evt-p16", text: `${code} yes` })).toMatchObject({ status: 200, body: { ok: true, verb: "answer", deduplicated: false } });
      // The bridge re-posts the same event. Failure: a second answer, or an error for a harmless retry.
      expect(await sendText(f, { eventId: "evt-p16", text: `${code} yes` })).toMatchObject({ status: 200, body: { ok: true, qitemId: ask.qitemId, deduplicated: true } });
      // The same event id with different words. Failure: anything but a conflict that writes nothing.
      expect(await sendText(f, { eventId: "evt-p16", text: `${code} no` })).toMatchObject({ status: 409, body: { error: "event_conflict" } });
      expect(f.queueRepo.listHumanAnswers(ask.qitemId, PAT_ADDRESS)).toHaveLength(1);
      expect(landedRows(f)).toHaveLength(0);

      // The person sends the same words twice (two events). Failure: a second answer, or the words dropped.
      const twice = await sendText(f, { eventId: "evt-p16-twice", text: `${code} yes` });
      expect(twice).toMatchObject({ status: 200, body: { ok: true, landed: "stale" } });
      expect(f.queueRepo.listHumanAnswers(ask.qitemId, PAT_ADDRESS)).toHaveLength(1);
      expect(landedRows(f).map((r) => r.qitemId)).toEqual([twice.body.qitemId]);
    });

    it("P16 (words): a re-posted event whose words landed is de-duplicated, and its id reused with other words is refused", async () => {
      const f = await setupPat();
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1);

      const first = await sendText(f, { eventId: "evt-p16-words", text: "on my way, give me ten minutes" });
      expect(first).toMatchObject({ status: 200, body: { ok: true, landed: "uncorrelated", deduplicated: false } });
      // Failure: a re-post read as a new event (deduplicated false), or a second row.
      expect(await sendText(f, { eventId: "evt-p16-words", text: "on my way, give me ten minutes" }))
        .toMatchObject({ status: 200, body: { ok: true, deduplicated: true, qitemId: first.body.qitemId } });
      // Failure: the id reused with other words accepted (200) instead of a conflict (design 4: event id rules unchanged).
      expect(await sendText(f, { eventId: "evt-p16-words", text: "different words entirely" })).toMatchObject({ status: 409, body: { error: "event_conflict" } });
      expect(landedRows(f)).toHaveLength(1);
      expect(f.queueRepo.getById(ask.qitemId)?.state).toBe("pending");
    });

    it("P16 (stale): a stale text re-posted under the same event id is de-duplicated, not refused", async () => {
      const f = await setupPat();
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1);
      const { code } = textOf(f, ask.qitemId);
      expect(await f.main.sendInboundReply(f.running.baseUrl, { eventId: "evt-main-first", sender: { handle: PAT_MAIN_HANDLE },
        replyRef: mainPostFor(f, ask.qitemId).envelope.replyRef!, text: "Approved from the main channel", ordering: "after-question" }))
        .toMatchObject({ status: 200, body: { ok: true, qitemId: ask.qitemId } });
      const late = await sendText(f, { eventId: "evt-p16-stale", text: `${code} yes` });
      expect(late).toMatchObject({ status: 200, body: { landed: "stale" } });
      // The bridge lost the 200 and posts again. Failure: a 503 (the event's seen record read as corrupt), which a
      // bridge would retry for ever, or a second row.
      const again = await sendText(f, { eventId: "evt-p16-stale", text: `${code} yes` });
      expect(again.status).toBe(200);
      expect(landedRows(f)).toHaveLength(1);
    });

    it("P16 (moved on): a re-posted words event whose one open ask was answered since is de-duplicated and names the row it made", async () => {
      const f = await setupPat({ beforeBoot: () => configureInboundSeat(READER) });
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1);
      const { code } = textOf(f, ask.qitemId);
      const first = await sendText(f, { eventId: "evt-p16-moved", text: "on my way, give me ten minutes" });
      expect(first).toMatchObject({ status: 200, body: { ok: true, landed: "uncorrelated", deduplicated: false, destination: ASKER } });
      // The ask is answered, so words with no code would now go to the reader. Then the bridge posts the event again.
      expect(await sendText(f, { eventId: "evt-p16-moved-answer", text: `${code} yes` })).toMatchObject({ status: 200, body: { ok: true, qitemId: ask.qitemId, verb: "answer" } });
      const again = await sendText(f, { eventId: "evt-p16-moved", text: "on my way, give me ten minutes" });
      // Failure: a 500 (the replay worked out the reader as the destination and the create refused the row's id), which
      // the bridge sends again at every poll for ever.
      expect(again).toMatchObject({ status: 200, body: { ok: true, landed: "uncorrelated", deduplicated: true, qitemId: first.body.qitemId, destination: ASKER } });
      expect(landedRows(f).map((r) => [r.qitemId, r.destinationSession])).toEqual([[first.body.qitemId, ASKER]]);
    });

    it("P16 (mark failed): words whose seen mark failed after they landed get the same row on the retry the 503 asks for, after their one open ask was answered", async () => {
      const f = await setupPat({ beforeBoot: () => configureInboundSeat(READER) });
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1);
      const { code } = textOf(f, ask.qitemId);
      const mark = SeenStore.prototype.mark;
      const failing = vi.spyOn(SeenStore.prototype, "mark").mockImplementation(function (this: SeenStore, id: string, status: string) {
        if (status.startsWith("landed:")) throw new Error("disk full");
        return mark.call(this, id, status);
      });
      const first = await sendText(f, { eventId: "evt-p16-mark", text: "on my way" });
      failing.mockRestore();
      expect(first).toMatchObject({ status: 503, body: { error: "seen_store_unavailable" } });
      const rows = landedRows(f);
      expect(rows.map((r) => r.destinationSession)).toEqual([ASKER]);
      expect(await sendText(f, { eventId: "evt-p16-mark-answer", text: `${code} yes` })).toMatchObject({ status: 200, body: { ok: true, qitemId: ask.qitemId, verb: "answer" } });
      // Failure: a 500, as above: the row exists, but with no seen mark the retry worked out a new destination.
      expect(await sendText(f, { eventId: "evt-p16-mark", text: "on my way" }))
        .toMatchObject({ status: 200, body: { ok: true, landed: "uncorrelated", deduplicated: true, qitemId: rows[0]!.qitemId, destination: ASKER } });
      expect(landedRows(f)).toHaveLength(1);
      // Its seen mark is written now: other words under the event id are the usual conflict.
      expect(await sendText(f, { eventId: "evt-p16-mark", text: "different words" })).toMatchObject({ status: 409, body: { error: "event_conflict" } });
    });
  });

  describe("replay/pull guards for a kept text", () => {
    async function retained() {
      const f = await setupPat();
      await f.phone.stop();
      const ask = await askPat(f, { summary: "Approve this cut?", alert: true });
      await sweepOutboundOnce(f.daemon);
      await waitForCondition(() => f.main.getCustodyRecords().length === 1 && pendingDecisions().length === 1
        && f.queueRepo.listTransitions(ask.qitemId).some(t => parseRelayOwnerNotificationTransportFailed(t.transitionNote)));
      const kept = pendingDecisions()[0]!;
      const code = f.store.findByDeliveryId(kept.decisionId)!.code;
      return { f, ask, kept, code, key: `${baseKeyOf(f, ask.qitemId)}#text:${PHONE}` };
    }

    it.each(["answered", "reopened", "off", "quiet", "focus", "away", "live", "unreadable-routes", "unreadable-quiet"] as const)(
      "checks retained text before replay: %s", async mode => {
        const { f, ask, kept, code, key } = await retained();
        if (mode === "answered" || mode === "reopened") {
          expect(await f.main.sendInboundReply(f.running.baseUrl, { eventId: "evt-answer-before-replay", sender: { handle: PAT_MAIN_HANDLE },
            replyRef: mainPostFor(f, ask.qitemId).envelope.replyRef!, text: "Approved", ordering: "after-question" }))
            .toMatchObject({ status: 200, body: { ok: true } });
          if (mode === "reopened") f.queueRepo.update({ qitemId: ask.qitemId, actorSession: ASKER, state: "pending", reopen: true,
            summary: "A different question", transitionNote: "New question after the answer" });
        }
        if (["off", "focus", "away"].includes(mode)) {
          expect(setHumanField(PAT, "delivery-class", "B", OPENRIG_HOME).ok).toBe(true);
          expect(setHumanField(PAT, "availability", mode, OPENRIG_HOME).ok).toBe(true);
        }
        if (mode === "quiet") new HumanQuietStore(f.queueRepo.db).setUntil(PAT,
          { until: new Date(Date.now() + 3_600_000), timezone: "UTC", setBy: "fixture", now: new Date() });
        await f.running.stop();
        if (mode === "unreadable-routes") writeFileSync(textRoutesPath(OPENRIG_HOME), "version: [broken");
        if (mode === "unreadable-quiet") vi.spyOn(HumanQuietStore.prototype, "quietStateFor").mockImplementation(() => { throw new Error("quiet unavailable (fixture)"); });
        const logs = vi.spyOn(console, "log").mockImplementation(() => {});
        await f.phone.restart();
        const restarted = await bootProductionDaemon({ dbPath: f.dbPath });
        const allowed = ["live", "unreadable-routes", "unreadable-quiet"].includes(mode);
        await waitForCondition(() => pendingDecisions().length === 0, 10_000);
        expect(f.phone.getCustodyRecords()).toHaveLength(allowed ? 1 : 0);
        const repo = restarted.daemon.deps.queueRepo!;
        expect(new TextRouteStore(repo.db).findByDeliveryId(kept.decisionId)?.code).toBe(code);
        if (allowed) {
          expect(f.phone.getCustodyRecords()[0]!.deliveryId).toBe(kept.decisionId);
          expect(f.phone.getCustodyRecords()[0]!.envelope).toEqual((kept.payload as { relayEnvelope: unknown }).relayEnvelope);
          if (mode.startsWith("unreadable")) expect(logs.mock.calls.flat().join("\n")).toMatch(/text.*(couldn't|unknown|unreadable)/i);
        } else {
          expect(repo.getRelayOwnerNotificationReceipt(ask.qitemId, key)).toBeNull();
          expect(repo.listTransitions(ask.qitemId).some(t => (t.transitionNote ?? "").startsWith("text-route-skipped "))).toBe(true);
        }
        expect(f.main.getCustodyRecords()).toHaveLength(1);
      }, 40_000);

    it("keeps an elapsed away-deferral interrupt on replay without arming another wait", async () => {
      const f = await setupPat({ beforeBoot: () => {
        expect(setHumanField(PAT, "delivery-class", "B", OPENRIG_HOME).ok).toBe(true);
        expect(setHumanField(PAT, "availability", "away", OPENRIG_HOME).ok).toBe(true);
      } });
      await f.phone.stop();
      const ask = await askPat(f, { summary: "A deferred escalation", tags: ["escalation"] });
      await sweepOutboundOnce(f.daemon);
      const jobs = () => f.queueRepo.db.prepare("SELECT job_id AS jobId FROM watchdog_jobs WHERE policy = 'delivery-deferral'").all() as Array<{ jobId: string }>;
      await waitForCondition(() => jobs().length === 1 && pendingDecisions().length === 0);
      const arm = f.queueRepo.listTransitions(ask.qitemId).map(t => t.transitionNote ?? "").find(n => n.startsWith("delivery-deferral-armed "))!;
      await fireDeliveryDeferralIfDue({ queueRepo: f.queueRepo, jobsRepo: new WatchdogJobsRepository(f.queueRepo.db), jobId: jobs()[0]!.jobId,
        now: new Date(Date.parse(/fire_at=(\S+)/.exec(arm)![1]!) + 1_000),
        deliverInterrupt: async (qid, key, opts) => ({ ok: f.daemon.deps.gatewaySubsystem!.dispatch(OUTBOUND_OP, PAT_ADDRESS,
          buildDeferralFirePayload(f.queueRepo.getById(qid)!, key, opts), { decisionId: `deferral:${key}` }).ok }) });
      await waitForCondition(() => f.main.getCustodyRecords().length === 1 && pendingDecisions().length === 1);
      const kept = pendingDecisions()[0]!;
      const code = f.store.findByDeliveryId(kept.decisionId)!.code;
      await f.running.stop(); await f.phone.restart();
      const restarted = await bootProductionDaemon({ dbPath: f.dbPath });
      await waitForCondition(() => pendingDecisions().length === 0, 10_000);
      expect(f.phone.getCustodyRecords()).toHaveLength(1);
      expect(f.phone.getCustodyRecords()[0]!.deliveryId).toBe(kept.decisionId);
      expect(new TextRouteStore(restarted.daemon.deps.queueRepo!.db).findByDeliveryId(kept.decisionId)?.code).toBe(code);
      expect((restarted.daemon.db.prepare("SELECT COUNT(*) AS n FROM watchdog_jobs WHERE policy = 'delivery-deferral'").get() as { n: number }).n).toBe(1);
    }, 40_000);

    it("reconciles an already accepted text before changed-route replay checks", async () => {
      const f = await setupPat();
      const enqueued = vi.spyOn(DispatchBuffer.prototype, "enqueue");
      const ask = await askPat(f, { summary: "Approve once?", alert: true });
      await deliver(f, 1);
      const kept = enqueued.mock.calls.map(c => c[0]).find(d => (d.payload as { textRoute?: unknown }).textRoute)!;
      enqueued.mockRestore();
      const key = `${baseKeyOf(f, ask.qitemId)}#text:${PHONE}`;
      const receipt = f.queueRepo.getRelayOwnerNotificationReceipt(ask.qitemId, key);
      expect(receipt).not.toBeNull();
      expect(setTextRoute(PAT, "text-route.paused", "true", OPENRIG_HOME).ok).toBe(true);
      await f.running.stop();
      const delivered = relayStatePaths(OPENRIG_HOME).deliveredPath;
      writeFileSync(delivered, readFileSync(delivered, "utf8").split("\n").filter(l => !l.includes(kept.decisionId)).join("\n"));
      new DispatchBuffer(OPENRIG_HOME).enqueue(kept);
      const restarted = await bootProductionDaemon({ dbPath: f.dbPath });
      await waitForCondition(() => pendingDecisions().length === 0, 10_000);
      expect(new SeenStore(delivered).statuses().has(kept.decisionId)).toBe(true);
      expect(restarted.daemon.deps.queueRepo!.getRelayOwnerNotificationReceipt(ask.qitemId, key)).toEqual(receipt);
      expect(f.phone.getCustodyRecords()).toHaveLength(1);
    }, 40_000);

    const pull = async (f: TextFixture, token: string) => {
      const r = await fetch(`${f.running.baseUrl}/api/gateway/relay/outbox`, { headers: { authorization: `Bearer ${token}` } });
      expect(r.status).toBe(200);
      return (await r.json()) as { deliveries: Array<{ deliveryId: string }> };
    };
    it.each(["paused", "removed", "moved", "active", "unreadable"] as const)("checks the text route on each pull without restart: %s", async mode => {
      const f = await setupPat({ beforeBoot: () => {
        for (const [file, token] of [["main-relay.env", TOKENS.mainIn], ["phone-text.env", TOKENS.phoneIn]])
          writeFileSync(join(testScratchDir, file), `OPENRIG_RELAY_MODE=pull\nOPENRIG_RELAY_INBOUND_TOKEN=${token}\n`, { mode: 0o600 });
      } });
      const ask = await askPat(f, { summary: "Approve a pulled text?", alert: true });
      await sweepOutboundOnce(f.daemon);
      await waitForCondition(() => pendingDecisions().length === 2 && new SeenStore(relayStatePaths(OPENRIG_HOME).attemptedPath).statuses().size >= 2);
      const before = await pull(f, TOKENS.phoneIn);
      expect(before.deliveries).toHaveLength(1);
      if (mode === "paused") expect(setTextRoute(PAT, "text-route.paused", "true", OPENRIG_HOME).ok).toBe(true);
      if (mode === "removed") expect(setTextRoute(PAT, "text-route", "none", OPENRIG_HOME).ok).toBe(true);
      if (mode === "moved") {
        const env = writeRelaySecretsFile(join(testScratchDir, "moved.env"), { url: f.phone.outboundUrl, outboundToken: "moved-out-fixture", inboundToken: "moved-in-fixture" });
        expect(setHumanField(PAT, "binding.2", `relay:moved-phone:file:${env}:secondary:handle=pat-other`, OPENRIG_HOME).ok).toBe(true);
        expect(setTextRoute(PAT, "text-route", "moved-phone", OPENRIG_HOME).ok).toBe(true);
      }
      if (mode === "unreadable") writeFileSync(textRoutesPath(OPENRIG_HOME), "version: [broken");
      const logs = vi.spyOn(console, "warn").mockImplementation(() => {});
      const after = await pull(f, TOKENS.phoneIn);
      const allowed = mode === "active" || mode === "unreadable";
      expect(after.deliveries).toHaveLength(allowed ? 1 : 0);
      if (allowed) expect(after.deliveries).toEqual(before.deliveries);
      if (mode === "unreadable") expect(logs.mock.calls.flat().join("\n")).toMatch(/text.*(couldn't|unknown|unreadable)/i);
      expect((await pull(f, TOKENS.mainIn)).deliveries).toHaveLength(1); // Ordinary relay unchanged.
      expect(f.queueRepo.getRelayOwnerNotificationReceipt(ask.qitemId, `${baseKeyOf(f, ask.qitemId)}#text:${PHONE}`)).toBeNull();
    }, 40_000);

    it("still accepts a reply to an earlier text while the route is paused", async () => {
      const f = await setupPat();
      const ask = await askPat(f, { summary: "An earlier text", alert: true });
      await deliver(f, 1); const { code } = textOf(f, ask.qitemId);
      expect(setTextRoute(PAT, "text-route.paused", "true", OPENRIG_HOME).ok).toBe(true);
      expect(await sendText(f, { eventId: "evt-prior-text-while-paused", text: `${code} yes` })).toMatchObject({ status: 200, body: { ok: true, qitemId: ask.qitemId } });
    }, 30_000);
  });

  describe("pull current-text eligibility", () => {
    const list = async (f: TextFixture) => {
      const r = await fetch(`${f.running.baseUrl}/api/gateway/relay/outbox`, { headers: { authorization: `Bearer ${TOKENS.phoneIn}` } });
      expect(r.status).toBe(200);
      return (await r.json()) as { deliveries: Array<{ deliveryId: string; replyRef: string }> };
    };
    async function staged(mode = "live") {
      const f = await setupPat({ beforeBoot: () => {
        for (const [file, token] of [["main-relay.env", TOKENS.mainIn], ["phone-text.env", TOKENS.phoneIn]])
          writeFileSync(join(testScratchDir, file), `OPENRIG_RELAY_MODE=pull\nOPENRIG_RELAY_INBOUND_TOKEN=${token}\n`, { mode: 0o600 });
        if (mode === "elapsed-away") {
          expect(setHumanField(PAT, "delivery-class", "B", OPENRIG_HOME).ok).toBe(true);
          expect(setHumanField(PAT, "availability", "away", OPENRIG_HOME).ok).toBe(true);
        }
      } });
      const ask = await askPat(f, { summary: "A pull question", ...(mode === "elapsed-away" || mode === "escalation-quiet" ? { tags: ["escalation"] } : { alert: true }) });
      await sweepOutboundOnce(f.daemon);
      if (mode === "elapsed-away") {
        const jobs = new WatchdogJobsRepository(f.queueRepo.db);
        await waitForCondition(() => !!f.queueRepo.db.prepare("SELECT job_id FROM watchdog_jobs WHERE policy = 'delivery-deferral'").get());
        const job = f.queueRepo.db.prepare("SELECT job_id AS id FROM watchdog_jobs WHERE policy = 'delivery-deferral'").get() as { id: string };
        const arm = f.queueRepo.listTransitions(ask.qitemId).map(t => t.transitionNote ?? "").find(n => n.startsWith("delivery-deferral-armed "))!;
        await fireDeliveryDeferralIfDue({ queueRepo: f.queueRepo, jobsRepo: jobs, jobId: job.id,
          now: new Date(Date.parse(/fire_at=(\S+)/.exec(arm)![1]!) + 1000),
          deliverInterrupt: async (qid, key, opts) => ({ ok: f.daemon.deps.gatewaySubsystem!.dispatch(OUTBOUND_OP, PAT_ADDRESS,
            buildDeferralFirePayload(f.queueRepo.getById(qid)!, key, opts), { decisionId: `deferral:${key}` }).ok }) });
      }
      await waitForCondition(() => pendingDecisions().length === 2 && new SeenStore(relayStatePaths(OPENRIG_HOME).attemptedPath).statuses().size >= 2);
      const kept = pendingDecisions().find(d => (d.payload as { textRoute?: unknown }).textRoute)!;
      const code = f.store.findByDeliveryId(kept.decisionId)!.code;
      const before = await list(f); expect(before.deliveries).toHaveLength(1);
      return { f, ask, kept, code, before, key: `${baseKeyOf(f, ask.qitemId)}#text:${PHONE}` };
    }

    it.each(["answered", "reopened", "off", "focus", "away", "quiet", "live", "unreadable-quiet", "unreadable-config", "elapsed-away", "escalation-quiet"])(
      "checks pull question and current outcome: %s", async mode => {
        const { f, ask, kept, code, before, key } = await staged(mode);
        if (mode === "answered" || mode === "reopened") {
          const main = pendingDecisions().find(d => !(d.payload as { textRoute?: unknown }).textRoute)!;
          const ref = (main.payload as { relayEnvelope: { replyRef: string } }).relayEnvelope.replyRef;
          expect(await f.main.sendInboundReply(f.running.baseUrl, { eventId: "evt-pull-answer", sender: { handle: PAT_MAIN_HANDLE },
            replyRef: ref, text: "Approved", ordering: "after-question" })).toMatchObject({ status: 200, body: { ok: true } });
          if (mode === "reopened") f.queueRepo.update({ qitemId: ask.qitemId, actorSession: ASKER, state: "pending", reopen: true,
            summary: "A different question", transitionNote: "New question after the answer" });
        }
        if (["off", "focus", "away"].includes(mode)) {
          expect(setHumanField(PAT, "delivery-class", "B", OPENRIG_HOME).ok).toBe(true);
          expect(setHumanField(PAT, "availability", mode, OPENRIG_HOME).ok).toBe(true);
        }
        const quiet = new HumanQuietStore(f.queueRepo.db);
        if (mode === "quiet" || mode === "escalation-quiet") quiet.setUntil(PAT,
          { until: new Date(Date.now() + 3600000), timezone: "UTC", setBy: "fixture", now: new Date() });
        if (mode === "unreadable-quiet") vi.spyOn(HumanQuietStore.prototype, "quietStateFor").mockImplementation(() => { throw new Error("quiet unavailable (fixture)"); });
        if (mode === "unreadable-config") { wroteSlackConfig = true; writeFileSync(configPathFor(OPENRIG_HOME), "{ broken"); }
        const logs = vi.spyOn(console, "warn").mockImplementation(() => {});
        const after = await list(f);
        const allowed = ["live", "unreadable-quiet", "unreadable-config", "elapsed-away", "escalation-quiet"].includes(mode);
        expect(after.deliveries.some(d => d.deliveryId === kept.decisionId)).toBe(allowed);
        if (allowed) {
          expect(after.deliveries).toEqual(before.deliveries);
          if (mode.startsWith("unreadable")) expect(logs.mock.calls.flat().join("\n")).toMatch(/text-route-unknown/);
        } else {
          expect(f.queueRepo.listTransitions(ask.qitemId).some(t => (t.transitionNote ?? "").startsWith(`text-route-skipped delivery_id=${kept.decisionId} `))).toBe(true);
          expect(f.queueRepo.getRelayOwnerNotificationReceipt(ask.qitemId, key)).toBeNull();
          if (mode === "quiet") quiet.clear(PAT, { clearedBy: "fixture", now: new Date() });
          if (["off", "focus", "away"].includes(mode)) expect(setHumanField(PAT, "availability", "available", OPENRIG_HOME).ok).toBe(true);
          expect((await list(f)).deliveries.some(d => d.deliveryId === kept.decisionId)).toBe(false);
        }
        expect(f.store.findByDeliveryId(kept.decisionId)?.code).toBe(code);
        expect(pendingDecisions().some(d => d.decisionId === kept.decisionId)).toBe(true); // Frozen correlation survives a possible late ack.
        if (mode === "elapsed-away") expect((f.queueRepo.db.prepare("SELECT COUNT(*) AS n FROM watchdog_jobs WHERE policy='delivery-deferral'").get() as { n: number }).n).toBe(1);
      }, 40000);

    it("retains a skipped pull text through restart for a legitimate late first ack and earlier reply", async () => {
      const { f, ask, kept, code } = await staged();
      const quiet = new HumanQuietStore(f.queueRepo.db);
      quiet.setUntil(PAT, { until: new Date(Date.now() + 3600000), timezone: "UTC", setBy: "fixture", now: new Date() });
      expect((await list(f)).deliveries).toHaveLength(0);
      quiet.clear(PAT, { clearedBy: "fixture", now: new Date() });
      await f.running.stop();
      const restarted = await bootProductionDaemon({ dbPath: f.dbPath });
      f.running = restarted; f.daemon = restarted.daemon; f.queueRepo = restarted.daemon.deps.queueRepo!;
      expect((await list(f)).deliveries.some(d => d.deliveryId === kept.decisionId)).toBe(false);
      expect(pendingDecisions().some(d => d.decisionId === kept.decisionId)).toBe(true);
      for (const duplicate of [false, true]) {
        const ack = await fetch(`${f.running.baseUrl}/api/gateway/relay/outbox/ack`, { method: "POST", headers: {
          authorization: `Bearer ${TOKENS.phoneIn}`, "content-type": "application/json" }, body: JSON.stringify({ deliveryId: kept.decisionId }) });
        expect(ack.status).toBe(200); expect(await ack.json()).toMatchObject({ ok: true, alreadyAccepted: duplicate });
      }
      expect(pendingDecisions().some(d => d.decisionId === kept.decisionId)).toBe(false);
      expect(await sendText(f, { eventId: "evt-reply-after-late-ack", text: `${code} yes` })).toMatchObject({ status: 200, body: { ok: true, qitemId: ask.qitemId } });
    }, 40000);

    it("offers the same pull text and reports a route symlink behind a denied fixture directory as unknown", async () => {
      const { f, kept, before } = await staged();
      const denied = join(testScratchDir, "denied-route"); mkdirSync(denied);
      const target = join(denied, "routes.yaml"); writeFileSync(target, readFileSync(textRoutesPath(OPENRIG_HOME)));
      rmSync(textRoutesPath(OPENRIG_HOME)); symlinkSync(target, textRoutesPath(OPENRIG_HOME)); chmodSync(denied, 0);
      try {
        expect(() => readFileSync(target)).toThrow(/EACCES/);
        const logs = vi.spyOn(console, "warn").mockImplementation(() => {});
        expect((await list(f)).deliveries).toEqual(before.deliveries);
        expect(logs.mock.calls.flat().join("\n")).toMatch(/text-route-unknown/);
        expect(pendingDecisions().some(d => d.decisionId === kept.decisionId)).toBe(true);
      } finally { chmodSync(denied, 0o700); }
    }, 40000);
  });

  describe("delivery that fails, and restarts", () => {
    it("P22/P30: with the text bridge down the primary post goes out and the text is kept with its code; after a restart it is sent once, same deliveryId, same code", async () => {
      const f = await setupPat();
      await f.phone.stop();
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      await sweepOutboundOnce(f.daemon);
      const failureNotes = () => f.queueRepo.listTransitions(ask.qitemId)
        .map((t) => parseRelayOwnerNotificationTransportFailed(t.transitionNote)).filter((n) => n !== null);
      await waitForCondition(() => f.main.getCustodyRecords().length === 1 && failureNotes().length > 0 && pendingDecisions().length === 1);
      const baseKey = baseKeyOf(f, ask.qitemId);
      const textKey = `${baseKey}#text:${PHONE}`;

      // The primary channel is unaffected. Failure: no primary post, or a failure recorded against it.
      expect(f.queueRepo.getRelayOwnerNotificationReceipt(ask.qitemId, baseKey)).toMatchObject({ connectorRef: MAIN });
      // The row says the text wasn't sent and why, under the text's own key. Failure: no note, or a note on the base key.
      expect(failureNotes()).toEqual([expect.objectContaining({ notificationKey: textKey, connectorRef: PHONE })]);
      // The text is kept, durable, with its code already stored. Failure: dropped, or kept without a code.
      const kept = pendingDecisions()[0]!;
      const keptPayload = kept.payload as { textRoute?: { replyCode?: string }; relayEnvelope?: { summary: string; body: string; replyRef: string | null; notificationKey?: string } };
      const code = keptPayload.textRoute?.replyCode ?? "";
      expect(code).toMatch(CODE_SHAPE);
      expect(keptPayload.relayEnvelope?.summary.startsWith(`[${code}] `)).toBe(true);
      expect(f.store.findByDeliveryId(kept.decisionId)).toMatchObject({ code, qitemId: ask.qitemId });
      expect(f.queueRepo.getRelayOwnerNotificationReceipt(ask.qitemId, textKey)).toBeNull();

      // The bridge comes back on its port, and the daemon restarts on the same database and home (P30).
      await f.phone.restart();
      await f.running.stop();
      const restarted = await bootProductionDaemon({ dbPath: f.dbPath });
      await waitForCondition(() => f.phone.getCustodyRecords().length === 1 && pendingDecisions().length === 0, 10_000);

      // Sent once, under the same deliveryId, with the identical frozen text. Failure: a new deliveryId or code (the
      // person would hold a code nothing knows), a second text, or the primary post sent again.
      const sent = f.phone.getCustodyRecords()[0]!;
      expect(sent.deliveryId).toBe(kept.decisionId);
      expect(sent.envelope).toMatchObject({ summary: keptPayload.relayEnvelope!.summary, body: keptPayload.relayEnvelope!.body,
        replyRef: keptPayload.relayEnvelope!.replyRef, notificationKey: textKey });
      expect(f.main.getCustodyRecords()).toHaveLength(1);
      const repo2 = restarted.daemon.deps.queueRepo!;
      const store2 = new TextRouteStore(repo2.db);
      expect(store2.askCodes(PAT, PHONE).filter((r) => r.qitemId === ask.qitemId)).toEqual([expect.objectContaining({ code, deliveryId: kept.decisionId })]);
      expect(store2.allocateReplyCode({ entityId: PAT, connectorRef: PHONE, deliveryId: kept.decisionId, purpose: "ask",
        notificationKey: baseKey, qitemId: ask.qitemId, replyRef: null }).code).toBe(code);
      expect(repo2.getRelayOwnerNotificationReceipt(ask.qitemId, textKey)).toMatchObject({ connectorRef: PHONE, deliveryId: kept.decisionId });

      // And the person answers it.
      const reply = await postJson(`${restarted.baseUrl}/api/gateway/relay/inbound`, TOKENS.phoneIn,
        { eventId: "evt-p22-answer", sender: { handle: PAT_PHONE_HANDLE }, text: `${code} yes` });
      expect(reply).toMatchObject({ status: 200, body: { ok: true, qitemId: ask.qitemId, verb: "answer" } });
    }, 40_000);

    it.each([
      ["paused", "text-route.paused", "true"],
      ["removed", "text-route", "none"],
    ])("a text kept while the bridge was down isn't sent after a restart once the person's route is %s", async (_state, key, value) => {
      const f = await setupPat();
      await f.phone.stop();
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      await sweepOutboundOnce(f.daemon);
      const failureNotes = () => f.queueRepo.listTransitions(ask.qitemId)
        .map((t) => parseRelayOwnerNotificationTransportFailed(t.transitionNote)).filter((n) => n !== null);
      await waitForCondition(() => f.main.getCustodyRecords().length === 1 && failureNotes().length > 0 && pendingDecisions().length === 1);
      expect(setTextRoute(PAT, key, value, OPENRIG_HOME).ok).toBe(true);

      await f.phone.restart();
      await f.running.stop();
      await bootProductionDaemon({ dbPath: f.dbPath });
      await waitForCondition(() => pendingDecisions().length === 0, 10_000);
      // Failure: the kept text sent after the person paused or removed their texts ("nothing is texted while it's set"),
      // or the primary post sent again.
      expect(f.phone.getCustodyRecords()).toHaveLength(0);
      expect(f.main.getCustodyRecords()).toHaveLength(1);
    }, 40_000);
  });

  describe("who may text, and connectors that aren't text routes", () => {
    it("P25: a text from a handle no person is registered with on the text route is refused as sender_not_bound and lands nowhere", async () => {
      const f = await setupPat();
      const before = rowCount(f);
      // Failure: a row naming anyone, or the words admitted as a fabricated person.
      const unbound = await sendText(f, { eventId: "evt-p25", text: "yes", handle: "unknown-sender" });
      expect(unbound).toMatchObject({ status: 403, body: { error: "sender_not_bound" } });
      // The fix is the text route's own secondary binding. Failure: `human add … :primary:`, which rewrites the person.
      expectTextRouteBindingFix(String(unbound.body.message), "unknown-sender");
      // Pat's primary-channel handle isn't a sender on the text route either: handles are scoped to their connector.
      expect(await sendText(f, { eventId: "evt-p25-scoped", text: "yes", handle: PAT_MAIN_HANDLE })).toMatchObject({ status: 403, body: { error: "sender_not_bound" } });
      expect(rowCount(f)).toBe(before);
    });

    it("a removed route, or a route file that no longer reads, still takes the person's replies to the texts they were sent", async () => {
      const f = await setupPat();
      const first = await askPat(f, { summary: "Approve the release now?", alert: true });
      const second = await askPat(f, { summary: "Roll back the canary?", alert: true });
      await deliver(f, 2);
      const c1 = textOf(f, first.qitemId).code;
      const c2 = textOf(f, second.qitemId).code;

      // The person removes the route, then answers a text they already have. Failure: a 400 for the missing replyRef,
      // which sending it again can't change, so the answer is lost for good.
      expect(setTextRoute(PAT, "text-route", "none", OPENRIG_HOME).ok).toBe(true);
      expect(await sendText(f, { eventId: "evt-removed", text: `${c1} yes` })).toMatchObject({ status: 200, body: { ok: true, qitemId: first.qitemId, verb: "answer" } });
      expect(answerWords(f, first.qitemId)).toBe("yes");

      // The route file stops reading (a bad hand edit). Failure: the same 400, for words and for an exact reply.
      writeFileSync(textRoutesPath(OPENRIG_HOME), "version: [not, a, route, file\n");
      expect(await sendText(f, { eventId: "evt-broken-words", text: "call me when it's done" }))
        .toMatchObject({ status: 200, body: { ok: true, landed: "uncorrelated", destination: ASKER } });
      expect(await sendText(f, { eventId: "evt-broken", text: `${c2} no` })).toMatchObject({ status: 200, body: { ok: true, qitemId: second.qitemId, verb: "answer" } });
      expect(answerWords(f, second.qitemId)).toBe("no");
      // Still only a registered person's own: a handle nobody is bound to on the connector is no sender.
      expect(await sendText(f, { eventId: "evt-broken-other", text: `${c2} yes`, handle: "unknown-sender" })).toMatchObject({ status: 403, body: { error: "sender_not_bound" } });
    }, 30_000);

    it("a 503 while the reply's question is looked up passes through and lands nothing; the same event answers once the store reads", async () => {
      const f = await setupPat();
      const ask = await askPat(f, { summary: "Approve the release now?", alert: true });
      await deliver(f, 1);
      const { code } = textOf(f, ask.qitemId);
      const busy = vi.spyOn(f.queueRepo, "findRelayOwnerNotificationReceiptByReplyRef").mockImplementation(() => { throw new Error("database is locked"); });
      const failed = await sendText(f, { eventId: "evt-busy", text: `${code} yes` });
      busy.mockRestore();
      // Failure: 200 { landed: "stale" }, which the bridge takes as done, so the exact answer is kept for ever as words.
      expect(failed).toMatchObject({ status: 503, body: { error: "queue_store_unavailable" } });
      expect(landedRows(f)).toHaveLength(0);
      expect(f.queueRepo.getById(ask.qitemId)?.state).toBe("pending");
      // The bridge sends it again (it retries a 503): it answers, once.
      expect(await sendText(f, { eventId: "evt-busy", text: `${code} yes` })).toMatchObject({ status: 200, body: { ok: true, qitemId: ask.qitemId, verb: "answer" } });
      expect(answerWords(f, ask.qitemId)).toBe("yes");
      expect(landedRows(f)).toHaveLength(0);
    });

    it("a connector that is nobody's text route still requires a replyRef: 400 invalid_envelope, as before", async () => {
      const f = await setupPat();
      const before = rowCount(f);
      // Failure: the primary relay accepting replies without a replyRef (today's contract relaxed for every bridge).
      expect(await sendText(f, { eventId: "evt-no-ref", text: "yes", handle: PAT_MAIN_HANDLE }, TOKENS.mainIn))
        .toMatchObject({ status: 400, body: { error: "invalid_envelope", message: "replyRef must be a non-empty string" } });
      expect(rowCount(f)).toBe(before);
    });
  });
});

// ── P21 at the write-contract level ──
//
// Why not through the relay: a seat's own permission prompt (a native ask) is created by the seat's PermissionRequest hook
// on the activity route, for a registered runner seat with a live occupant generation, and read back by that hook. The
// relay-integration daemon above has no such seat (fake terminals, no kernel), so this drives the same route, queue and
// write contract in process, as native-permission-answer.test.ts does, and calls the write contract exactly as the relay
// does for a text reply (identityProvenance gateway:text:v1, the ask's revision, after-question words). That the relay
// passes gateway:text:v1 for a text reply is checked through the real daemon in P6 above (the audit entry).
// The words here are a bare "yes": the rule must hold however the relay passes the person's words on.

const requireCjs = createRequire(import.meta.url);
const activityRelay = requireCjs("../assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs") as {
  claudeToolCallFingerprint: (sessionId: string, agentId: string | null, tool: string, input: unknown) => string | null };
const permissionHook = requireCjs("../assets/plugins/openrig-core/hooks/scripts/permission-answer.cjs") as { WINDOW_SECONDS: number };

describe("P21: words that came by text never take a permission prompt's plain-yes shortcut (write contract level)", () => {
  const PERSON = "pat@external", SEAT = "dev-impl@perm-rig", DECIDER = "lead@perm-rig", INSTALL = "install-token";
  const CONVERSATION = "claude-session-1";
  const COMMAND = { command: "git push origin docs", description: "Push the docs branch" };
  const NATIVE_OPTIONS = [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }];
  const cleanups: Array<() => void> = [];
  afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

  /** `decider`: the receiving agent that judges a person's words, or null when none is ready. */
  function permissionFixture(decider: string | null) {
    const people = { ok: true as const, entities: [{ entityId: "pat", class: "human" as const, displayName: "Pat", address: PERSON,
      connectorBindings: [{ kind: "slack" as const, connectorRef: "primary", secretsRef: "unused", role: "primary" as const, handle: "UPAT" }],
      prefs: { deliveryClass: "A" as const } }] };
    const db = createAllMigrationsTestDb();
    cleanups.push(() => db.close());
    const bus = new EventBus(db);
    const rigs = new RigRepository(db);
    const rig = rigs.createRig("perm-rig");
    const node = rigs.addNode(rig.id, "dev.impl", { runtime: "claude-code" });
    const sessions = new SessionRegistry(db);
    const session = sessions.registerSession(node.id, SEAT);
    sessions.updateStatus(session.id, "running");
    const queueRepo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => people,
      transport: { send: async () => ({ ok: true, verified: true, sent: true }) },
      permissionDecider: () => (decider ? { session: decider } : null) });
    queueRepo.attachOutbox(new OutboxHandler(db));
    const contract = new MissionControlWriteContract({ db, eventBus: bus, queueRepo, actionLog: new MissionControlActionLog(db) });
    const store = new AgentActivityStore({ db, eventBus: bus,
      resolveOccupantGeneration: (id) => sessions.currentOccupantTenure(id)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (id, generation) => sessions.isOccupantGenerationRegistered(id, generation) });
    const stream = new StreamStore(db, bus);
    db.prepare("UPDATE nodes SET permissions_to = ? WHERE id = ?").run(PERSON, node.id);
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("agentActivityStore" as never, store as never);
      c.set("activityHookToken" as never, INSTALL as never);
      c.set("sessionRegistry" as never, sessions as never);
      c.set("eventBus" as never, bus as never);
      c.set("queueRepo" as never, queueRepo as never);
      c.set("rigRepo" as never, rigs as never);
      c.set("missionControlWriteContract" as never, contract as never);
      c.set("streamStore" as never, stream as never);
      await next();
    });
    app.route("/api/activity", activityRoutes);
    app.route("/api/mission-control", missionControlRoutes());
    const auth = { authorization: `Bearer ${INSTALL}`, "Content-Type": "application/json" };
    const json = async (response: Response) => ({ status: response.status, body: (await response.json()) as Record<string, unknown> });
    let invocations = 0;
    /** The seat's Claude Code PermissionRequest hook submits its prompt, as permission-answer.cjs does. */
    const submit = async (): Promise<string> => {
      const invocation = `invocation-${++invocations}`;
      const submitted = await json(await app.request("/api/activity/permission-requests", { method: "POST", headers: auth, body: JSON.stringify({
        sessionName: SEAT, nodeId: node.id, generation: sessions.currentOccupantTenure(node.id)!.generationUuid, runtime: "claude-code",
        nativeHook: "claude-code", nativeRef: CONVERSATION, turnId: invocation, requestId: invocation, holdSeconds: permissionHook.WINDOW_SECONDS,
        action: { tool: "Bash", input: COMMAND, agent: null, callFingerprint: activityRelay.claudeToolCallFingerprint(CONVERSATION, null, "Bash", COMMAND) },
        toolCall: { title: "Bash", kind: "Bash" }, options: NATIVE_OPTIONS, occurredAt: new Date().toISOString() }) }));
      expect(submitted.status).toBeLessThan(300);
      return String(submitted.body.askId);
    };
    /** What the seat's hook reads back: pending, or answered with an option. */
    const read = async (askId: string) => json(await app.request(`/api/activity/permission-requests/${askId}?waitSeconds=0`, { headers: auth }));
    /** The relay's act for a reply, as relay-inbound.ts builds it. */
    const relayAnswer = (askId: string, identityProvenance: string, decision: string) => contract.act({
      verb: "answer", qitemId: askId, actorSession: PERSON, identityProvenance, decision,
      expectedRevision: queueRepo.decisionRevision(queueRepo.getById(askId)!),
      auditNotes: { connectorRef: "phone-text", eventId: `evt-${askId}`, senderHandle: "pat-phone", ordering: "after-question" } });
    /** The person types an answer in Steering. */
    const answerInSteering = async (askId: string, decision: string) => json(await app.request("/api/mission-control/action", { method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": PERSON },
      body: JSON.stringify({ verb: "answer", qitemId: askId, actorSession: PERSON, decision }) }));
    const rowsTo = (destination: string) => (db.prepare("SELECT COUNT(*) AS n FROM queue_items WHERE destination_session = ?").get(destination) as { n: number }).n;
    return { queueRepo, submit, read, relayAnswer, answerInSteering, rowsTo };
  }

  it("a plain yes by text goes to the receiving agent to judge; the prompt stays open and nothing is permitted", async () => {
    const f = permissionFixture(DECIDER);
    const askId = await f.submit();
    await f.relayAnswer(askId, TEXT_PROVENANCE, "yes");
    // Failure: the seat's hook reading "answered, allow" (a text approved a permission prompt by itself; design 7, req. 12).
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    expect(f.rowsTo(DECIDER)).toBe(1);
    // The person's words are kept on the ask, as theirs.
    expect(f.queueRepo.getById(askId)!.humanAnswers).toMatchObject({ permission: { kind: "typed-reply", text: "yes" } });
  });

  it("with no receiving agent ready, a plain yes by text is kept on the ask and the prompt stays open", async () => {
    const f = permissionFixture(null);
    const askId = await f.submit();
    await f.relayAnswer(askId, TEXT_PROVENANCE, "yes");
    // Failure: the ask closed as the person's allow because no agent could take the words (design choice 5: keep them).
    expect((await f.read(askId)).body).toMatchObject({ state: "pending" });
    expect(f.queueRepo.getById(askId)).toMatchObject({ state: "pending", humanAnswers: { permission: { kind: "typed-reply", text: "yes" } } });
    expect(f.rowsTo(DECIDER)).toBe(0);
  });

  it("control: a plain yes typed in Steering, or a relay reply marked after-question, is still the person's own allow; a relay reply with uncertain ordering goes to the agent", async () => {
    const f = permissionFixture(DECIDER);
    // Steering (and Slack) keep today's slice-15 rule. Failure: this rule changed for channels other than text.
    const steering = await f.submit();
    expect(await f.answerInSteering(steering, "yes")).toMatchObject({ status: 200 });
    expect((await f.read(steering)).body).toMatchObject({ state: "answered", optionId: "allow", native: { answeredAs: "person" } });
    // Today's relay path, as the design's source reading has it (section 4): a bare yes marked after-question takes the
    // plain-yes path, so a text reply needs the rule above. This confirms that reading by test.
    const relayed = await f.submit();
    await f.relayAnswer(relayed, "transport:v1", "yes");
    expect((await f.read(relayed)).body).toMatchObject({ state: "answered", optionId: "allow", native: { answeredAs: "person" } });
    // A relay reply whose ordering is uncertain carries the relay's suffix, so it is words for the agent.
    const uncertain = await f.submit();
    await f.relayAnswer(uncertain, "transport:v1", `yes${UNCERTAIN_SUFFIX}`);
    expect((await f.read(uncertain)).body).toMatchObject({ state: "pending" });
    expect(f.rowsTo(DECIDER)).toBe(1);
  });
});
