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
    const { seat, rig, since, until, tokens } = c.req.query();
    const scope = seat?.trim() && rig === undefined ? { kind: "seat", target: seat.trim() } as const
      : rig?.trim() && seat === undefined ? { kind: "rig", target: rig.trim() } as const : null;
    if (!scope) return c.json({ error: "Specify exactly one of --seat or --rig." }, 400);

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
