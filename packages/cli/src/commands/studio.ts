import { Command } from "commander";
import { readFileSync } from "node:fs";

// `rig studio drive|focus|annotate <app> …`: an agent drives, focuses and annotates an app in this machine's Studio, with the app
// contract's own bodies (the Studio SDK's drive, focus and annotations). The daemon carries it to Studio as this seat; Studio records the
// seat as `by`.

interface StudioClient {
  get<T>(path: string, options?: { headers?: Record<string, string> }): Promise<{ status: number; data: T }>;
  post<T>(path: string, body?: unknown, options?: { headers?: Record<string, string> }): Promise<{ status: number; data: T }>;
}

/** A body given inline as JSON, or read from a file with @path. */
export function contractBody(text: string): Record<string, unknown> {
  const raw = text.startsWith("@") ? readFileSync(text.slice(1), "utf8") : text;
  let body: unknown;
  try { body = JSON.parse(raw); } catch { throw new Error(`That isn't JSON: ${raw.length > 80 ? `${raw.slice(0, 80)}…` : raw}`); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("The body is a JSON object, as the app contract gives it.");
  return body as Record<string, unknown>;
}

/** annotate's help example: a mark on an element (a selector), which follows it when the layout changes; a mark placed only by x and y
 *  ends up over something else as soon as the app resizes. */
export const ANNOTATE_EXAMPLE = `
Mark an element, not a position: name it with a selector and the mark stays on it when the app's layout changes.
  rig studio annotate quickstart '{"scope":"quickstart","records":[{"id":"publish-label","selector":"#publish","shape":"rect","note":"Say Publish, not Submit","source":"agent","status":"anchored"}]}'
Send the same id again to change that mark; leave one of your marks out to remove it. Marks a person or another agent made are kept.
Read a board, everyone's marks on it, before you answer one:
  rig studio annotate quickstart --scope quickstart
`;

export function studioCommand(client?: () => Promise<StudioClient>): Command {
  const connect = client ?? (async () => { const { DaemonClient } = await import("../client.js"); return new DaemonClient() as StudioClient; });
  const run = async (app: string, verb: "drive" | "focus" | "annotations" | "open", body: string | undefined, query?: string) => {
    let payload: Record<string, unknown> | undefined;
    try { payload = body === undefined ? undefined : contractBody(body); }
    catch (error) { console.error((error as Error).message); process.exitCode = 1; return; }
    const path = `/api/studio/apps/${encodeURIComponent(app)}/${verb}${query ? `?${query}` : ""}`;
    let res: { status: number; data: unknown };
    try {
      // The route takes the seat as a seat's queue writes do; the operator bearer goes too when this caller has one.
      const { operatorAuthHeaders } = await import("../client.js");
      const options = { headers: operatorAuthHeaders() };
      res = payload === undefined ? await (await connect()).get(path, options) : await (await connect()).post(path, payload, options);
    }
    catch (error) { console.error(`This machine's OpenRig didn't answer: ${(error as Error).message}`); process.exitCode = 1; return; }
    // Studio's own refusals say `why`; the app contract's say `error` ("<what> — <what to do>").
    const data = res.data as { ok?: boolean; why?: string; error?: string; message?: string } | null;
    if (res.status >= 400 || data?.ok === false) {
      console.error(data?.why ?? data?.error ?? data?.message ?? `Studio refused it (${res.status}).`);
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(data));
  };
  const studio = new Command("studio").description("Work with an app in this machine's Studio, as this agent");
  studio.command("drive")
    .description("Send an app a drive action, in the app contract's words; the person sees the app change")
    .argument("<app>", "The app's id, as Studio's Apps lists it")
    .argument("[body]", "The drive body as JSON, or @file; omit it to read the app's drive state (a read counts as the app polling, so its listening then reads true for a while)")
    .option("--since <gen>", "With no body: changes after this generation")
    .action((app: string, body: string | undefined, opts: { since?: string }) =>
      run(app, "drive", body, body === undefined && opts.since ? `since=${encodeURIComponent(opts.since)}` : undefined));
  studio.command("focus")
    .description("Set what's in focus in an app (surface, selection, view or note, as the app contract names them); with no body, read it")
    .argument("<app>", "The app's id")
    .argument("[body]", "The focus body as JSON, or @file")
    .option("--since <gen>", "With no body: changes after this generation")
    .action((app: string, body: string | undefined, opts: { since?: string }) =>
      run(app, "focus", body, body === undefined && opts.since ? `since=${encodeURIComponent(opts.since)}` : undefined));
  // App context for an agent, through the contract and no new route: what the app shows and what the person has selected (its focus
  // record's view and selection, written by the app). Not drive: the runtime counts every drive read as the app's page polling, so a
  // context read would make drive report the app listening when nothing polls it ("measured, not declared").
  studio.command("context")
    .description("Read what an app is showing and what the person has selected (its focus)")
    .argument("<app>", "The app's id")
    .action(async (app: string) => {
      const read = async (verb: "focus") => {
        const { operatorAuthHeaders } = await import("../client.js");
        const res = await (await connect()).get(`/api/studio/apps/${encodeURIComponent(app)}/${verb}`, { headers: operatorAuthHeaders() });
        const data = res.data as { ok?: boolean; why?: string; error?: string; message?: string } | null;
        if (res.status >= 400 || data?.ok === false) throw new Error(data?.why ?? data?.error ?? data?.message ?? `Studio refused it (${res.status}).`);
        return data;
      };
      try {
        console.log(JSON.stringify({ app, focus: await read("focus") }));
      } catch (error) { console.error((error as Error).message); process.exitCode = 1; }
    });
  studio.command("annotate")
    .description("Write this agent's marks on an app for one scope, as the app contract's { scope, records }; it replaces this agent's own marks in that scope and leaves everyone else's. With no body, read every mark on a board")
    .argument("<app>", "The app's id")
    .argument("[body]", "The annotations body as JSON ({ scope, records }), or @file; omit it to read the board")
    .option("--scope <scope>", "With no body: the board to read (the app contract's scope); without it, the app's own board")
    .option("--context <context>", "With no body: read this app's board for the context it declared (a contextual board, whose key holds a character no argument can carry)")
    .addHelpText("after", ANNOTATE_EXAMPLE)
    .action((app: string, body: string | undefined, given: { scope?: string; context?: string }) => {
      // An empty context is no context: the app's own board, as the shell's scopeKey reads it (never `app` and a NUL, a key it never builds).
      const opts = { ...given, context: given.context === "" ? undefined : given.context };
      if (body !== undefined && opts.scope !== undefined) { console.error("--scope is for a read; a write names its scope in its body."); process.exitCode = 1; return; }
      if (body !== undefined && opts.context !== undefined) { console.error("--context is for a read; a write names its scope in its body."); process.exitCode = 1; return; }
      if (opts.scope !== undefined && opts.context !== undefined) { console.error("Give --scope or --context, not both: --context reads this app's board for that context."); process.exitCode = 1; return; }
      // A contextual board's key is the app's id, a NUL, then the context (the Apps shell's scopeKey): built here, since no argument holds a NUL.
      const scope = opts.context !== undefined ? `${app}\u0000${opts.context}` : opts.scope;
      return run(app, "annotations", body, body === undefined && scope !== undefined ? `scope=${encodeURIComponent(scope)}` : undefined);
    });
  studio.command("open")
    .description("Get a single-use link that opens an app's page as this agent (on this machine's agent port, behind its door)")
    .argument("<app>", "The app's id")
    .action((app: string) => run(app, "open", "{}"));
  return studio;
}
