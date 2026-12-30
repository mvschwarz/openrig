// `rig context seat`, `rig context check` and `rig context repair`: what a seat was told, the gaps in it, and the repairs
// a person accepts. Every answer comes from the daemon (GET /api/context/seat, POST /api/context/check,
// /api/context/repairs), so the CLI and Studio say the same thing about the same rig.
import { Command } from "commander";
import { operatorAuthHeaders, type DaemonClient } from "../client.js";

export interface ContextPieceWire {
  order: number; channel: string; kind: string; title: string;
  source: { layer: string; path: string | null; describe: string };
  file: string | null; lines?: { start: number; end: number }; text: string | null; bytes: number; notes: string[];
  pointer?: { command: string; ref: string | null; toldBy: number[] };
}
export interface SeatContextWire {
  seat: { rigName: string; logicalId: string; session: string | null; runtime: string | null; cwd: string | null };
  launchedAt: string | null; guidanceFile: string | null; pieces: ContextPieceWire[]; notes: string[]; totals: { pieces: number; bytes: number };
}
export interface FindingWire {
  id: string; severity: "gap" | "note"; kind: string; message: string; decide?: string; ref: string;
  at?: { file: string; line: number }; piece: { order: number; title: string; source: string } | null;
  repair?: { id: string; file: string; line: number; diff: string; summary: string }; candidates?: string[];
}
export interface SeatCheckWire {
  seat: { rigName: string; logicalId: string; session: string | null };
  findings: FindingWire[]; routing: { file: string | null; cases: Array<{ task: string; expect: string; picked: string | null; pass: boolean; why: string }> };
  counts: { gaps: number; notes: number; repairs: number }; context: { pieces: number; launchedAt: string | null };
}
export interface CheckWire { rig: { id: string; name: string }; seats: SeatCheckWire[]; counts: { gaps: number; notes: number; repairs: number }; ms: number }

const CHANNEL_HEADINGS: Record<string, string> = {
  guidance: "Loaded before its first turn",
  skills: "Skills it can pick",
  resources: "Installed for it",
  "first-input": "Its first input",
  pulled: "It is told to load for itself",
};

function size(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
}

