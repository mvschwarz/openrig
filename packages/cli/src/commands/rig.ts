import nodePath from "node:path";
import { Command } from "commander";
import fs from "node:fs";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { printCommandError } from "../cli-error.js";

export interface RigDeps extends StatusDeps {
  readFile: (path: string) => string;
}

/** The daemon's error message from a failed response body (JSON `{ error }`, or its text). */
export function daemonErrorText(data: unknown): string {
  let body = data;
  if (typeof data === "string") {
    try { body = JSON.parse(data); } catch { return data.trim() || "no detail from the daemon"; }
  }
  const error = body && typeof body === "object" ? (body as { error?: unknown }).error : undefined;
  return typeof error === "string" && error ? error : JSON.stringify(body);
}

/** The daemon's X-OpenRig-Export-Warnings header: seats whose settings a JSON export leaves out (#3253). */
function exportWarnings(headers: Headers | undefined): Array<{ logicalId: string; reason: string }> {
  const raw = headers?.get("X-OpenRig-Export-Warnings");
  if (!raw) return [];
  try {
    const parsed = JSON.parse(decodeURIComponent(raw)) as unknown;
    return Array.isArray(parsed) ? parsed.filter((w): w is { logicalId: string; reason: string } =>
      !!w && typeof w.logicalId === "string" && typeof w.reason === "string") : [];
  } catch {
    return [{ logicalId: "export", reason: "its warnings header can't be read" }];
  }
}

