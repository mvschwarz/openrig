import fs from "node:fs";
import { Hono } from "hono";
import { validateAgentSpecFromYaml } from "../domain/spec-validation-service.js";

export const agentsRoutes = new Hono();

// POST /api/agents/validate
agentsRoutes.post("/validate", async (c) => {
  const body = await c.req.text();
  if (!body.trim()) {
    return c.json({ valid: false, errors: ["Empty YAML body"] }, 400);
  }
  const sourcePath = c.req.query("sourcePath");
  const result = validateAgentSpecFromYaml(body, sourcePath ? {
    sourcePath,
    fsOps: {
      readFile: (file) => fs.readFileSync(file, "utf-8"),
      exists: (file) => {
        try { fs.statSync(file); return true; } catch (err) {
          if (["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "")) return false;
          throw err;
        }
      },
    },
  } : undefined);
  return c.json(result);
});
