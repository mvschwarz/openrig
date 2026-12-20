// @ts-check
// The network's own settings, for Settings and a network agent's page (web/places/settings/network.mjs): Core's GET and PUT
// /api/network/settings, which read and change them through the enrolled account with that installation's key. Every value is the
// network's; none is kept here, so openrig.ai's Settings shows the same ones.
//
// The page never sees an agent's address: each connected agent goes by the opaque id the network module gave it (net.matchSeats), as
// everywhere else in Studio, and a change for one agent is turned back into its address here. An agent the module doesn't list is left
// out. Anything that isn't a good read is { available: false, why }, and the page shows nothing of the network's settings (no network)
// or says they couldn't be read.

/** Why a read gave nothing to show: Core's reasons (routes/network-settings.ts), plus Studio's own no_network. */
export const SETTINGS_REASONS = new Set(["no_network", "not_enrolled", "not_offered", "ended", "refused", "unavailable", "unexpected"]);
/** Why a change didn't take: Core's reasons, plus Studio's own not_found for an agent it can't name. */
export const WRITE_REASONS = new Set(["again", "name_taken", "bad_request", "not_found", "not_enrolled", "not_offered", "ended", "refused", "unavailable", "invalid"]);

const NETWORK = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const AGENT_ID = /^[A-Za-z0-9_-]{1,80}$/;

/** The network's Settings on openrig.ai, where the Advisor is changed: only on the enrolled site's own https address. @param {unknown} site
 *  @param {unknown} network */
export function settingsHref(site, network) {
  let u; try { u = new URL(String(site ?? "")); } catch { return ""; }
  if (u.protocol !== "https:" || u.username || u.password) return "";
  const q = new URLSearchParams();
  if (typeof network === "string" && NETWORK.test(network)) q.set("n", network);
  q.set("view", "settings");
  return `${u.origin}/account?${q}`;
}

/**
 * The read and the change, around the network module and Core. deps: net (the network module: network() and matchSeats() are used), get
 * and put (Core's GET and PUT, the host's own calls with its bearer).
 * @param {{ net: any, get: (path: string) => Promise<{ status: number, body: any }>, put: (path: string, body: any) => Promise<{ status: number, body: any }> }} deps
 */
export function createNetworkSettings({ net, get, put }) {
  /** Each agent's address by the opaque id the page knows it by, from the last read. @type {Map<string, string>} */
  const addressOf = new Map();
  /** The network this Studio shows (the binding's), so Core reads through that enrollment and never another. */
  const networkQuery = async () => {
    let id = "";
    try { const t = await net.network(); id = typeof t?.network?.id === "string" && NETWORK.test(t.network.id) ? t.network.id : ""; } catch { id = ""; }
    return id ? `?${new URLSearchParams({ network: id })}` : "";
  };
  /** The opaque id the network module gives an address, or "". @param {string} address */
  const idOf = (address) => {
    try { const r = net.matchSeats?.([address]); const id = r?.known === true ? r.ids?.[0] : null; return typeof id === "string" && AGENT_ID.test(id) ? id : ""; } catch { return ""; }
  };

  async function read() {
    const none = (/** @type {string} */ why) => ({ available: false, why: SETTINGS_REASONS.has(why) ? why : "unavailable" });
    if (!net || typeof get !== "function") return none("no_network");
    const q = await networkQuery();
    let r;
    try { r = await get(`/api/network/settings${q}`); } catch { return none("unavailable"); }
    if (r?.status === 404 && r.body?.error === "not_enrolled") return none("not_enrolled");
    if (r?.status !== 200 || !r.body || typeof r.body !== "object") return none("unavailable");
    const b = r.body;
    if (b.available !== true) return none(String(b.reason ?? ""));
    if (!Array.isArray(b.steps) || !b.steps.length) return none("unexpected");
    const agents = [];
    for (const a of Array.isArray(b.agents) ? b.agents : []) {
      const id = typeof a?.agent === "string" ? idOf(a.agent) : "";
      if (!id) continue;
      addressOf.set(id, a.agent);
      const { agent: _address, by: _by, ...rest } = a;   // never its address, nor who chose its step
      agents.push({ id, ...rest });
    }
    const account = b.account && typeof b.account === "object" ? b.account : null;
    return { available: true, network: { id: String(account?.id ?? b.network?.id ?? ""), name: String(account?.name ?? b.network?.label ?? "") },
      settingsHref: settingsHref(b.site, account?.id ?? b.network?.id), steps: b.steps, words: b.words ?? {}, rows: Array.isArray(b.rows) ? b.rows : [], agents,
      settings: b.settings ?? null };
  }

  /** One change from the page: { speeds } | { agent: <opaque id>, step } | { about } | { edition }. -> { ok, reason, message? } @param {any} change */
  async function write(change) {
    const refused = (/** @type {string} */ reason) => ({ ok: false, reason });
    if (!net || typeof put !== "function") return refused("unavailable");
    if (!change || typeof change !== "object" || Array.isArray(change)) return refused("invalid");
    const keys = Object.keys(change).sort().join(",");
    if (!["speeds", "agent,step", "about", "edition"].includes(keys)) return refused("invalid");
    let body = change;
    if (keys === "agent,step") {
      if (typeof change.agent !== "string" || !AGENT_ID.test(change.agent)) return refused("invalid");
      // The agent's address from the last read; an id it didn't have (an agent that joined since): one fresh read, never more.
      if (!addressOf.has(change.agent)) await read();
      const address = addressOf.get(change.agent);
      if (!address) return refused("not_found");
      body = { agent: address, step: change.step };
    }
    let r;
    try { r = await put(`/api/network/settings${await networkQuery()}`, body); } catch { return refused("unavailable"); }
    if (r?.status === 400 && r.body?.error === "invalid_settings") return refused("invalid");
    if (r?.status !== 200 || typeof r.body?.ok !== "boolean") return refused("unavailable");
    if (r.body.ok) return { ok: true, reason: null };
    const message = typeof r.body.message === "string" && r.body.message ? r.body.message.slice(0, 600) : "";
    return { ok: false, reason: WRITE_REASONS.has(r.body.reason) ? r.body.reason : "unavailable", ...(message ? { message } : {}) };
  }

  return { read, write };
}
