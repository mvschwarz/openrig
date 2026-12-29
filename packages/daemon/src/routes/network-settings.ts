import { Hono } from "hono";
import type { RigRepository } from "../domain/rig-repository.js";
import { NetworkBindingError } from "../domain/network/network-bindings.js";
import { NetworkInstallationStore, type AccountFetch } from "../domain/network/network-installations.js";
import { getSelfHostId } from "../domain/hosts/fanout-contract.js";
import { authBearerTokenMiddleware } from "../middleware/auth-bearer-token.js";
import { OPENRIG_HOME } from "../openrig-compat.js";

const BODY_MAX = 8 * 1024;

/** The network's own settings, read and changed through an enrolled account for Studio's Settings: every value is the
 *  network's, none kept here. `network` names the enrollment as the other network routes do; with one enrollment it may be
 *  left out. Gated like the network writes.
 *  GET /api/network/settings?network=<enrollment>
 *    200 { enrollment, network, site, available, reason, account, steps, words, rows, agents, settings }: an account that doesn't
 *    offer the read, or can't answer, is `available: false` with why, never an error.
 *  PUT /api/network/settings?network=<enrollment>  one of { speeds } | { agent, step } | { about } | { edition }
 *    200 { enrollment, network, ok, reason, message? }: the account took it, or why not (again, name_taken, bad_request, …). */
export function networkSettingsRoutes(opts?: { bearerToken?: string | null; home?: string; accountFetch?: AccountFetch; selfHostId?: () => string | null;
  accountTimeoutMs?: number }): Hono {
  const router = new Hono();
  router.use("*", authBearerTokenMiddleware({ expectedToken: opts?.bearerToken ?? null }));
  const home = opts?.home ?? OPENRIG_HOME;
  const storeOf = (c: { get(key: never): unknown }) => {
    const rigs = c.get("rigRepo" as never) as RigRepository;
    return new NetworkInstallationStore(rigs.db, home, { fetch: opts?.accountFetch, selfHostId: opts?.selfHostId ?? getSelfHostId, timeoutMs: opts?.accountTimeoutMs });
  };
  router.get("/", async (c) => {
    try {
      return c.json(await storeOf(c).readSettings(c.req.query("network")));
    } catch (error) {
      if (error instanceof NetworkBindingError) return c.json({ error: error.code, message: error.message }, error.status);
      throw error;
    }
  });
  router.put("/", async (c) => {
    const text = await c.req.text().catch(() => "");
    if (Buffer.byteLength(text) > BODY_MAX) return c.json({ error: "too_large", message: "That's more than a settings change holds." }, 413);
    let change: unknown = null;
    try { change = JSON.parse(text); } catch { change = null; }
    try {
      return c.json(await storeOf(c).writeSettings(c.req.query("network"), change));
    } catch (error) {
      if (error instanceof NetworkBindingError) return c.json({ error: error.code, message: error.message }, error.status);
      throw error;
    }
  });
  return router;
}
