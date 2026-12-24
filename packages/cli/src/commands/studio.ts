import { Command } from "commander";
import { readFileSync } from "node:fs";

// `rig studio drive|focus|annotate <app> …`: an agent drives, focuses and annotates an app in this machine's Studio, with the app
// contract's own bodies (the Studio SDK's drive, focus and annotations). The daemon carries it to Studio as this seat; Studio records the
// seat as `by`.

interface StudioClient {
  get<T>(path: string): Promise<{ status: number; data: T }>;
  post<T>(path: string, body?: unknown): Promise<{ status: number; data: T }>;
}

/** A body given inline as JSON, or read from a file with @path. */
export function contractBody(text: string): Record<string, unknown> {
  const raw = text.startsWith("@") ? readFileSync(text.slice(1), "utf8") : text;
  let body: unknown;
  try { body = JSON.parse(raw); } catch { throw new Error(`That isn't JSON: ${raw.length > 80 ? `${raw.slice(0, 80)}…` : raw}`); }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("The body is a JSON object, as the app contract gives it.");
  return body as Record<string, unknown>;
}

export function studioCommand(client?: () => Promise<StudioClient>): Command {
  const connect = client ?? (async () => { const { DaemonClient } = await import("../client.js"); return new DaemonClient() as StudioClient; });
  const run = async (app: string, verb: "drive" | "focus" | "annotations", body: string | undefined, query?: string) => {
    let payload: Record<string, unknown> | undefined;
    try { payload = body === undefined ? undefined : contractBody(body); }
    catch (error) { console.error((error as Error).message); process.exitCode = 1; return; }
    const path = `/api/studio/apps/${encodeURIComponent(app)}/${verb}${query ? `?${query}` : ""}`;
    let res: { status: number; data: unknown };
    try { res = payload === undefined ? await (await connect()).get(path) : await (await connect()).post(path, payload); }
    catch (error) { console.error(`This machine's OpenRig didn't answer: ${(error as Error).message}`); process.exitCode = 1; return; }
    const data = res.data as { ok?: boolean; why?: string; message?: string } | null;
    if (res.status >= 400 || data?.ok === false) {
      console.error(data?.why ?? data?.message ?? `Studio refused it (${res.status}).`);
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(data));
  };
  const studio = new Command("studio").description("Work with an app in this machine's Studio, as this agent");
  studio.command("drive")
    .description("Send an app a drive action, in the app contract's words; the person sees the app change")
    .argument("<app>", "The app's id, as Studio's Apps lists it")
    .argument("[body]", "The drive body as JSON, or @file; omit it to read the app's drive state")
    .option("--since <gen>", "With no body: changes after this generation")
    .action((app: string, body: string | undefined, opts: { since?: string }) =>
      run(app, "drive", body, body === undefined && opts.since ? `since=${encodeURIComponent(opts.since)}` : undefined));
  studio.command("focus")
    .description("Bring an app, and a place in it, to the front for the person; with no body, read what the app reports in focus")
    .argument("<app>", "The app's id")
    .argument("[body]", "The focus body as JSON, or @file")
    .option("--since <gen>", "With no body: changes after this generation")
    .action((app: string, body: string | undefined, opts: { since?: string }) =>
      run(app, "focus", body, body === undefined && opts.since ? `since=${encodeURIComponent(opts.since)}` : undefined));
  studio.command("annotate")
    .description("Mark something in an app; the person sees the mark and which agent made it")
    .argument("<app>", "The app's id")
    .argument("<body>", "The annotation body as JSON, or @file")
    .action((app: string, body: string) => run(app, "annotations", body));
  return studio;
}
