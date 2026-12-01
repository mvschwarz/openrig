import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { getOpenRigHome, readOpenRigEnv } from "../openrig-compat.js";
import { sessionRigOf } from "../session-name.js";

type Link = { kind: string; url: string; ref: string };
const digest = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function directory(): string {
  const seat = readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME");
  const rig = seat && sessionRigOf(seat);
  if (!rig) throw new Error("Run rig resource from a managed seat.");
  return join(getOpenRigHome(), "resource-links", digest([rig]));
}

export function resourceCommand(): Command {
  const command = new Command("resource").description("Manage this rig's shared external links on this host");
  for (const operation of ["link", "unlink"] as const) {
    command.command(`${operation} <url>`)
      .requiredOption("--kind <kind>", "Resource kind, such as pr or mr")
      .requiredOption("--ref <ref>", "Reference to existing work")
      .action((url: string, options: { kind: string; ref: string }) => {
        if (!options.kind.trim() || !options.ref.trim()) throw new Error("Kind and work reference cannot be empty.");
        if (!URL.canParse(url)) throw new Error("Expected an absolute URL.");
        const dir = directory();
        const path = join(dir, `${digest([options.kind, url, options.ref])}.json`);
        if (operation === "unlink") { rmSync(path, { force: true }); return; }
        mkdirSync(dir, { recursive: true });
        const temporary = join(dir, `${randomUUID()}.tmp`);
        const record: Link = { kind: options.kind, url, ref: options.ref };
        writeFileSync(temporary, JSON.stringify(record), { flag: "wx" });
        try { linkSync(temporary, path); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        finally { rmSync(temporary, { force: true }); }
      });
  }
  command.command("list").option("--json", "JSON output").action((options: { json?: boolean }) => {
    const dir = directory();
    let names: string[];
    try { names = readdirSync(dir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; names = []; }
    const groups = new Map<string, { kind: string; url: string; refs: string[] }>();
    for (const name of names.filter((n) => /^[a-f0-9]{64}\.json$/.test(n)).sort()) {
      let record: Link;
      try { record = JSON.parse(readFileSync(join(dir, name), "utf8")) as Link; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; }
      const key = JSON.stringify([record.kind, record.url]);
      const group = groups.get(key) ?? { kind: record.kind, url: record.url, refs: [] };
      group.refs.push(record.ref); groups.set(key, group);
    }
    const rows = [...groups.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.url.localeCompare(b.url));
    console.log(options.json ? JSON.stringify(rows, null, 2) : rows.map((r) => `${r.kind}\t${r.url}\t${r.refs.join(", ")}`).join("\n") || "No resources for this rig.");
  });
  return command;
}
