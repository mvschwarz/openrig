import { Hono } from "hono";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AttentionRead, AttentionItem } from "../attention-surface.js";
import type { QueueItem, QueueRepository } from "../domain/queue-repository.js";
import type { EventBus } from "../domain/event-bus.js";
import { isHumanSeatSessionRef } from "../domain/session-name.js";
import { humanAskAttention } from "../domain/human-ask-attention.js";
import { unansweredQuestions } from "@openrig/work-rules/human-questions";
import type { HealthProjectionService } from "../domain/health-detectors.js";
import type { OperatingPostureService } from "../domain/rig-mode/operating-posture.js";
import { listProjects, insideProject, namesProject, projectMission, type ProjectRead } from "../domain/workspace/project-read.js";
import { readMissionReadiness } from "../domain/proof/judgments.js";
import { WorkflowInstanceStore } from "../domain/workflow-instance-store.js";
import { WorkflowStepTrailLog } from "../domain/workflow-step-trail-log.js";
import { feedPerspective } from "../domain/feed-perspective.js";
import { resolveRegisteredHumanAddress } from "../domain/gateway/human-registry.js";
import { UNNAMED_PRIMARY_USER } from "../domain/mission-control/mission-control-write-contract.js";
import { nativeAnswerAttribution, nativeAskPastWindow, nativePermissionHook, runnerPermissionOrigin } from "../domain/runner-permissions.js";

