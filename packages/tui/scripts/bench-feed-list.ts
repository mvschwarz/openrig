import { performance } from "node:perf_hooks";
import { createHash } from "node:crypto";
import { emptySnapshot, createViewState } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { decodeInput, resolveKeyAction } from "../src/input.js";
import { parseCommand } from "../src/grammar.js";

const snap = emptySnapshot();
snap.attentionRead = {
  scope: "instance", readAt: "2026-12-14T00:00:00Z", detail: null, detailError: null, sources: [],
  items: Array.from({ length: 2000 }, (_, i) => ({
    id: `queue:${i}`, kind: i % 5 === 0 ? "update" : "action", urgency: "normal",
    summary: `Request ${i} 中文 👩🏽‍💻 e\u0301${i % 13 === 0 ? "\nsecond line " + "寛".repeat(40) : ""}`,
    scope: i % 2 === 0 ? "priority" : "instance", recipient: null, unblocks: null, project: null,
    at: new Date(Date.UTC(2026, 11, 14, 0, i)).toISOString(), source: "/api/attention",
  })),
};
const hash = createHash("sha256");
const times = new Map<string, number[]>();
const add = (label: string, start: number, record: boolean) => {
  if (!record) return;
  const values = times.get(label) ?? [];
  values.push(performance.now() - start);
  times.set(label, values);
};
for (let sample = 0; sample < 14; sample++) {
  const record = sample >= 4;
  const current = { ...snap, attentionRead: { ...snap.attentionRead! } };
  const view = createViewState({ instanceId: "benchmark", getSnapshot: () => current });
  view.dispatch({ type: "attention-view", view: "default" });
  const dimensions = { cols: sample % 2 === 0 ? 120 : 70, rows: 40, nowMs: 1797206400000 };
  function draw(coldStart?: number) {
    let screen = renderScreen(view.get(), current, dimensions);
    if (coldStart !== undefined) add("first frame", coldStart, record);
    if (view.get().contentMaxOffset !== screen.contentMaxOffset || view.get().contentTargetCount !== screen.contentTargets.length) {
      view.dispatch({ type: "layout", contentMaxOffset: screen.contentMaxOffset, contentTargetCount: screen.contentTargets.length });
      screen = renderScreen(view.get(), current, dimensions);
    }
    return screen;
  }
  let start = performance.now();
  let screen = draw(start);
  add("initial draw and layout", start, record);
  hash.update(JSON.stringify(screen));
  for (const [label, bytes] of [["page scroll", "\x1b[6~"], ["arrow", "\x1b[B"], ["arrow", "\x1b[B"], ["arrow", "\x1b[A"], ["page scroll", "\x1b[5~"]] as const) {
    start = performance.now();
    const event = decodeInput(bytes)[0]!;
    const action = event.type === "key" ? resolveKeyAction(event, view.get(), screen, screen.explorerRows.length) : null;
    if (!action) throw new Error(`No action for ${JSON.stringify(event)}`);
    view.dispatch(action);
    screen = draw();
    add(label, start, record);
    hash.update(JSON.stringify([action, screen]));
  }
  for (const query of ["/PRIORITY", "/中文", "/e\u0301", "/missing", "/"]) {
    start = performance.now();
    const action = parseCommand(query, view.get().sections);
    view.dispatch(action);
    screen = draw();
    add("filter", start, record);
    hash.update(JSON.stringify([action, screen]));
  }
}
for (const [label, values] of times) {
  values.sort((a, b) => a - b);
  console.log(label, "p50", values[Math.floor(values.length / 2)]!.toFixed(2), "p95", values[Math.ceil(values.length * .95) - 1]!.toFixed(2));
}
console.log(hash.digest("hex"));

