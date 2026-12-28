// @ts-check
// OpenRig UI kit: reaching a person's own computer's Studio (1.16.0; 'not-allowed' 1.17.0) (moved here from Studio's shell unchanged, so Studio and openrig.ai share
// one check). From this browser, which of a computer's reported Studio addresses answers AS THAT COMPUTER, and the words for each outcome.
// Pure enough to run in node: fetch, the permissions API, the page's protocol and what its CSP lets it fetch are passed in.
//
// Each address's /.openrig/reach is read in parallel, about 1.5 s for all of them. An answer proves it's THIS computer only when its ids hold
// sha256 of the machine's id (on the laptop, http://localhost:9440 is the laptop's own Studio, not the desktop picked). The first address in
// the reported order (tailnet, lan, localhost) that proves it wins.

// The row words, the right-hand label after "<rig> · ".
export const NOT_REACHABLE = "your computer · not reachable from here";
/** The panel under a row that isn't reachable; the addresses line follows it, each copyable. @param {string} rig */
export const notReachablePanel = (rig) => `${rig}'s Studio isn't reachable from this device. Open it on that computer, or connect this device to the same tailnet.`;
export const ADDRESSES_LINE = "Its addresses:";
export const BLOCKED = "your computer · blocked by this browser";
export const BLOCKED_PANEL = "This browser is stopping this site from reaching your computer. In the browser's settings for this site, allow local network access, then try again.";
export const TRY_AGAIN = "Try again";
// A LAN http address an https page can't check in this browser: clicking opens it in a new tab, no warning words (it may well work).
export const OPEN_TO_CHECK = "your computer · open it to check";
// Not allowed yet (1.17.0): the check failed while this browser's local network permission still reads "prompt" (the person dismissed
// the browser's question, or it never showed). The row keeps OPEN_TO_CHECK; the panel says this, with Try again (the browser asks again).
export const NOT_ALLOWED_PANEL = "This browser hasn't been allowed to reach devices on your network. If you're on that computer, choose Try again and allow it when your browser asks.";
// An older Core, no addresses reported: the row reads "<rig> · your computer" and its panel says this.
export const OLDER_CORE = "Open Studio on that computer. Newer versions of OpenRig let you open it from here.";
// Only on that computer (1.33.0): a Studio that reports only localhost (its default, unless it's given tailnet or LAN origins) opens only
// from a browser on that same computer. Opening it there stays one press (the check proves it's that computer); these say where it works,
// and, when the check doesn't prove it, why it didn't open. @param {string} rig
export const localOnlyWords = (rig) => ({
  works: `This works on ${rig} itself. To open it from another computer, add ${rig} to your tailnet.`,
  failed: `${rig}'s Studio didn't open from this browser. It opens only on ${rig} itself.`,
  tailnet: `To open it from another computer, add ${rig} to your tailnet.`,
  title: `Works on ${rig} itself.`,
});

/** @typedef {{ url: string, kind: "tailnet" | "lan" | "localhost" }} Address */
/** @typedef {{ query: (d: { name: any }) => Promise<{ state: string }> }} Permissions */
/** @typedef {{ state: "reachable", url: string } | { state: "unreachable" } | { state: "local-only" } | { state: "blocked" } | { state: "not-allowed" } | { state: "open-to-check", url: string } | { state: "older" }} Reach */

/** Whether a computer reported only localhost addresses (none on a tailnet or LAN): a browser elsewhere can't reach its Studio. @param {Address[] | null | undefined} addresses */
export const isLocalOnly = (addresses) => Array.isArray(addresses) && addresses.length > 0 && addresses.every((a) => a?.kind === "localhost");

// The browser's local network permission, by the names Chrome has used: one "local-network-access" (Chrome 142), then split into
// "local-network" and "loopback-network". The first name this browser knows answers; none known: no Local Network Access here.
const NAMES = { loopback: ["loopback-network", "local-network-access"], local: ["local-network", "local-network-access"] };
/** @param {Permissions | null | undefined} permissions @param {"loopback" | "local"} space
 *  @returns {Promise<"granted" | "denied" | "prompt" | "unsupported">} */
export async function localNetworkPermission(permissions, space) {
  if (!permissions?.query) return "unsupported";
  for (const name of NAMES[space]) {
    try { const s = (await permissions.query({ name })).state; return s === "granted" || s === "denied" ? s : "prompt"; } catch { /* not a name this browser knows */ }
  }
  return "unsupported";
}
const spaceOf = (/** @type {Address} */ a) => (a.kind === "localhost" ? "loopback" : "local");

/**
 * Check quietly when a list opens only if this site already has local network access (a permission prompt nobody asked
 * for reads as suspicious); otherwise the row is plain and the check runs on its click. Both spaces must be granted, so no check can prompt.
 * @param {Permissions | null | undefined} permissions @returns {Promise<boolean>}
 */
