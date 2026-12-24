// The agent's card read "Checking Claude's sign-in on General team…" while Sign-ins, at the same moment,
// still said "Stopped working … can't work until you sign in again". Sign-ins reads the roster, then asks the host to act after the sign-in;
// the roster it drew was read before the host acted, and only its next 30 s refresh showed the checking state. Once the host says it woke
// or started an agent, Sign-ins reads again, so both pages say the same thing.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeEl, toHtml } from "./browser/tpl-string.mjs";
import place from "../web/places/accounts/index.mjs";

const IN = { box: "harbor-box", current: { claude: { signedIn: true, account: "rosa@harbor.invalid", since: "2026-12-10T17:20:00.000Z" }, codex: { signedIn: true } },
  attempts: [], accounts: { claude: [{ accountId: "claude-aaaaaaaaaaaa", label: "rosa@harbor.invalid", active: true }] } };
const lead = (about) => ({ id: "lead@team", name: "lead", state: "running", about: { signinNeeded: "claude", thisMachine: true, ...about } });

async function open({ acted }) {
  const el = fakeEl(), c = new AbortController(), posts = [];
  el.ownerDocument = { createElement: () => ({ style: {}, parentNode: null, _$litPart$: { _$AI: (v) => { el.innerHTML = toHtml(v); } } }) };
  let hostActed = false;
  const reads = () => ({ "/api/signin": IN, "/api/signin/tailscale": { state: "connected", managedHere: true, listening: true }, "/api/hosts/project-secrets": { state: "resolved", connected: true, references: [] },
    "/api/studio/place": { access: "owner" },
    // Core's error stays until the agent's next turn; the host's act after it reads as checking.
    "/api/studio/agents": { agents: [lead(hostActed ? { signinChecking: true, signinLost: false } : { signinLost: true })] } });
  const ctx = { live: () => {}, href: () => "/", go: () => {}, api: async (path, init = {}) => {
    if (init.method === "POST") { posts.push(path); if (path === "/api/studio/agents/after-sign-in" && acted) { hostActed = true; return { ok: true, relaunched: [], woke: [{ seat: "lead@team", sent: true }] }; } return { ok: true, relaunched: [], woke: [] }; }
    return reads()[path] ?? { ok: false, status: 404 }; } };
  await place.main(el, {}, ctx, c.signal);
  await new Promise((r) => setTimeout(r, 30));
  c.abort();
  const claude = el.innerHTML.split("<article").find((h) => h.includes('id="acct-claude"')) ?? "";
  return { claude, posts };
}

test("once the host has acted on the sign-in, Sign-ins reads again: no \"Stopped working\" beside the agent's own \"Checking…\"", async () => {
  const { claude, posts } = await open({ acted: true });
  assert.ok(posts.includes("/api/studio/agents/after-sign-in"), "the page asked after the sign-in");
  assert.doesNotMatch(claude, /Stopped working|stopped working/, claude.slice(0, 600));
  assert.doesNotMatch(claude, /can(&#39;|')t work until you sign in again/);
});

test("when the host acted on nothing, the page keeps what Core says (the sign-in still stopped working)", async () => {
  const { claude } = await open({ acted: false });
  assert.match(claude, /Stopped working/);
});