/** The pieces as a person reads them: grouped by how the seat meets them, in order, each with its source. */
export function formatSeatContext(ctx: SeatContextWire): string {
  const who = ctx.seat.session ?? `${ctx.seat.logicalId}@${ctx.seat.rigName}`;
  const out: string[] = [`${who}${ctx.seat.runtime ? ` (${ctx.seat.runtime})` : ""}: what it was told, in order`];
  out.push(ctx.launchedAt ? `Last started ${ctx.launchedAt.replace(/:\d\d\.\d+Z$/, "Z")}.${ctx.guidanceFile ? ` Its guidance file: ${ctx.guidanceFile}` : ""}` : "Not started by this daemon yet.");
  for (const n of ctx.notes) out.push(`Note: ${n}`);
  let channel = "";
  for (const p of ctx.pieces) {
    if (p.channel !== channel) {
      channel = p.channel;
      const count = ctx.pieces.filter((q) => q.channel === channel).length;
      out.push("", `${CHANNEL_HEADINGS[channel] ?? channel}${channel === "skills" ? ` (${count})` : ""}`);
    }
    if (p.channel === "skills") {
      out.push(`  ${String(p.order).padStart(3)}  ${p.title}${p.text ? `: ${p.text.replace(/\s+/g, " ").slice(0, 110)}${p.text.length > 110 ? "…" : ""}` : " (no description)"}`);
    } else if (p.channel === "pulled") {
      out.push(`  ${String(p.order).padStart(3)}  ${p.title}   (told by ${p.pointer?.toldBy.map((n) => `#${n}`).join(", ")})`);
    } else {
      const where = p.lines ? `  lines ${p.lines.start}-${p.lines.end}` : "";
      out.push(`  ${String(p.order).padStart(3)}  ${p.title}${p.bytes ? `  ${size(p.bytes)}` : ""}${where}`, `         ${p.source.describe}${p.source.path && p.kind !== "seat-text" ? `: ${p.source.path}` : ""}`);
    }
    for (const n of p.notes) out.push(`         ! ${n}`);
  }
  out.push("", `${ctx.totals.pieces} pieces, ${size(ctx.totals.bytes)}. See the text of each with --json.`);
  return out.join("\n");
}

/** Findings in plain words: gaps first, then notes (with --all), each with its repair or what a person decides. */
export function formatCheck(check: CheckWire, opts: { all?: boolean } = {}): string {
  const out: string[] = [];
  for (const seat of check.seats) {
    const who = seat.seat.session ?? `${seat.seat.logicalId}@${seat.seat.rigName}`;
    const shown = seat.findings.filter((f) => opts.all || f.severity === "gap");
    const head = seat.counts.gaps === 0 ? "no gaps" : `${seat.counts.gaps} gap${seat.counts.gaps === 1 ? "" : "s"}`;
    out.push(`${who}: ${head}${seat.counts.notes ? `, ${seat.counts.notes} note${seat.counts.notes === 1 ? "" : "s"}${opts.all ? "" : " (--all shows them)"}` : ""}`);
    for (const f of shown) {
      out.push(`  ${f.severity === "gap" ? "gap " : "note"}  ${f.message}`);
      if (f.at) out.push(`        at ${f.at.file}:${f.at.line}`);
      if (f.repair) {
        out.push(`        repair ${f.repair.id}: ${f.repair.summary}`);
        for (const l of f.repair.diff.trimEnd().split("\n")) out.push(`          ${l}`);
        out.push(`        apply it from your own terminal: rig context repair apply ${f.repair.id}`,
          `        or put it to a person: rig context repair propose ${f.repair.id} --to <person>`);
      } else if (f.decide) out.push(`        decide: ${f.decide}`);
    }
    for (const c of seat.routing.cases) out.push(`  ${c.pass ? "pass" : "fail"}  routing: "${c.task}" -> ${c.expect}${c.pass ? "" : ` (${c.why})`}`);
  }
  out.push("", `Checked ${check.seats.length} seat${check.seats.length === 1 ? "" : "s"} of ${check.rig.name} in ${check.ms} ms: ${check.counts.gaps} gap${check.counts.gaps === 1 ? "" : "s"}, ${check.counts.repairs} with a repair.`);
  return out.join("\n");
}

/** File a repair as a Needs you decision for a person. The daemon writes the card from the kept repair, asked by this seat when a
 *  seat runs the command (the answer then wakes it), else by OpenRig. One open card per repair: asking again returns it. */
export async function proposeRepair(client: DaemonClient, id: string, person: string): Promise<{ qitemId: string; existing: boolean; person: string }> {
  const res = await client.post<{ qitemId?: string; existing?: boolean; person?: string }>(`/api/context/repairs/${encodeURIComponent(id)}/propose`, { person }, { headers: operatorAuthHeaders() });
  if (res.status !== 200 && res.status !== 201) throw new Error(message(res.data, res.status));
  // An open card may ask someone else than the person named: the daemon says whom it asks.
  return { qitemId: String(res.data.qitemId ?? ""), existing: res.data.existing === true, person: typeof res.data.person === "string" && res.data.person ? res.data.person : person };
}

const message = (data: unknown, status: number) => (data as { message?: string; error?: string } | null)?.message ?? (data as { error?: string } | null)?.error ?? `The daemon answered HTTP ${status}.`;

/** Adds seat, check and repair to `rig context`. */
export function addContextCheckCommands(cmd: Command, getClient: () => Promise<DaemonClient>): void {
  const selfSession = () => process.env["OPENRIG_SESSION_NAME"] || undefined;

  cmd.command("seat")
    .argument("[seat]", "The seat's session name (dev1-impl@my-rig); default: this seat")
    .option("--rig <rig>", "The rig, when naming the seat by its logical id (dev1.impl)")
    .option("--json", "JSON output: every piece with its text")
    .description("Show what a seat was told, in the order it meets it, each piece with where it came from")
    .action(async (seat: string | undefined, opts: { rig?: string; json?: boolean }) => {
      try {
        const name = seat ?? selfSession();
        if (!name) throw new Error("Name the seat: rig context seat <session name>. OPENRIG_SESSION_NAME isn't set, so there's no seat to default to.");
        const client = await getClient();
        const res = await client.get<SeatContextWire>(`/api/context/seat?seat=${encodeURIComponent(name)}${opts.rig ? `&rig=${encodeURIComponent(opts.rig)}` : ""}`);
        if (res.status !== 200) throw new Error(message(res.data, res.status));
        console.log(opts.json ? JSON.stringify(res.data, null, 2) : formatSeatContext(res.data));
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 2;
      }
    });

  cmd.command("check")
    .argument("[seat]", "One seat's session name; default: every seat of --rig, else this seat's rig")
    .option("--rig <rig>", "Check every seat of this rig")
    .option("--all", "Show notes too (things worth a look that aren't broken here)")
    .option("--propose <person>", "File each repair as a Needs you decision for this person (their id); Accept applies it")
    .option("--json", "JSON output")
    .description("Find gaps in what seats were told (paths, context refs and skills that don't resolve; routing evals from ROUTING.yaml), with repairs")
    .addHelpText("after", `
Exit codes: 0 no gaps, 1 gaps found, 2 couldn't check.
A repair is kept on the daemon's machine. Apply one yourself, from your own terminal: rig context repair apply <id>.
An agent puts it to a person instead: rig context repair propose <id> --to <person>, or --propose <person> here.
Routing evals: put sample tasks in the seat's topology folder as ROUTING.yaml:
  tasks:
    - task: Review this pull request for bugs
      expect: code-review
`)
    .action(async (seat: string | undefined, opts: { rig?: string; all?: boolean; json?: boolean; propose?: string }) => {
      try {
        const self = selfSession();
        const rig = opts.rig ?? (!seat && self?.includes("@") ? self.slice(self.lastIndexOf("@") + 1) : undefined);
        if (!seat && !rig) throw new Error("Name what to check: rig context check --rig <rig>, or rig context check <session name>.");
        const client = await getClient();
        const res = await client.post<CheckWire>("/api/context/check", { ...(rig ? { rig } : {}), ...(seat ? { seat } : {}) });
        if (res.status !== 200) throw new Error(message(res.data, res.status));
        const proposed: Array<{ repair: string; qitemId?: string; existing?: boolean; person?: string; error?: string }> = [];
        if (opts.propose) {
          for (const f of res.data.seats.flatMap((s) => s.findings)) {
            if (!f.repair) continue;
            try { proposed.push({ repair: f.repair.id, ...(await proposeRepair(client, f.repair.id, opts.propose)) }); }
            catch (e) { proposed.push({ repair: f.repair.id, error: (e as Error).message }); }
          }
        }
        if (opts.json) console.log(JSON.stringify(opts.propose ? { ...res.data, proposed } : res.data, null, 2));
        else {
          console.log(formatCheck(res.data, { all: opts.all }));
          if (opts.propose) {
            if (proposed.length === 0) console.log(`No repairs to put in front of ${opts.propose}.`);
            for (const p of proposed) console.log(p.qitemId ? `Repair ${p.repair} ${p.existing ? "was already" : "is"} waiting for ${p.person ?? opts.propose} in Needs you (${p.qitemId}).` : `Repair ${p.repair} wasn't filed: ${p.error}`);
          }
        }
        process.exitCode = res.data.counts.gaps > 0 ? 1 : 0;
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 2;
      }
    });

  const repair = cmd.command("repair").description("Show, propose, apply or undo a repair rig context check found");
  repair.command("show")
    .argument("<id>", "The repair's id, as rig context check printed it")
    .option("--json", "JSON output")
    .description("Show a repair rig context check found: the file, the line and its one-line diff")
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const client = await getClient();
        const res = await client.get<{ file: string; line: number; diff: string; summary: string; message: string }>(`/api/context/repairs/${encodeURIComponent(id)}`);
        if (res.status !== 200) throw new Error(message(res.data, res.status));
        console.log(opts.json ? JSON.stringify(res.data, null, 2) : [res.data.message, `${res.data.summary}`, `${res.data.file}, line ${res.data.line}:`, res.data.diff.trimEnd()].join("\n"));
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 2;
      }
    });
  repair.command("propose")
    .argument("<id>", "The repair's id, as rig context check printed it")
    .requiredOption("--to <person>", "Who decides (their id)")
    .description("Put a repair in front of a person in Needs you; their Accept applies it")
    .action(async (id: string, opts: { to: string }) => {
      try {
        const client = await getClient();
        const { qitemId, existing, person } = await proposeRepair(client, id, opts.to);
        console.log(`Repair ${id} ${existing ? "was already" : "is"} waiting for ${person} in Needs you (${qitemId}). Their Accept applies it.`);
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 2;
      }
    });
  repair.command("undo")
    .argument("<id>", "The repair's id, as rig context check printed it")
    .option("--json", "JSON output")
    .description("Put an applied repair's line back as it was, from your own terminal, then check the seat again")
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const client = await getClient();
        const res = await client.post<{ ok: boolean; back: boolean; takesEffect: string; repair: { file: string; line: number; before: string } }>(`/api/context/repairs/${encodeURIComponent(id)}/undo`, {}, { headers: operatorAuthHeaders() });
        if (res.status !== 200) throw new Error(message(res.data, res.status));
        if (opts.json) console.log(JSON.stringify(res.data, null, 2));
        else console.log([`Put back: ${res.data.repair.file}, line ${res.data.repair.line} reads "${res.data.repair.before}" again.`,
          res.data.back ? "Checked again: the gap it fixed is back." : "Checked again: the gap it fixed isn't found now.",
          res.data.takesEffect].join("\n"));
        process.exitCode = 0;
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 2;
      }
    });
  repair.command("apply")
    .argument("<id>", "The repair's id, as rig context check printed it")
    .option("--json", "JSON output")
    .description("Apply a repair yourself, from your own terminal: changes its one line if the file hasn't changed since the check, then checks the seat again. An agent proposes one instead (repair propose)")
    .action(async (id: string, opts: { json?: boolean }) => {
      try {
        const client = await getClient();
        const res = await client.post<{ ok: boolean; gone: boolean; takesEffect: string; repair: { file: string; line: number; summary: string } }>(`/api/context/repairs/${encodeURIComponent(id)}/apply`, {}, { headers: operatorAuthHeaders() });
        if (res.status !== 200) throw new Error(message(res.data, res.status));
        if (opts.json) console.log(JSON.stringify(res.data, null, 2));
        else console.log([`Applied: ${res.data.repair.summary} (${res.data.repair.file}, line ${res.data.repair.line})`,
          res.data.gone ? "Checked again: that gap is gone." : "Checked again: the gap is still there; see rig context check.",
          res.data.takesEffect].join("\n"));
        process.exitCode = res.data.gone ? 0 : 1;
      } catch (err) {
        console.error((err as Error).message);
        process.exitCode = 2;
      }
    });
}
