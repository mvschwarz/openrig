import type { Database } from "better-sqlite3";
import { Hono } from "hono";
import { computeUsageBudget } from "../domain/usage-budget.js";
import { isRecognisedDateOrTime } from "../domain/time-bound-advisory.js";

function normalizeInstant(value: string | undefined): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) ||
      !isRecognisedDateOrTime(value)) return null;
  const instant = new Date(value).toISOString();
  // Capture timestamps have a four-digit UTC year and are sorted as ISO text.
  return instant.length === 24 ? instant : null;
}

export function usageBudgetRoutes(db: () => Database): Hono {
  const app = new Hono();
  app.get("/usage/budget", (c) => {
    const params = c.req.query();
    const { since, until, tokens } = params;
    const selected = (["seat", "rig", "queue", "qitem"] as const).filter(key => params[key] !== undefined);
    const kind = selected[0];
    if (selected.length !== 1 || !kind || !params[kind]?.trim()) {
      return c.json({ error: "Specify exactly one of --seat, --rig, --queue or --qitem." }, 400);
    }
    const role = params.role?.trim();
    const pod = params.pod?.trim();
    if (role === "" || pod === "" || (kind !== "rig" && (role || pod))) {
      return c.json({ error: "Use nonempty --role and --pod filters with --rig only." }, 400);
    }
    const scope = { kind, target: params[kind].trim(), role, pod };

    const sinceIso = normalizeInstant(since);
    const untilIso = normalizeInstant(until);
    if (!sinceIso || !untilIso || sinceIso >= untilIso) {
      return c.json({ error: "Specify --since and --until as increasing ISO timestamps with a time zone and at most millisecond precision." }, 400);
    }

    const tokenLimit = Number(tokens);
    if (!tokens || !/^\d+$/.test(tokens) || !Number.isSafeInteger(tokenLimit) || tokenLimit <= 0) {
      return c.json({ error: "--tokens must be a positive safe integer." }, 400);
    }

    const result = computeUsageBudget(db(), { scope, sinceIso, untilIso, tokenLimit });
    if ("error" in result) return c.json({ error: result.error }, 400);
    return c.json(result);
  });
  return app;
}
