import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Command } from "commander";
import { DaemonClient } from "../client.js";
import { getOpenRigHome, readOpenRigEnv } from "../openrig-compat.js";
import { sessionRigOf } from "../session-name.js";

type Link = { kind: string; url: string; ref: string };
const digest = (parts: string[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function directory(explicitRig?: string): string {
  const seat = readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME");
  const rig = explicitRig ?? (seat && sessionRigOf(seat));
  if (!rig) throw new Error("No current rig. Pass --rig <name> to rig resource.");
  return join(getOpenRigHome(), "resource-links", digest([rig]));
}

function validate(kind: string, url: string, ref: string): Link {
  if (!/^[a-z][a-z0-9-]*$/.test(kind)) throw new Error("Invalid resource kind.");
  new URL(url);
  if (!/^(qitem|workflow):\S+$/.test(ref)) throw new Error("Reference must be qitem:<id> or workflow:<id>.");
  return { kind, url, ref };
}

export function resourceCommand(clientFactory: () => Pick<DaemonClient, "get"> = () => new DaemonClient()): Command {
  const cmd = new Command("resource").description("Manage this rig's local external link catalog")
    .option("--rig <name>", "Rig whose catalog to use (defaults to the current seat's rig)");
  for (const operation of ["link", "unlink"] as const) {
    const description = operation === "link" ? "Record a URL and work reference" : "Remove one exact URL and work reference";
    cmd.command(`${operation} <kind> <url> <ref>`).description(description).action(async (kind: string, url: string, ref: string) => {
      const record = validate(kind, url, ref);
      const dir = directory(cmd.opts<{ rig?: string }>().rig);
      const path = join(dir, `${digest([kind, url, ref])}.json`);
      if (operation === "unlink") { rmSync(path, { force: true }); return; }
      const separator = ref.indexOf(":");
      const type = ref.slice(0, separator);
      const id = ref.slice(separator + 1);
      mkdirSync(dir, { recursive: true });
      const temporary = join(dir, `${randomUUID()}.tmp`);
      writeFileSync(temporary, JSON.stringify(record), { flag: "wx" });
      try { linkSync(temporary, path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
      finally { rmSync(temporary, { force: true }); }
      try {
        const queueItem = type === "qitem";
        const response = await clientFactory().get<{ error?: string }>(`/api/${queueItem ? "queue" : "workflow"}/${encodeURIComponent(id)}`);
        if (response.status === 200) {
          console.log("Linked.");
        } else if (response.status === 404 && response.data?.error === (queueItem ? "qitem_not_found" : "instance_not_found")) {
          console.log(`Linked; ${ref} not found on this daemon.`);
        } else {
          console.log(`Linked; couldn't verify ${ref}: HTTP ${response.status}.`);
        }
      } catch {
        console.log(`Linked; couldn't verify ${ref}: daemon lookup failed.`);
      }
    });
  }
  cmd.command("list").description("List the rig's recorded links").option("--json").action((opts: { json?: boolean }) => {
    const dir = directory(cmd.opts<{ rig?: string }>().rig);
    let names: string[];
    try { names = readdirSync(dir); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") names = []; else throw error; }
    const links = names.filter((name) => /^[a-f0-9]{64}\.json$/.test(name)).sort().flatMap((name) => {
      try { return [JSON.parse(readFileSync(join(dir, name), "utf8")) as Link]; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    });
    console.log(opts.json ? JSON.stringify(links, null, 2) : links.map(({ kind, url, ref }) => `${kind}\t${url}\t${ref}`).join("\n"));
  });
  return cmd;
}
