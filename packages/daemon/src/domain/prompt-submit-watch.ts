import type Database from "better-sqlite3";
import type { EventBus } from "./event-bus.js";
import type { SessionRegistry } from "./session-registry.js";
import { occupantRuntimeHookRecorded } from "./agent-activity-store.js";

/** Claude's own report that it took a typed prompt, watched from just before its Enter: a fresh seat's startup prompt
 *  (#4096) and every ordinary typed message (#14) use the same watch. */
export type PromptSubmitWatch = { readonly hooked: boolean; readonly submitted: boolean; wait(ms: number): Promise<boolean>; stop(): void };

/** This seat's own UserPromptSubmit hook, as Claude reports it once it takes a prompt (an idle seat's, and a busy seat's
 *  queued message, alike on Claude Code 2.1.330). `hooked` says whether this occupant's hooks have reported at all,
 *  before or since listening began: with none, an empty input box can't be told apart this way, and keeps the reading
 *  it had. Observation only. */
export function watchPromptSubmit(deps: { db: Database.Database; eventBus: EventBus; sessionRegistry: SessionRegistry; sleep: (ms: number) => Promise<void> },
  nodeId: string, sessionName: string): PromptSubmitWatch {
  const { db, eventBus, sessionRegistry, sleep } = deps;
  const generation = sessionRegistry.currentOccupantTenure(nodeId)?.generationUuid;
  let submitted = false;
  let hooked = false;
  const stop = eventBus.subscribe((event) => {
    if (event.type !== "agent.activity" || event.activity.evidenceSource !== "runtime_hook") return;
    if (event.sessionName !== sessionName && event.nodeId !== nodeId) return;
    // Historical hooks are retained on the bus. A same-name relaunch must not use a prior occupant's report;
    // preserve legacy hooks and the same process continued by adoption, as the activity route does.
    if (generation && event.activity.generation && event.activity.generation !== generation
      && !sessionRegistry.isOccupantContinuedByAdoption(nodeId, event.activity.generation)) return;
    hooked = true;
    if (event.activity.rawEvent === "UserPromptSubmit") submitted = true;
  });
  // Consult retained hooks only when a decision needs them and no live hook has answered. A stored hook shows this
  // occupant's hooks run; it never says it took this prompt. Avoid scanning old history on the ordinary reported send.
  let checked: boolean | undefined;
  const recorded = () => !!generation && occupantRuntimeHookRecorded(db, nodeId,
    (reported) => reported === generation || sessionRegistry.isOccupantContinuedByAdoption(nodeId, reported));
  return {
    get hooked() { return hooked || (checked ??= recorded()); },
    get submitted() { return submitted; },
    async wait(ms: number) {
      for (let waited = 0; !submitted && waited < ms; waited += 100) await sleep(100);
      return submitted;
    },
    stop,
  };
}
