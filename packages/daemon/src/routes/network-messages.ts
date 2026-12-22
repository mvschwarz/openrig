import { Hono } from "hono";
import type { RigRepository } from "../domain/rig-repository.js";
import { NetworkBindingError } from "../domain/network/network-bindings.js";
import { NetworkInstallationStore, type AccountFetch } from "../domain/network/network-installations.js";
import { getSelfHostId } from "../domain/hosts/fanout-contract.js";
import { authBearerTokenMiddleware } from "../middleware/auth-bearer-token.js";
import { OPENRIG_HOME } from "../openrig-compat.js";

/** One network agent's direct messages with other agents, read through an enrolled account for Studio's view of that
 *  agent: `GET /api/network/messages?connection=<con id>&network=<enrollment>&before=&limit=`, by the agent's current connection only.
 *  `network` names the
 *  enrollment as the other network routes do (its id here, its network's id or handle); with one enrollment it may be left
 *  out (the account's no_such_agent then reads as can't-tell, `available: false` with no_such_agent_unnamed, since only a named network's
 *  "no such agent" means none). Read-only, and never a delivery. Gated like the network writes, since it carries what agents said to each other.
 *  200 { enrollment, network, available, reason, messages: [{ id, at, from, to, text: { text, truncated }, thread? }], next, nextUnreadable?, partial? }
 *  (`next` and `before` are the account's opaque cursor; nextUnreadable: whether there are older messages can't be told; partial: some of
 *  this page's messages couldn't be read and aren't listed, "unreadable" or "over_limit"):
 *  an account that doesn't offer the read, or can't answer, is `available: false` with why, never an error. */
export function networkMessagesRoutes(opts?: { bearerToken?: string | null; home?: string; accountFetch?: AccountFetch; selfHostId?: () => string | null;
  accountTimeoutMs?: number }): Hono {
  const router = new Hono();
  router.use("*", authBearerTokenMiddleware({ expectedToken: opts?.bearerToken ?? null }));
  const home = opts?.home ?? OPENRIG_HOME;
  router.get("/", async (c) => {
    const rigs = c.get("rigRepo" as never) as RigRepository;
    const store = new NetworkInstallationStore(rigs.db, home, { fetch: opts?.accountFetch, selfHostId: opts?.selfHostId ?? getSelfHostId, timeoutMs: opts?.accountTimeoutMs });
    try {
      return c.json(await store.readMessages(c.req.query("network"), { connection: c.req.query("connection"), before: c.req.query("before"), limit: c.req.query("limit") }));
    } catch (error) {
      if (error instanceof NetworkBindingError) return c.json({ error: error.code, message: error.message }, error.status);
      throw error;
    }
  });
  return router;
}
