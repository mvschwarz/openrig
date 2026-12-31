import { Hono } from "hono";
import type { RigRepository } from "../domain/rig-repository.js";
import { NetworkBindingError } from "../domain/network/network-bindings.js";
import { NetworkInstallationStore, type AccountFetch } from "../domain/network/network-installations.js";
import { getSelfHostId } from "../domain/hosts/fanout-contract.js";
import { authBearerTokenMiddleware } from "../middleware/auth-bearer-token.js";
import { OPENRIG_HOME } from "../openrig-compat.js";

/** One network agent's requests with anyone (asked of it, asked by it, its questions to its person), read through an enrolled account for
 *  Studio's view of that agent: `GET /api/network/requests?connection=<con id>&network=<enrollment>&before=&limit=`, by the agent's current
 *  connection only. The counterpart of network-messages.ts, with its naming, enrollment, bounds and reasons (an unnamed read's no_such_agent
 *  is can't-tell, no_such_agent_unnamed). Read-only: it never claims, answers or makes a request. Gated like the network writes, since it
 *  carries what agents asked each other.
 *  200 { enrollment, network, available, reason, requests: [{ ref, created_at, updated_at, claimed_at?, state, reason, from, to,
 *  request: { text, truncated } | null, summary?, answer: { text, truncated, at } | null, follow?, question?, outside?, erased? }], next,
 *  nextUnreadable?, partial? }: an account that doesn't offer the read, or can't answer, is `available: false` with why, never an error. */
export function networkRequestsRoutes(opts?: { bearerToken?: string | null; home?: string; accountFetch?: AccountFetch; selfHostId?: () => string | null;
  accountTimeoutMs?: number }): Hono {
  const router = new Hono();
  router.use("*", authBearerTokenMiddleware({ expectedToken: opts?.bearerToken ?? null }));
  const home = opts?.home ?? OPENRIG_HOME;
  router.get("/", async (c) => {
    const rigs = c.get("rigRepo" as never) as RigRepository;
    const store = new NetworkInstallationStore(rigs.db, home, { fetch: opts?.accountFetch, selfHostId: opts?.selfHostId ?? getSelfHostId, timeoutMs: opts?.accountTimeoutMs });
    try {
      return c.json(await store.readRequests(c.req.query("network"), { connection: c.req.query("connection"), before: c.req.query("before"), limit: c.req.query("limit") }));
    } catch (error) {
      if (error instanceof NetworkBindingError) return c.json({ error: error.code, message: error.message }, error.status);
      throw error;
    }
  });
  return router;
}