export function rigCommand(depsOverride?: RigDeps): Command {
  const cmd = new Command("spec").description("Manage rig specs");
  const getDeps = (): RigDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
    readFile: (p) => fs.readFileSync(p, "utf-8"),
  };

  cmd
    .command("show <rig-id>")
    .description("Print the spec that recreates a running rig")
    .option("--json", "JSON output")
    .option("--as-template", "Strip instance-specific source state and use a replacement name")
    .action(async (rigId: string, opts: { json?: boolean; asTemplate?: boolean }) => {
      const deps = getDeps();
      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: opts.json })) return;
      const client = deps.clientFactory(getDaemonUrl(status));

      if (opts.json && !opts.asTemplate) {
        const res = await client.get<Record<string, unknown>>(`/api/rigs/${encodeURIComponent(rigId)}/spec.json`);
        if (res.status >= 400) {
          console.error(res.status === 404 ? `Rig ${rigId} was not found.` : `Export of rig ${rigId} failed: ${daemonErrorText(res.data)}`);
          process.exitCode = 1;
          return;
        }
        console.log(JSON.stringify(res.data, null, 2));
        for (const { logicalId, reason } of exportWarnings(res.headers)) console.error(`Warning: ${logicalId}: ${reason}`);
        return;
      }

      const res = await client.getText(`/api/rigs/${encodeURIComponent(rigId)}/spec`);
      if (res.status >= 400) {
        console.error(res.status === 404 ? `Rig ${rigId} was not found.` : `Export of rig ${rigId} failed: ${daemonErrorText(res.data)}`);
        process.exitCode = 1;
        return;
      }
      if (!opts.asTemplate) {
        console.log(res.data.trimEnd());
        return;
      }

      const template = parseYaml(res.data) as Record<string, unknown>;
      template["name"] = "REPLACE-ME";
      const pods = Array.isArray(template["pods"])
        ? template["pods"] as Array<Record<string, unknown>>
        : [];
      for (const pod of pods) {
        const members = Array.isArray(pod["members"])
          ? pod["members"] as Array<Record<string, unknown>>
          : [];
        for (const member of members) {
          delete member["session_source"];
          delete member["starter_ref"];
        }
      }
      console.log(opts.json ? JSON.stringify(template, null, 2) : stringifyYaml(template).trimEnd());
      // The template drops the export's comments, so what it left out goes to stderr.
      for (const line of res.data.split("\n")) {
        if (line.startsWith("# Not carried: ") || line.startsWith("# Member startup not carried for ")) console.error(`Warning: ${line.slice(2)}`);
      }
    });

  cmd
    .command("audit <path>")
    .description("Advisory audit of rig-spec culture and startup context")
    .option("--json", "JSON output")
    .action((filePath: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      let source: string;
      try {
        source = deps.readFile(filePath);
      } catch {
        printCommandError(`Cannot read file: ${filePath}`, "file_unreadable", opts.json);
        return;
      }

      let parsed: unknown;
      try {
        parsed = parseYaml(source);
      } catch (error) {
        console.error(`Cannot audit ${filePath}: invalid YAML (${(error as Error).message})`);
        process.exitCode = 1;
        return;
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        console.error(`Cannot audit ${filePath}: rig spec must be a YAML object`);
        process.exitCode = 1;
        return;
      }

      const spec = parsed as Record<string, unknown>;
      const findings: Array<{ kind: string; message: string; typicalFix: string }> = [];
      const cultureFile = typeof spec["culture_file"] === "string" ? spec["culture_file"].trim() : "";
      if (cultureFile === "") {
        findings.push({
          kind: "missing_culture",
          message: "No culture_file is declared.",
          typicalFix: "Author CULTURE.md and add culture_file: CULTURE.md. See the openrig-architect skill's authoring workflow.",
        });
      } else {
        // Slice 16 (item 2): a seat rename in rig.yaml must not leave STALE seat ids
        // in the culture that materializes into each seat's AGENTS.md/CLAUDE.md
        // (misdirects seat-to-seat addressing). Flag any `pod.member` reference in
        // the culture whose pod exists but whose full seat id is not a current seat.
        const knownPods = new Set<string>();
        const knownSeats = new Set<string>();
        const pods = Array.isArray(spec["pods"]) ? (spec["pods"] as Array<Record<string, unknown>>) : [];
        for (const pod of pods) {
          const podId = typeof pod?.["id"] === "string" ? (pod["id"] as string) : null;
          if (!podId) continue;
          knownPods.add(podId);
          const members = Array.isArray(pod["members"]) ? (pod["members"] as Array<Record<string, unknown>>) : [];
          for (const m of members) {
            const mid = typeof m?.["id"] === "string" ? (m["id"] as string) : null;
            if (mid) knownSeats.add(`${podId}.${mid}`);
          }
        }
        const culturePath = nodePath.isAbsolute(cultureFile) ? cultureFile : nodePath.join(nodePath.dirname(filePath), cultureFile);
        let cultureText: string | null = null;
        try { cultureText = deps.readFile(culturePath); } catch { cultureText = null; }
        if (cultureText === null) {
          findings.push({
            kind: "culture_unreadable",
            message: `culture_file '${cultureFile}' is declared but could not be read at ${culturePath}.`,
            typicalFix: "Ensure the culture file exists beside the rig spec.",
          });
        } else if (knownPods.size > 0) {
          // Only backtick-wrapped `pod.member` tokens whose pod is a known pod —
          // avoids false positives on file paths (docs/x.md), versions, etc.
          const stale = new Set<string>();
          const re = /`([a-z0-9_-]+)\.([a-z0-9_-]+)`/gi;
          let match: RegExpExecArray | null;
          while ((match = re.exec(cultureText)) !== null) {
            const pod = match[1]!.toLowerCase();
            const seat = `${pod}.${match[2]!.toLowerCase()}`;
            if (knownPods.has(pod) && !knownSeats.has(seat)) stale.add(seat);
          }
          for (const seat of [...stale].sort()) {
            findings.push({
              kind: "stale_culture_seat_id",
              message: `culture references seat id '${seat}', which is not a current seat in rig.yaml (renamed or removed).`,
              typicalFix: "Update the culture block to the current seat id (a rename in rig.yaml must be mirrored in CULTURE.md).",
            });
          }
        }
      }

      const startup = spec["startup"];
      const startupFiles = startup && typeof startup === "object" && !Array.isArray(startup)
        ? (startup as Record<string, unknown>)["files"]
        : undefined;
      if (!Array.isArray(startupFiles) || startupFiles.length === 0) {
        findings.push({
          kind: "missing_startup_context",
          message: "No startup.files context is declared.",
          typicalFix: "Add startup.files for the environment context agents need at boot. See the openrig-architect skill's authoring workflow.",
        });
      }

      const result = { clean: findings.length === 0, findingCount: findings.length, findings };
      if (opts.json) {
        console.log(JSON.stringify(result));
        return;
      }
      if (result.clean) {
        console.log(`Spec audit clean: ${filePath}`);
        return;
      }
      console.log(`Spec audit: ${findings.length} advisory findings for ${filePath}`);
      for (const finding of findings) {
        console.log(`  - ${finding.message}\n    Typical fix: ${finding.typicalFix}`);
      }
      console.log("Advisory only: these findings do not block validation or launch.");
    });

  // rig spec validate <path>
  cmd
    .command("validate <path>")
    .description("Validate a rig spec locally (no daemon required)")
    .option("--json", "JSON output")
    .action(async (filePath: string, opts: { json?: boolean }) => {
      const deps = getDeps();

      let yaml: string;
      try {
        yaml = deps.readFile(filePath);
      } catch {
        printCommandError(`Cannot read file: ${filePath}`, "file_unreadable", opts.json);
        return;
      }

      const { RigSpecParseError, validateRigSpecImport } = await import("@openrig/daemon/spec-validation");
      let data: ReturnType<typeof validateRigSpecImport>;
      try {
        data = validateRigSpecImport(yaml);
      } catch (err) {
        if (!(err instanceof RigSpecParseError)) {
          const error = "Internal validator error; validation did not complete.";
          if (opts.json) console.log(JSON.stringify({ error }));
          else console.error(error);
          process.exitCode = 1;
          return;
        }
        data = { valid: false, errors: [err.message] };
      }

      if (opts.json) {
        console.log(JSON.stringify(data));
        if (!data.valid) process.exitCode = 1;
        return;
      }
      // OPR.0.5.3.3 — advisories are printed regardless of validity (fail-open; never an error).
      if (data.advisories && data.advisories.length > 0) {
        for (const a of data.advisories) console.error(`⚠ spec advisory: ${a}`);
      }
      if (data.valid) {
        const nameMatch = yaml.match(/^name:\s*(.+)$/m);
        const name = nameMatch?.[1]?.replace(/^["']|["']$/g, "").trim() ?? "unknown";
        console.log(`Rig spec valid: ${name}`);
      } else {
        if (data.errors && data.errors.length > 0) {
          console.error(`Rig spec invalid:\n${data.errors.map((e) => `  ${e}`).join("\n")}\nFix: update ${filePath} and re-validate.`);
        }
        process.exitCode = 1;
      }
    });

  // rig spec preflight <path>
  cmd
    .command("preflight <path>")
    .description("Run preflight diagnostics on a rig spec")
    .option("--rig-root <root>", "Root directory for pod-aware resolution")
    .option("--json", "JSON output")
    .action(async (filePath: string, opts: { rigRoot?: string; json?: boolean }) => {
      const deps = getDeps();

      let yaml: string;
      try {
        yaml = deps.readFile(filePath);
      } catch {
        printCommandError(`Cannot read file: ${filePath}`, "file_unreadable", opts.json);
        return;
      }

      const status = await getDaemonStatus(deps.lifecycleDeps);
      if (!daemonStatusGuard(status, { json: opts.json })) return;

      const client = deps.clientFactory(getDaemonUrl(status));

      const rigRoot = opts.rigRoot
        ? nodePath.resolve(opts.rigRoot)
        : nodePath.dirname(nodePath.resolve(filePath));

      const extraHeaders: Record<string, string> = { "X-Rig-Root": rigRoot };

      const res = await client.postText<{ ready?: boolean; warnings?: string[]; errors?: string[] }>("/api/rigs/import/preflight", yaml, "text/yaml", extraHeaders);

      if (opts.json) {
        console.log(JSON.stringify(res.data));
        if (res.status >= 400 || !res.data.ready) process.exitCode = 1;
        return;
      }

      if (res.status >= 400) {
        console.error(`Preflight failed (HTTP ${res.status}). Check your spec and rig-root path.`);
        process.exitCode = 1;
        return;
      }

      const data = res.data;
      if (data.errors && data.errors.length > 0) {
        console.log("Preflight errors:");
        for (const e of data.errors) console.log(`  - ${e}`);
      }
      if (data.warnings && data.warnings.length > 0) {
        console.log("Preflight warnings:");
        for (const w of data.warnings) console.log(`  - ${w}`);
      }
      if (data.ready) {
        console.log("Preflight ready");
      } else {
        console.log("Preflight not ready");
        process.exitCode = 1;
      }
    });

  return cmd;
}
