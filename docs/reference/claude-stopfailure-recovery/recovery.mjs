import { createHash } from "node:crypto";
import { open, readFile, rename, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const segment = encodeURIComponent;
const ROUTINE_WAKE = "Continue the original work from its last verified step. Check what already landed before retrying any action.";

export function recoveryId(eventLogId, event) {
  const identity = JSON.stringify([eventLogId, event.rigId, event.nodeId, event.activity.generation, event.seq]);
  return `qitem-stopfailure-${createHash("sha256").update(identity).digest("hex").slice(0, 24)}`;
}

export async function* readEvents(response) {
  if (!response.ok || !response.body) throw new Error(`Event stream returned HTTP ${response.status}`);
  let buffered = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffered += chunk;
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(buffered))) {
      const frame = buffered.slice(0, boundary.index);
      buffered = buffered.slice(boundary.index + boundary[0].length);
      const data = frame.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      if (data) yield JSON.parse(data);
    }
  }
}

export function recoverFailure(config, checkpoint, { request, save, report = console.log }) {
  const rowPath = id => `/api/queue/${segment(id)}`;
  const readSeat = async (seat, event) => {
    const { ok, status, body } = await request(`/api/rigs/${segment(config.rigId)}/nodes/${segment(seat.logicalId)}`);
    if (status === 404 && body?.error === `Node "${seat.logicalId}" not found in rig "${config.rigId}". Check node IDs with: rig ps --nodes`) return null;
    if (!ok) throw new Error(`Seat detail for ${seat.logicalId} returned HTTP ${status}`);
    if (typeof body?.nodeId !== "string") throw new Error(`Seat detail for ${seat.logicalId} has no node identity`);
    return body.nodeId === event.nodeId && body.canonicalSessionName === event.sessionName ? body : null;
  };
  const live = seat => seat?.runtime === "claude-code" && seat?.attachmentType === "tmux" && seat.sessionStatus === "running"
    && seat.lifecycleState === "running" && !seat.intentionallyStopped && !seat.stopRequested;
  const current = (seat, event) => {
    const hook = seat?.latestHookActivity === undefined ? seat?.agentActivity : seat.latestHookActivity;
    return hook?.eventSeq === event.seq && hook.generation === event.activity.generation
      && hook.generationProvenance === "resolved" && hook.stale === false;
  };
  const note = async (id, transitionNote) => {
    const response = await request(`${rowPath(id)}/update`, { transitionNote });
    if (!response.ok) throw new Error(`Queue note for ${id} returned HTTP ${response.status}`);
  };
  const advance = async event => {
    checkpoint.cursor = event.seq;
    await save(checkpoint);
  };
  const readExisting = async (id, owner) => {
    const found = await request(rowPath(id));
    if (found.status === 404 && found.body?.error === "qitem_not_found") return false;
    if (!found.ok || found.body?.qitemId !== id || found.body.sourceSession !== config.senderSession
      || found.body.destinationSession !== owner) throw new Error(`Could not confirm the owner of ${id}`);
    const trail = await request(`${rowPath(id)}/transitions`);
    if (!trail.ok || !Array.isArray(trail.body)) throw new Error(`Could not confirm the transition history of ${id}`);
    return true;
  };

  return async event => {
    if (!Number.isSafeInteger(event?.seq) || event.seq <= 0) throw new Error("The event stream gave no usable sequence");
    if (event.seq <= checkpoint.cursor) return;
    if (event.type !== "agent.activity" || event.rigId !== config.rigId || event.runtime !== "claude-code"
      || !Object.hasOwn(config.seats, event.sessionName) || typeof event.nodeId !== "string") return;
    const { activity, sessionName } = event;
    if (!activity || typeof activity.generation !== "string" || !activity.generation || activity.hookAgentId != null) return;
    const seat = config.seats[sessionName];
    const previous = checkpoint.attempts[sessionName];
    if (activity.rawEvent === "Stop" && previous?.generation === activity.generation && previous.confirmed
      && event.seq > previous.eventSeq && !previous.completionObserved) {
      if (!config.wake) return advance(event);
      if (current(await readSeat(seat, event), event)) {
        await note(previous.id, `Observed Claude Stop at accepted event ${event.seq} after the confirmed wake. Verify the original task's artifact or other outcome before closing.`);
        previous.completionObserved = true;
      }
      return advance(event);
    }
    if (activity.rawEvent !== "StopFailure" || activity.rawSubtype !== "server_error") return;

    const id = recoveryId(config.eventLogId, event);
    if (await readExisting(id, seat.recoveryOwner)) {
      report(`${id} already recorded. No second wake.`);
      return advance(event);
    }
    const before = await readSeat(seat, event);
    if (!live(before) || !current(before, event)) return advance(event);
    const repeat = previous?.generation === activity.generation;
    const offered = !repeat && !before.needsAttention && !before.arbitratedNeedsInput && !before.terminalActive;
    if (!config.wake) {
      report(`${id} ${offered ? "eligible for preflight" : "requires its recovery owner"}`);
      return advance(event);
    }

    const row = await request("/api/queue/create", {
      qitemId: id, sourceSession: config.senderSession, destinationSession: seat.recoveryOwner, nudge: !offered,
      tags: ["claude-stopfailure-recovery"], summary: `Verify recovery of ${sessionName} after a Claude server error`,
      body: `Accepted event ${event.seq} for occupant ${activity.generation}. ${repeat ? "A wake was already spent for this occupant." : offered
        ? "One conditional wake may have been attempted. Read this row and the exact sender outbox receipt before taking action."
        : "The seat has unresolved input or activity. Inspect it before taking action."} Verify the work's effect before closing. Any restart is an operator decision.`,
    }).catch(() => null);
    if (!row?.ok) {
      if (!await readExisting(id, seat.recoveryOwner)) throw new Error(`Queue create for ${id} is unconfirmed`);
      return advance(event);
    }
    if (row.body?.qitemId !== id || row.body?.sourceSession !== config.senderSession
      || row.body?.destinationSession !== seat.recoveryOwner) throw new Error(`Queue create did not confirm ${id}`);
    if (!row.created) {
      if (!await readExisting(id, seat.recoveryOwner)) throw new Error(`Queue create did not confirm a new row for ${id}`);
      return advance(event);
    }
    if (!offered) return advance(event);

    const [record, capture, status] = await Promise.all([
      request(`/api/sessions/${segment(sessionName)}/generation-record`),
      request("/api/transport/capture", { session: sessionName, lines: 1, inputBox: true }),
      request(`/api/seat/status/${segment(sessionName)}`),
    ]);
    const latest = await readSeat(seat, event);
    if (!record.ok || record.body?.runtime !== "claude-code" || typeof record.body.sessionId !== "string"
      || !capture.ok || capture.body?.inputBox?.status !== "empty" || capture.body.inputBox.confidence !== "high"
      || !status.ok || status.body?.inputRoute !== "typed" || status.body?.typingGuard?.effectiveMode !== "draft-aware"
      || status.body.typingGuard.pending !== false
      || !live(latest) || !current(latest, event)
      || latest.needsAttention || latest.arbitratedNeedsInput || latest.terminalActive) {
      await note(id, "No wake was sent. The conversation, empty composer or current failed turn could not be verified together.");
      return advance(event);
    }

    const attempt = { id, generation: activity.generation, eventSeq: event.seq, confirmed: false };
    checkpoint.attempts[sessionName] = attempt;
    await save(checkpoint);
    const reply = await request("/api/transport/send-expected", {
      deliveryId: id, session: sessionName, text: ROUTINE_WAKE, verify: true,
      expectedIdentity: { sessionName, nodeId: event.nodeId, runtime: "claude-code", nativeId: record.body.sessionId },
      expectedActivity: { eventSeq: event.seq, occupantGeneration: activity.generation },
    }).catch(() => null);
    const result = reply?.body;
    if (result?.reason === "expected_activity_superseded" && result.inputPhase === "not_reached") {
      delete checkpoint.attempts[sessionName];
      await save(checkpoint);
      await note(id, "A newer event superseded this failed turn before any input was written. No recovery was asserted. A newer failure can receive its own wake.");
      return advance(event);
    }
    attempt.confirmed = reply?.ok === true && result?.activityCondition === "matched" && result?.submission === "reported";
    const disposition = attempt.confirmed ? "The original Claude conversation confirmed taking the wake. Useful progress still needs verification."
      : result?.inputPhase === "not_reached" || result?.outcome === "retained" ? "No input was written. This wake will not be attempted again."
        : "Wake submission is unconfirmed. The composer may contain the paste. Inspect it and the outbox receipt before acting.";
    await note(id, disposition);
    await advance(event);
  };
}