export async function shouldCheckQuietly(permissions) {
  const [loopback, local] = await Promise.all([localNetworkPermission(permissions, "loopback"), localNetworkPermission(permissions, "local")]);
  return loopback === "granted" && local === "granted";
}

/** sha256 hex, by the page's Web Crypto (secure contexts only); null where there is none. @param {string} text @returns {Promise<string | null>} */
async function sha256(text) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const d = new Uint8Array(await subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Whether Studio's page may fetch this address at all: its CSP's connect-src (server/host.mjs) admits https tailnet names and http
 * loopback by name, and nothing broader. A hosted page's address rule may accept more (an http LAN address, an https tailnet IP, 127.0.0.2, [::1]);
 * the browser refuses those before they leave, so they're the person's to open, never "not reachable". Another page passes its own rule
 * as reachState's mayFetch (openrig.ai's pages set no connect-src).
 * @param {Address} a
 */
export function studioMayFetch(a) {
  try {
    const u = new URL(a.url);
    return u.protocol === "https:" ? u.hostname.endsWith(".ts.net") : u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
  } catch { return false; }
}

/**
 * Where this browser can open a person's computer's Studio.
 * @param {Address[] | null | undefined} addresses the machine's addresses as the switcher gives them (null: never reported, an older Core)
 * @param {{ id: string, fetchImpl?: typeof fetch, permissions?: Permissions | null, timeoutMs?: number, protocol?: string,
 *   digest?: (text: string) => Promise<string | null>, mayFetch?: (a: Address) => boolean }} o
 * @returns {Promise<Reach>}
 */
export async function reachState(addresses, { id, fetchImpl = globalThis.fetch?.bind(globalThis), permissions = globalThis.navigator?.permissions ?? null, timeoutMs = 1500,
  protocol = globalThis.location?.protocol ?? "https:", digest = sha256, mayFetch = studioMayFetch }) {
  if (addresses == null) return { state: "older" };
  const list = (Array.isArray(addresses) ? addresses : []).filter((a) => a && typeof a.url === "string" && ["tailnet", "lan", "localhost"].includes(a.kind));
  if (!list.length) return { state: "unreachable" };
  const perm = { loopback: await localNetworkPermission(permissions, "loopback"), local: await localNetworkPermission(permissions, "local") };
  // A LAN address over plain http, from an https page, in a browser without Local Network Access (Firefox, Safari): mixed content, so the
  // browser stops the check before it leaves. It may well open, so it's offered as a link, never called unreachable.
  // So is any address this page's CSP doesn't let it fetch (studioMayFetch).
  const uncheckable = (/** @type {Address} */ a) => !mayFetch(a) || (a.kind === "lan" && protocol === "https:" && a.url.startsWith("http:") && perm.local === "unsupported");
  const want = await digest(String(id ?? "")).catch(() => null);
  // No Web Crypto (a page opened over plain http on a LAN isn't a secure context): no proof is possible here, so it's the person's to open.
  if (!want) return { state: "open-to-check", url: list[0].url };
  /** @param {Address} a @returns {Promise<boolean>} */
  const proves = async (a) => {
    if (uncheckable(a) || perm[spaceOf(a)] === "denied" || !fetchImpl) return false;
    try {
      const u = new URL("/.openrig/reach", a.url); u.searchParams.set("h", want);   // ask about THIS machine only
      const r = await fetchImpl(u.href, /** @type {RequestInit} */ ({ method: "GET", mode: "cors", credentials: "omit", cache: "no-store",
        targetAddressSpace: a.kind === "localhost" ? "loopback" : "local", signal: AbortSignal.timeout(timeoutMs) }));
      if (!r.ok) return false;
      const j = await r.json();
      return j?.ok === true && j.match === true;
    } catch { return false; }
  };
  const results = await Promise.all(list.map(proves));
  const hit = list.find((_, i) => results[i]);
  if (hit) return { state: "reachable", url: hit.url };
  if (list.some((a) => perm[spaceOf(a)] === "denied")) return { state: "blocked" };
  // Read the permission again AFTER the check: the browser asked during it. Still "prompt" for an address that was checked means the
  // person wasn't asked or didn't allow it yet ("not reachable" would be wrong); a second denial reads "denied" (blocked, above, next time).
  const after = { loopback: await localNetworkPermission(permissions, "loopback"), local: await localNetworkPermission(permissions, "local") };
  if (list.some((a) => after[spaceOf(a)] === "denied")) return { state: "blocked" };
  if (list.some((a) => !uncheckable(a) && after[spaceOf(a)] === "prompt")) return { state: "not-allowed" };
  const open = list.find(uncheckable);
  if (open) return { state: "open-to-check", url: open.url };
  // Only localhost, and it isn't this computer: it opens only on that computer (never "not reachable", which suggests a network fault).
  return isLocalOnly(list) ? { state: "local-only" } : { state: "unreachable" };
}
