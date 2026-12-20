// An agent's Terminal tab said "<name>'s terminal isn't available here." for ~4 s, then drew the terminal. The
// tab now says it's connecting until the host answers, and the answer (the live screen and the socket address) is always read fresh,
// never the read cache's earlier copy.
import test from "node:test";
import assert from "node:assert/strict";
import { terminal, TERM_DOWN } from "../web/places/agents/index.mjs";
import { fakeEl } from "./browser/tpl-string.mjs";

test("the Terminal tab says it's connecting until the host answers, and reads the terminal fresh", async () => {
  const el = fakeEl(), calls = [];
  let answer; const pending = new Promise((ok) => { answer = ok; });
  const ctx = { api: (path, init) => { calls.push({ path, init }); return pending; }, store: { get: (_k, d) => d, set() {} } };
  const a = { id: "operator-agent@kernel", name: "operator-agent" };
  const done = terminal(el, a, ctx, new AbortController().signal);
  await Promise.resolve();
  assert.match(el.innerHTML, /data-term-opening>Connecting to operator-agent's terminal…</, "connecting, not 'isn't available here'");
  assert.equal(TERM_DOWN.connecting("operator-agent"), "Connecting to operator-agent's terminal…");
  assert.deepEqual(calls.map((c) => [c.path, c.init?.fresh]), [["/api/studio/agents/operator-agent%40kernel/terminal", true]], "read fresh, never the cache's copy");
  answer({ ok: false, why: "This agent isn't running." });
  await done;
  assert.match(el.innerHTML, /operator-agent's terminal isn't available here: This agent isn't running\./, "a real refusal still says why");
});