async function run(file) {
  const config = JSON.parse(await readFile(file, "utf8"));
  const origin = new URL(config.daemonOrigin);
  if (!(["http:", "https:"].includes(origin.protocol) && ["127.0.0.1", "[::1]"].includes(origin.hostname))
    || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash
    || typeof config.eventLogId !== "string" || !config.eventLogId || typeof config.rigId !== "string" || !config.rigId
    || typeof config.senderSession !== "string" || !config.senderSession || !config.seats || Array.isArray(config.seats)
    || typeof config.seats !== "object" || !Object.values(config.seats).every(seat => seat && typeof seat.logicalId === "string"
      && seat.logicalId && typeof seat.recoveryOwner === "string" && seat.recoveryOwner)
    || typeof config.checkpoint !== "string" || !config.checkpoint || typeof config.wake !== "boolean"
    || !Number.isSafeInteger(config.requestTimeoutMs) || config.requestTimeoutMs <= 0
    || !Number.isSafeInteger(config.startAfter) || config.startAfter < 0) throw new Error("Check the recipe configuration and its loopback daemon URL");
  const headers = { "X-OpenRig-Session": config.senderSession };
  if (config.bearerFile) headers.Authorization = `Bearer ${(await readFile(config.bearerFile, "utf8")).trim()}`;
  const request = async (path, body) => {
    const response = await fetch(new URL(path, origin), {
      headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      redirect: "error", signal: AbortSignal.timeout(config.requestTimeoutMs),
    });
    return { ok: response.ok, status: response.status, body: await response.json(), created: response.headers.get("X-OpenRig-Queue-Created") === "1" };
  };
  const lockPath = `${config.checkpoint}.lock`;
  const lock = await open(lockPath, "wx", 0o600);
  try {
    const checkpoint = await readFile(config.checkpoint, "utf8").then(JSON.parse, error => {
      if (error.code !== "ENOENT") throw error;
      return { eventLogId: config.eventLogId, cursor: config.startAfter, attempts: Object.create(null) };
    });
    if (checkpoint.eventLogId !== config.eventLogId || !Number.isSafeInteger(checkpoint.cursor) || checkpoint.cursor < 0
      || !checkpoint.attempts || typeof checkpoint.attempts !== "object") throw new Error("Checkpoint does not match this event log");
    const save = async state => {
      const temporary = `${config.checkpoint}.new`;
      const output = await open(temporary, "w", 0o600);
      try { await output.writeFile(JSON.stringify(state)); await output.sync(); } finally { await output.close(); }
      await rename(temporary, config.checkpoint);
      const directory = await open(dirname(config.checkpoint), "r");
      try { await directory.sync(); } finally { await directory.close(); }
    };
    const handle = recoverFailure(config, checkpoint, { request, save });
    const feed = await fetch(new URL(`/api/events?rigId=${segment(config.rigId)}`, origin), {
      headers: { ...headers, "Last-Event-ID": String(checkpoint.cursor) }, redirect: "error",
    });
    let previous = checkpoint.cursor;
    for await (const event of readEvents(feed)) {
      if (event.seq < previous) throw new Error("The event sequence moved backwards. Verify the event log before resuming.");
      previous = event.seq;
      await handle(event);
    }
    throw new Error("Event stream ended. Resume with the same checkpoint.");
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (!process.argv[2] || ["-h", "--help"].includes(process.argv[2])) console.log("Usage: node recovery.mjs CONFIG.json");
  else await run(process.argv[2]);
}