export function attentionRoutes(): Hono {
  const app = new Hono();
  app.get("/", c => {
    const wanted = c.req.query("item");
    const result: AttentionRead = { scope: "instance", readAt: new Date().toISOString(), items: [], sources: [], detail: null, detailError: null };
    const eventBus = c.get("eventBus" as never) as EventBus | undefined;
    if (eventBus) result.watermark = eventBus.maxSeq();
    const queue = c.get("queueRepo" as never) as QueueRepository | undefined;
    const posture = c.get("operatingPosture" as never) as OperatingPostureService | undefined;
    // The Feed's perspective, whose queue it shows (`view`). With no person registered the Feed is as before.
    const view = feedPerspective(queue, c.req.query("view"));
    if (view.perspective) result.perspective = view.perspective;
    // A person registry that didn't load leaves no perspective too, as nobody registered does: it's named, so a reader that
    // must know whether an address is a person can tell "nobody is" from "couldn't say".
    let people: ReturnType<QueueRepository["humanRegistry"]> | undefined;
    try { people = queue?.humanRegistry(); } catch (e) { people = { ok: false, error: e instanceof Error ? e.message : String(e) }; }
    if (people && !people.ok && !people.noHumans) result.sources.push({ source: "person registry", state: "unavailable", detail: people.error });
    // Whether an item is in the queue this Feed shows; an item opened by id is shown in full whatever the view.
    const inView = view.inView;
    // A view naming no registered person shows nothing, so with no item opened there's nothing to read for it.
    if (view.perspective?.basis === "unknown" && !wanted) {
      result.sources.push({ source: "view", state: "available", detail: `No registered person matches view "${view.perspective.requested}", so no item is in it; no other source was read.` });
      return c.json(result);
    }
    // `kind` reads one kind of item: `action`, the queue's asks and parks (what a needs-you badge counts), or `update`.
    // Any other value, like none, reads both.
    const kind = c.req.query("kind");
    const reads = (k: AttentionItem["kind"]) => (kind !== "action" && kind !== "update") || kind === k;
    // `everyone`: an item for whoever owns this OpenRig (a team's question in the person's own conversation), in every
    // person's view rather than one person's.
    const add = (item: AttentionItem, lines: () => string[], files: () => Array<{ label: string; path: string }> = () => [], everyone = false) => {
      if (!result.items.some(i => i.id === item.id) && (everyone ? view.inAnyPersonView : inView(item.recipient))) result.items.push(item);
      if (wanted === item.id) result.detail = { item, lines: lines(), files: files() };
    };
    const unavailable = (source: string, error: unknown) => result.sources.push({ source, state: "unavailable", detail: error instanceof Error ? error.message : String(error) });
    let projects: ProjectRead[] = [];
    try {
      projects = listProjects(c).projects;
      result.sources.push({ source: "project catalog", state: "available", detail: "Exact catalog identities; unscoped requests remain instance facts." });
    } catch (e) { unavailable("project catalog", e); }
    if (kind === "action") result.sources.push({ source: "kind", state: "partial", detail: "kind=action: only the queue's asks and parks were read; open updates, proof judgments, mission outcomes and health weren't." });
    if (kind === "update") result.sources.push({ source: "kind", state: "partial", detail: "kind=update: the queue's asks and parks weren't read." });
    if (reads("action")) try {
      if (!queue) throw new Error("Queue repository unavailable");
      // `seat` (repeatable) reads only those seats' asks and parks, before the bound: a network member's room.
      const seats = c.req.queries("seat")?.filter((seat) => seat.trim() !== "");
      // The Feed shows no row's waiting view, which would be most of this read's cost. Membership is the one shared definition.
      const { current, asked, partial } = humanAskAttention(queue, seats?.length ? { seats } : {});
      const only = seats?.length ? " Only the asks and parks of the seats named by seat were read." : "";
      result.sources.push({ source: "queue", state: partial ? "partial" : "available", detail: `${partial ? "Attention query reached 1001 rows; showing at most 1000." : "Open human-addressed requests and explicit human blockers; a human-gate tier alone is insufficient."}${only}` });
      const quiet = (qitemId: string) => asked.has(qitemId) && queue.humanAskWithoutAlert(qitemId);
      // A person with no connector binding is asked on Steering and in the Feed only: nothing is posted to them in Slack.
      const people = queue.humanRegistry();
      const noConnector = (address: string | null | undefined): boolean => {
        if (!people.ok) return false;
        const person = resolveRegisteredHumanAddress(address, people.entities);
        return people.entities.some((entity) => entity.address === person && entity.connectorBindings.length === 0);
      };
      // Whether the request went to Slack: its own receipt first, then whether it was ever to be sent.
      const slackLine = (qitemId: string, unbound: boolean): string => {
        const delivery = queue.deliveryOutcomeFor(qitemId);
        if (delivery) return delivery.outcome === "posted" ? "posted (posted isn't read)" : `${delivery.outcome}: ${delivery.detail}`;
        return unbound ? "not sent: this person has no connector binding, so they're asked on Steering and in the Feed only"
          : quiet(qitemId) ? "not sent: created without --alert, and this person's Slack subscription is urgent-only" : "no receipt yet";
      };
      // Keep an opened request inspectable after its source is resolved, without
      // retaining it in the current Action required feed or inventing an inbox.
      // `answered=conversation` (Studio's History): also the team's questions in the person's own conversation that were
      // answered, newest first, each with where, by whom, when and the words (`answered`).
      const settled = c.req.query("answered") === "conversation" ? queue.listAnsweredConversationQuestions(200) : [];
      if (settled.length >= 200) result.sources.push({ source: "answered conversation questions", state: "partial", detail: "Showing the newest 200 answered questions." });
      const opened = wanted?.startsWith("queue:") ? queue.getById(wanted.slice(6)) : null;
      const detailOnly = opened && ![...current, ...settled].some(q => q.qitemId === opened.qitemId) ? opened : null;
      for (const q of [...current, ...settled, ...(detailOnly ? [detailOnly] : [])]) {
        const toPerson = isHumanSeatSessionRef(q.destinationSession) || asked.has(q.qitemId);
        // A team's question in the person's own conversation: answered here or there, the first answer settling it. One
        // parked on a person keeps that park's own card.
        const inConversation = !toPerson && q.state !== "blocked" && queue.isConversationQuestion(q);
        // A row outside this view is read no further, unless it's the one opened.
        if (!(inConversation ? view.inAnyPersonView : inView(toPerson ? q.destinationSession : q.blockedOn)) && wanted !== `queue:${q.qitemId}`) continue;
        const tags = [...new Set((q.tags ?? []).filter(t => t.startsWith("project:")).map(t => t.slice(8)))];
        const p = tags.length === 1 ? projects.find(p => namesProject(p, tags[0]) && !p.error) : undefined;
        const deps = queue.db.prepare("SELECT summary, qitem_id FROM queue_items WHERE blocked_on = ? AND state IN ('pending','in-progress','blocked') ORDER BY ts_created DESC LIMIT 101").all(q.qitemId) as Array<{ summary: string | null; qitem_id: string }>;
        const unblocks = isHumanSeatSessionRef(q.blockedOn ?? "") ? q.summary || "The blocked task (inspect the request)" : deps.length ? deps.slice(0, 100).map(d => d.summary || "An unnamed dependent task").join("; ") + (deps.length > 100 ? "; more dependents omitted" : "") : "No dependent task recorded; inspect the request for its intended outcome.";
        // A shared channel never acts: on its ask or park the person at the terminal does, as the daemon records it.
        const actorFor = (address: string) => queue.isSharedChannel(address) ? UNNAMED_PRIMARY_USER : address;
        const questions = q.humanQuestions?.length ? q.humanQuestions : null;
        const unanswered = questions ? unansweredQuestions(questions, q.humanAnswers ?? {}).length : 0;
        // Asked of a person, or of whoever owns this OpenRig in their own conversation.
        const asks = toPerson || inConversation;
        // Whoever is viewing answers it as themselves; with no one named, the person at the terminal, unattributed.
        const conversationActor = view.perspective?.viewing ?? UNNAMED_PRIMARY_USER;
        // A seat's own permission prompt, answered: whose answer it is and whose words, as the prompt's own read keeps them apart.
        const nativeAnswered = (row: QueueItem) => {
          const { answeredAs, said, reported, ended, notNotified } = nativeAnswerAttribution(queue, row);
          return { ...(answeredAs ? { answeredAs } : {}), ...(said ? { said } : {}), ...(reported ? { reported } : {}), ...(ended ? { ended } : {}),
            ...(notNotified ? { notNotified } : {}) };
        };
        // The same prompt asked of a person, answered: who closed it, when and where (a person in Studio or Steering, else an
        // agent), with whose answer it is, as the conversation's case says it.
        const personNativeAnswer = (row: QueueItem): NonNullable<AttentionItem["answered"]> | null => {
          const close = queue.closingTransition(row.qitemId, row.state);
          return close ? { place: queue.isPersonAddress(close.actorSession) ? "studio" : "elsewhere", by: close.actorSession, at: close.ts,
            words: row.resolution ?? null, ...nativeAnswered(row) } : null;
        };
        const item: AttentionItem = { id: `queue:${q.qitemId}`, kind: "action", recipient: toPerson ? q.destinationSession : inConversation ? null : q.blockedOn,
          // An ask addressed to the person is answered on this row, as them: Steering's Approve, or, for an ask with questions,
          // mission control's answer (a choice, their own words, or sending a complete set's recorded answers back), which
          // Approve would close without returning. They can also open the asker's terminal (Chat). A row parked on them is
          // resolved with their decision in words, which unparks it for its owner.
          ...(toPerson && q.state === "pending" ? { answer: { verb: questions ? "answer" as const : "approve" as const, actorSession: actorFor(q.destinationSession) } } : {}),
          ...(!asks && q.state === "blocked" && q.blockedOn && isHumanSeatSessionRef(q.blockedOn) ? { answer: { verb: "resolve" as const, actorSession: actorFor(q.blockedOn) } } : {}),
          // A conversation question is answered in the person's words, pending or claimed by the conversation's agent. A seat's
          // own permission prompt sent there takes the person's pick (or a plain yes or no) here too, while its hook still takes
          // an answer; a runner's request sent there is decided in the conversation.
          ...(inConversation && (q.state === "pending" || q.state === "in-progress")
            && (!runnerPermissionOrigin(q) || (nativePermissionHook(q) !== null && !nativeAskPastWindow(q)))
            ? { answer: { verb: "answer" as const, actorSession: conversationActor } } : {}),
          ...(inConversation ? { askedIn: "conversation" as const } : {}),
          ...(inConversation && q.state === "done" ? (() => { const a = queue.conversationAnswer(q); return a ? { answered: nativePermissionHook(q) ? { ...a, ...nativeAnswered(q) } : a } : {}; })() : {}),
          ...(toPerson && q.state === "done" && nativePermissionHook(q) ? (() => { const a = personNativeAnswer(q); return a ? { answered: a } : {}; })() : {}),
          ...(asks ? { asker: q.sourceSession } : {}),
          ...(questions ? { humanQuestions: questions, humanAnswers: q.humanAnswers ?? {} } : {}),
          // A pairing request is also decided directly on this host's settings page, opened on this request (its row).
          ...(q.evidenceRef?.startsWith("pair-request:") ? { settingsLink: { category: "instance", focus: q.qitemId, label: "Open pairing settings (Approve or Deny directly)" } } : {}),
          summary: q.summary || q.body.trim().split(/\r?\n/).find(Boolean) || "Request summary unavailable", urgency: q.priority, unblocks, at: q.tsUpdated, scope: p ? `project ${p.id}` : "instance · project unknown", project: p ? { id: p.id, root: p.root } : null, source: `/api/queue/${encodeURIComponent(q.qitemId)}`,
          revision: queue.decisionRevision(q), about: asks ? deps.slice(0, 100).map(d => d.qitem_id) : [q.qitemId],
          ...(asks && deps.length > 100 ? { aboutTruncated: true as const } : {}) };
        const unbound = noConnector(toPerson ? q.destinationSession : q.blockedOn);
        const notSent = unbound || quiet(q.qitemId);
        const route = inConversation
          ? runnerPermissionOrigin(q)
            ? nativePermissionHook(q) ? "Decision route: choose an option here, answer it in your conversation with the team, or answer at the prompt in the seat's terminal; the first answer counts."
              : "Decision route: answer it in your conversation with the team, or at the prompt in the seat's terminal; the first answer counts."
            : "Decision route: answer here in your own words, or in your conversation with the team; the first answer settles it, and the other place shows it answered."
          : unanswered
          ? `Decision route: answer its questions here, choosing an option or typing a reply${notSent ? "; it wasn't sent to Slack" : ", or in the correlated Slack message"}.`
          : questions && q.state === "pending" ? "Decision route: its questions are all answered, but the answers haven't gone back to the asker yet: send them from here."
          : notSent ? "Decision route: answer on Steering; it wasn't sent to Slack." : "Decision route: follow the correlated human request in Slack.";
        add(item, () => {
          const mode = posture?.resolve({ qitemId: q.qitemId });
          return ["Request:", q.body, ...(q.humanDetail ? ["Supplemental detail:", q.humanDetail] : []), `State: ${q.state}`, `To: ${q.destinationSession}`, `From: ${q.sourceSession}`, `Blocked on: ${q.blockedOn ?? "none"}`, `Posture: ${mode?.posture ?? "unknown"} · ${mode?.reason ?? "posture source unavailable"}`, `Evidence reference: ${q.evidenceRef ?? "none recorded"}`, `Slack: ${inConversation ? "not sent: it's in the person's own conversation" : slackLine(q.qitemId, unbound)}`, `${route} Inspect: rig queue show ${q.qitemId} --full`, "Queue history (read/delivery is not approval):", ...queue.listTransitions(q.qitemId).map(t => JSON.stringify(t))];
        }, () => {
          if (!q.evidenceRef || !path.isAbsolute(q.evidenceRef) && (!p || /^[a-z][a-z\d+.-]*:/i.test(q.evidenceRef))) return [];
          const hash = q.evidenceRef.indexOf("#"), anchor = hash < 0 ? "" : q.evidenceRef.slice(hash);
          let file = hash < 0 ? q.evidenceRef : q.evidenceRef.slice(0, hash);
          file = path.isAbsolute(file) ? file : path.resolve(p!.root, file);
          try { file = fs.realpathSync(file); } catch { /* The file reader reports the unavailable source. */ }
          return [{ label: "Request evidence", path: file + anchor }];
        }, inConversation);
        if (q === detailOnly) result.items = result.items.filter(i => i.id !== item.id);
      }
    } catch (e) { unavailable("queue", e); }
    if (reads("update")) try {
      if (!queue) throw new Error("Queue repository unavailable");
      const rows = queue.listOpenHumanUpdates({ limit: 1001 });
      result.sources.push({ source: "queue updates", state: rows.length >= 1001 ? "partial" : "available",
        detail: rows.length >= 1001 ? "Open human updates reached 1001 rows; showing at most 1000, critical then urgent first." : "Open explicit human-addressed updates, critical then urgent first; local FYIs do not require a delivery receipt or decision." });
      const current = rows.slice(0, 1000);
      const opened = wanted?.startsWith("queue-update:") ? queue.getById(wanted.slice(13)) : null;
      const detailOnly = opened?.humanIntent === "update" && isHumanSeatSessionRef(opened.destinationSession)
        && !current.some(q => q.qitemId === opened.qitemId) ? opened : null;
      for (const q of [...current, ...(detailOnly ? [detailOnly] : [])]) {
        const tags = [...new Set((q.tags ?? []).filter(t => t.startsWith("project:")).map(t => t.slice(8)))];
        const p = tags.length === 1 ? projects.find(p => namesProject(p, tags[0]) && !p.error) : undefined;
        const item: AttentionItem = { id: `queue-update:${q.qitemId}`, kind: "update", recipient: q.destinationSession,
          summary: q.summary || q.body.trim().split(/\r?\n/).find(Boolean) || "Update summary unavailable",
          urgency: q.priority, unblocks: null, at: q.tsUpdated, scope: p ? `project ${p.id}` : "instance · project unknown",
          project: p ? { id: p.id, root: p.root } : null, source: `/api/queue/${encodeURIComponent(q.qitemId)}`,
          // An open update can be dismissed where it's read; a closed one (opened by id) shows its state and offers nothing.
          ...(q.state === "pending" || q.state === "in-progress" || q.state === "blocked" ? { dismiss: { actorSession: q.destinationSession } } : {}) };
        add(item, () => ["Informational update; no action needed. Viewing is not approval or proof of delivery.",
          q.body, ...(q.humanDetail ? ["Supplemental detail:", q.humanDetail] : []),
          `State: ${q.state}`, `To: ${q.destinationSession}`, `From: ${q.sourceSession}`,
          `Evidence reference: ${q.evidenceRef ?? "none recorded"}`, `Inspect: rig queue show ${q.qitemId} --full`,
          "Queue history (read/delivery is not approval):", ...queue.listTransitions(q.qitemId).map(t => JSON.stringify(t))], () => {
          if (!q.evidenceRef || !path.isAbsolute(q.evidenceRef) && (!p || /^[a-z][a-z\d+.-]*:/i.test(q.evidenceRef))) return [];
          const hash = q.evidenceRef.indexOf("#"), anchor = hash < 0 ? "" : q.evidenceRef.slice(hash);
          let file = hash < 0 ? q.evidenceRef : q.evidenceRef.slice(0, hash);
          file = path.isAbsolute(file) ? file : path.resolve(p!.root, file);
          try { file = fs.realpathSync(file); } catch { /* The file reader reports the unavailable source. */ }
          return [{ label: "Update evidence", path: file + anchor }];
        });
        if (q === detailOnly) result.items = result.items.filter(i => i.id !== item.id);
      }
    } catch (e) { unavailable("queue updates", e); }
    for (const p of reads("update") ? projects : []) {
      const source = `proof: project ${p.id}`;
      try {
        if (p.error) throw new Error(p.error);
        insideProject(p.root, p.missionsRoot);
        const missions = fs.readdirSync(p.missionsRoot, { withFileTypes: true }).filter(d => d.isDirectory() || d.isSymbolicLink());
        result.sources.push({ source, state: missions.length > 200 ? "partial" : "available", detail: "Native outcome judgments by mission/slice; no completion inferred from queue state. At most 200 missions." });
        for (const entry of missions.slice(0, 200)) {
          try {
            const dir = projectMission(p, entry.name), mission = readMissionReadiness(dir);
            if (mission.issues.length) result.sources.push({ source: `${source}/${entry.name}`, state: "partial", detail: mission.issues.join("; ") });
            for (const slice of mission.slices) {
              const ready = slice.readiness;
              if (ready.issues.length) result.sources.push({ source: `${source}/${entry.name}/${slice.scope}`, state: "partial", detail: ready.issues.join("; ") });
              for (const proof of ready.items) {
                if (!proof.judgment) continue;
                const j = proof.judgment, scope = `${entry.name}/slices/${slice.scope}`;
                const item: AttentionItem = { id: `proof:${p.id}:${scope}:${proof.id}`, kind: "update", summary: `${proof.text} · ${proof.state}`, urgency: "outcome", unblocks: null, at: j.at, scope: `project ${p.id} · ${scope}`, project: { id: p.id, root: p.root }, source: path.resolve(dir, "slices", slice.scope, proof.source.file) };
                add(item, () => [`Current proof state: ${proof.state} · ${proof.reason}`, `Slice readiness: ${ready.state}; mission readiness: ${mission.state}. Readiness does not itself close a mission.`, `Judged by: ${j.actor} at ${j.at}`, `Reason: ${j.reason}`, `Posture: ${posture?.resolve({ projectId: p.id, missionId: entry.name }).posture ?? "unknown"}; attributed proof does not grant additional authority.`, `Evidence: ${j.evidence.map(e => `${e.ref} (sha256 ${e.sha256})`).join("; ")}`, "Judgment history:", ...ready.history.filter(h => h.itemId === proof.id).map(h => `${h.verdict} · ${h.id} · previous ${h.previous ?? "none"} · ${h.ref}`)], () => [{ label: "Outcome contract", path: item.source }, ...ready.history.filter(h => h.itemId === proof.id).map(h => ({ label: `Judgment: ${h.verdict}`, path: path.resolve(p.root, h.ref) }))]);
              }
            }
          } catch (e) { unavailable(`${source}/${entry.name}`, e); }
        }
      } catch (e) { unavailable(source, e); }
    }
    if (reads("update")) try {
      if (!queue) throw new Error("Workflow repository unavailable");
      const ids = queue.db.prepare("SELECT instance_id FROM workflow_instances WHERE lifecycle_binding_json IS NOT NULL ORDER BY created_at DESC LIMIT 201").all() as Array<{ instance_id: string }>;
      const instances = new WorkflowInstanceStore(queue.db), trails = new WorkflowStepTrailLog(queue.db);
      result.sources.push({ source: "mission outcomes", state: ids.length > 200 ? "partial" : "available", detail: "At most 200 manifest-bound workflows; attributed terminal receipts, with current workflow state. Unbound historical workflows are excluded." });
      for (const { instance_id: id } of ids.slice(0, 200)) {
        try {
          const instance = instances.getByIdOrThrow(id), binding = instance.lifecycleBinding!;
          const identity = binding.identity as { project?: string; mission?: string } | undefined;
          const p = projects.find(p => namesProject(p, identity?.project) && !p.error);
          if (!p || !identity?.mission) continue;
          const sources = binding.sources as Array<{ kind: string; path: string }> | undefined;
          const mission = projectMission(p, identity.mission);
          if (!sources?.some(s => s.kind === "project" && s.path === path.join(p.root, "project.yaml")) || !sources.some(s => s.kind === "mission" && s.path === path.join(mission, "mission.yaml"))) continue;
          const history = trails.listForInstance(id, 201), receipt = history.find(t => t.closureReason === "done" || t.closureReason === "failed");
          if (!receipt) continue;
          const item: AttentionItem = { id: `workflow:${id}`, kind: "update", summary: `${identity.mission}: ${receipt.stepId} ${receipt.closureReason} · workflow ${instance.status}`, urgency: "outcome", unblocks: null, at: receipt.closedAt, scope: `project ${p.id} · mission ${identity.mission}`, project: { id: p.id, root: p.root }, source: `/api/workflow/${encodeURIComponent(id)}/trace` };
          add(item, () => [`Current workflow state: ${instance.status}; a step receipt alone does not complete the mission.`, `Posture: ${posture?.resolve({ projectId: p.id, missionId: identity.mission }).posture ?? "unknown"}`, `Actor: ${receipt.actorSession}`, `Outcome evidence: ${JSON.stringify(receipt.closureEvidence)}`, `Workflow history${history.length > 200 ? " (partial: 200 retained entries shown)" : ""}:`, ...history.slice(0, 200).map(t => JSON.stringify(t))], () => [{ label: "Mission authority", path: path.join(mission, "mission.yaml") }]);
        } catch (e) { unavailable(`mission outcomes/${id}`, e); }
      }
    } catch (e) { unavailable("mission outcomes", e); }
    if (reads("update")) try {
      const service = c.get("healthProjection" as never) as HealthProjectionService | undefined;
      if (!service) throw new Error("Health projection unavailable");
      // Canonical episodes supply status and observation time, including retained
      // clears. No liveness stream, inferred transition or new retention store.
      const records = service.records().filter(r => r.severity !== "info" && (!r.ceremony || r.ceremony.stage === "confirmed" || r.ceremony.stage === "cleared"));
      const coverage = service.coverage();
      const unavailableSource = coverage.some(s => s.status === "unavailable");
      const partial = coverage.filter(s => s.partial);
      result.sources.push({ source: "health", state: unavailableSource ? "unavailable" : records.length > 200 || partial.length ? "partial" : "available",
        detail: ["Material canonical episodes (including retained clears), at most 200. Source retention bounds apply; absence is not proof of recovery.",
          ...partial.map(s => s.status === "unavailable" ? `${s.source}: unavailable — ${s.reason}`
            : `${s.source}: partial — evaluated ${s.evaluated} of ${s.total} ${s.unit}; ${s.omitted} omitted (limit ${s.limit}, ${s.order}).`)].join(" ") });
      for (const r of records.slice(0, 200)) {
        const projectId = "projectId" in r.scope ? r.scope.projectId : undefined;
        const p = projects.find(p => namesProject(p, projectId) && !p.error);
        const item: AttentionItem = { id: `health:${r.id}`, kind: "update", summary: `${r.summary} · ${r.status}`, urgency: r.severity, unblocks: null, at: r.lastObservedAt, scope: `instance health · ${Object.values(r.scope).join(" / ")}`, project: p ? { id: p.id, root: p.root } : null, source: `/api/health/${encodeURIComponent(r.id)}` };
        add(item, () => [`Status: ${r.status}; first observed ${r.startedAt ?? "unknown"}; last observed ${r.lastObservedAt ?? "unknown"}`, `Freshness: ${r.freshness.state}; ${r.indeterminateReason ?? ""}`, `Posture: ${r.operatingPosture?.posture ?? "unknown"} · ${r.operatingPosture?.reason ?? "not supplied by source"}`, r.explanation, r.suggestedInspection, `Threshold: ${r.threshold}`, "Canonical source and bounded evidence:", JSON.stringify(r, null, 2)]);
      }
    } catch (e) { unavailable("health", e); }
    result.items.sort((a, b) => a.kind.localeCompare(b.kind) || (a.kind === "update" ? ((b.id.startsWith("queue-update:") && b.urgency === "critical" ? 2 : b.urgency === "urgent" ? 1 : 0) - (a.id.startsWith("queue-update:") && a.urgency === "critical" ? 2 : a.urgency === "urgent" ? 1 : 0)) : 0) || (b.at ?? "").localeCompare(a.at ?? "") || a.id.localeCompare(b.id));
    if (wanted && !result.detail) result.detailError = "Selected source is unavailable or outside the current source window. Return to Attention to refresh; absence is not resolution.";
    return c.json(result);
  });
  return app;
}
