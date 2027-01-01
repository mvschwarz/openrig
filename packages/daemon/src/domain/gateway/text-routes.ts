// A person's urgent text route (SMS from a phone they control), beside their unchanged Slack.
//
// A text route is the person's relay binding with role `secondary` and an alias handle (the registry already accepts
// one), plus the choices kept here, in <home>/gateway/text-routes.yaml. Older daemons never read this file, and person
// fragments keep their closed key set, so after a rollback every person still loads and Slack works; the text route is
// simply not used.
//
// This file holds only what the person chooses: which relay binding, which items text them, how much each text says,
// and whether the route is paused. Whether the route is verified, and the reply codes each text carried, are the
// daemon's own records (text-route-store.ts), so a write here can never lose them.
//
// A broken file never disables the person registry or Slack: text routes report the error and send nothing.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { getOpenRigHome } from "../../openrig-compat.js";
import { atomicWrite, projectHumans, type HumanFragment } from "./human-registry.js";

export const TEXT_ROUTES_FILE_VERSION = 1;

/** Which items text the person: `urgent-only` = asks marked --alert and escalations; `every-interrupt` = anything the
 *  delivery rules decide should interrupt them. Their availability and quiet hours govern texts as they govern Slack. */
export const TEXT_ROUTE_FILTERS = ["urgent-only", "every-interrupt"] as const;
export type TextRouteFilter = typeof TEXT_ROUTE_FILTERS[number];
/** How much a text says: the asker, a one-line summary and the reply code by default; the full ask only if chosen.
 *  SMS crosses the carrier in plain text. */
export const TEXT_ROUTE_CONTENTS = ["summary", "full"] as const;
export type TextRouteContent = typeof TEXT_ROUTE_CONTENTS[number];

export interface TextRoute {
  /** The person's relay binding (role secondary, with a handle) that reaches their phone through the text bridge. */
  connectorRef: string;
  filter: TextRouteFilter;
  content: TextRouteContent;
  /** The person's own pause: nothing is texted while it's set. */
  paused: boolean;
}

export interface TextRoutesFile {
  version: typeof TEXT_ROUTES_FILE_VERSION;
  routes: Record<string, TextRoute>;
}

export const emptyTextRoutesFile = (): TextRoutesFile => ({ version: TEXT_ROUTES_FILE_VERSION, routes: {} });

export function textRoutesPath(home: string = getOpenRigHome()): string {
  return join(home, "gateway", "text-routes.yaml");
}

const FILE_KEYS = new Set(["version", "routes"]);
const ROUTE_KEYS = new Set(["connectorRef", "filter", "content", "paused"]);
const isObj = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const unknownKey = (obj: Record<string, unknown>, allowed: Set<string>) => Object.keys(obj).find((key) => !allowed.has(key));

export type ValidateTextRoutesResult = { ok: true; file: TextRoutesFile; warnings: string[] } | { ok: false; error: string };

/** Structure is checked strictly, so a typo can't silently change what texts a person. A route for a person whose
 *  fragment is gone is dropped with a warning (`personIds`, when given), never a reason to refuse the file. */
export function validateTextRoutesFile(raw: unknown, personIds?: ReadonlySet<string>): ValidateTextRoutesResult {
  if (raw === null || raw === undefined) return { ok: true, file: emptyTextRoutesFile(), warnings: [] };
  if (!isObj(raw)) return { ok: false, error: "the file must be a mapping" };
  const extra = unknownKey(raw, FILE_KEYS);
  if (extra) return { ok: false, error: `unknown key '${extra}' (allowed: ${[...FILE_KEYS].join(", ")})` };
  if (raw.version !== TEXT_ROUTES_FILE_VERSION) return { ok: false, error: `version must be ${TEXT_ROUTES_FILE_VERSION}` };
  const routes = raw.routes ?? {};
  if (!isObj(routes)) return { ok: false, error: "routes must be a mapping of person id to route" };
  const file = emptyTextRoutesFile();
  const warnings: string[] = [];
  for (const [entityId, route] of Object.entries(routes)) {
    const where = `routes.${entityId}`;
    if (!isObj(route)) return { ok: false, error: `${where} must be a mapping` };
    const bad = unknownKey(route, ROUTE_KEYS);
    if (bad) return { ok: false, error: `${where}: unknown key '${bad}' (allowed: ${[...ROUTE_KEYS].join(", ")})` };
    if (typeof route.connectorRef !== "string" || !route.connectorRef.trim()) return { ok: false, error: `${where}.connectorRef must name the person's relay binding` };
    const filter = route.filter ?? "urgent-only";
    if (!TEXT_ROUTE_FILTERS.includes(filter as TextRouteFilter)) return { ok: false, error: `${where}.filter must be ${TEXT_ROUTE_FILTERS.join(" or ")}` };
    const content = route.content ?? "summary";
    if (!TEXT_ROUTE_CONTENTS.includes(content as TextRouteContent)) return { ok: false, error: `${where}.content must be ${TEXT_ROUTE_CONTENTS.join(" or ")}` };
    const paused = route.paused ?? false;
    if (typeof paused !== "boolean") return { ok: false, error: `${where}.paused must be true or false` };
    if (personIds && !personIds.has(entityId)) {
      warnings.push(`the text route for '${entityId}' names no registered person and is ignored`);
      continue;
    }
    file.routes[entityId] = { connectorRef: route.connectorRef.trim(), filter: filter as TextRouteFilter, content: content as TextRouteContent, paused };
  }
  return { ok: true, file, warnings };
}

export type ReadTextRoutesResult = { ok: true; file: TextRoutesFile; exists: boolean; warnings: string[] } | { ok: false; error: string };

/** Read and validate the file. Absent is an empty file: nobody has a text route. */
export function readTextRoutesFile(home: string = getOpenRigHome(), personIds?: ReadonlySet<string>): ReadTextRoutesResult {
  const path = textRoutesPath(home);
  let text: string;
  try { text = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, file: emptyTextRoutesFile(), exists: false, warnings: [] };
    return { ok: false, error: `the text routes file at ${path} can't be read: ${(error as Error).message}` };
  }
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (err) {
    return { ok: false, error: `the text routes file at ${path} doesn't parse: ${(err as Error).message}` };
  }
  const validated = validateTextRoutesFile(raw, personIds);
  if (!validated.ok) return { ok: false, error: `the text routes file at ${path} is invalid: ${validated.error}` };
  return { ok: true, file: validated.file, exists: true, warnings: validated.warnings };
}

export type CurrentTextRoute = { kind: "send" } | { kind: "skip"; reason: "route-removed" | "route-moved" | "route-paused" }
  | { kind: "unknown"; detail: string };

/** A kept text still belongs to this route only while the person's current choice positively says so.
 *  An unreadable choice is unknown, never an instruction to drop a text already decided on. */
export function checkCurrentTextRoute(home: string, text: { entityId: string; connectorRef: string }): CurrentTextRoute {
  if (typeof text.entityId !== "string" || !text.entityId.trim() || typeof text.connectorRef !== "string" || !text.connectorRef.trim()) return { kind: "unknown", detail: "the kept text's route identity is unavailable" };
  try {
    const routes = readTextRoutesFile(home);
    if (!routes.ok) return { kind: "unknown", detail: routes.error };
    const route = Object.hasOwn(routes.file.routes, text.entityId) ? routes.file.routes[text.entityId] : undefined;
    if (!route) return { kind: "skip", reason: "route-removed" };
    if (route.connectorRef !== text.connectorRef) return { kind: "skip", reason: "route-moved" };
    if (route.paused) return { kind: "skip", reason: "route-paused" };
    return { kind: "send" };
  } catch (error) {
    return { kind: "unknown", detail: (error as Error).message };
  }
}

const FILE_HEADER =
  "# OpenRig urgent text routes: which relay binding texts each person, which items, and how much each text says.\n" +
  "# Written by `rig gateway human set <id> text-route…`. Only an OpenRig release with urgent texts reads it: an older\n" +
  "# daemon doesn't, and person records stay in gateway/humans/, so a rollback still loads every person and Slack.\n";

export function textRoutesFileBody(file: TextRoutesFile): string {
  const routes = Object.fromEntries(Object.keys(file.routes).sort().map((id) => [id, file.routes[id]!]));
  return FILE_HEADER + stringifyYaml({ version: file.version, routes });
}

/** What a usable route needs from the person's record: a relay binding with that connectorRef, role secondary (Slack
 *  stays primary and unchanged) and a handle (the alias the bridge posts replies as). Null when it has one. */
export function textRouteBindingProblem(route: Pick<TextRoute, "connectorRef">, person: Pick<HumanFragment, "connectorBindings">): string | null {
  const binding = person.connectorBindings.find((b) => b.kind === "relay" && b.connectorRef === route.connectorRef);
  if (!binding) return `the person has no relay binding '${route.connectorRef}' (add one with rig gateway human set <id> binding.<n> "relay:${route.connectorRef}:file:<abs>/relay.env:secondary:handle=<alias>")`;
  if (binding.role !== "secondary") return `relay binding '${route.connectorRef}' must have role secondary, so Slack stays the person's primary channel`;
  if (!binding.handle) return `relay binding '${route.connectorRef}' needs a handle (the alias the text bridge posts replies as)`;
  return null;
}

/** Why a text route's connector refused a phone's alias (403 sender_not_bound): nobody has that alias there. The fix is
 *  the route's own secondary binding, never `rig gateway human add`, which rewrites the person's whole entry. */
export function textRouteSenderNotBound(connectorRef: string, handle: string): string {
  return `no person has the alias "${handle}" on the text route connector '${connectorRef}', so it was refused and nothing landed. ` +
    `Bind it as the person's secondary relay binding: rig gateway human set <entityId> binding.<n> "relay:${connectorRef}:file:<abs>/relay.env:secondary:handle=${handle}" ` +
    `(n: the slot of their '${connectorRef}' binding, or the number of bindings they have now to add one; rig gateway human show <entityId> lists them), ` +
    `then rig gateway human set <entityId> text-route ${connectorRef} if their route isn't on yet.`;
}

export type UpdateTextRoutesResult = { ok: true; path: string; file: TextRoutesFile; warnings: string[] } | { ok: false; error: string };

/** The one writer: read against the registered people, apply `change`, validate as a read does, write atomically. */
export function updateTextRoutesFile(
  change: (file: TextRoutesFile, people: readonly HumanFragment[]) => TextRoutesFile | string,
  home: string = getOpenRigHome(),
): UpdateTextRoutesResult {
  const people = projectHumans(home);
  if (!people.ok) return { ok: false, error: `can't check text routes against the person registry, which is invalid: ${people.error}` };
  const personIds = new Set(people.entities.map((entity) => entity.entityId));
  const current = readTextRoutesFile(home, personIds);
  if (!current.ok) return current;
  const next = change(structuredClone(current.file), people.entities);
  if (typeof next === "string") return { ok: false, error: next };
  const validated = validateTextRoutesFile(JSON.parse(JSON.stringify(next)), personIds);
  if (!validated.ok) return { ok: false, error: validated.error };
  if (validated.warnings.length > 0) return { ok: false, error: validated.warnings.join("; ") };
  const path = textRoutesPath(home);
  const written = atomicWrite(path, textRoutesFileBody(validated.file));
  return written.ok ? { ok: true, path, file: validated.file, warnings: current.warnings } : written;
}

/** `rig gateway human set <id> text-route <value>` and `text-route.<field> <value>`:
 *  - `text-route <connectorRef>` adds or replaces the route (filter urgent-only, content summary, not paused);
 *  - `text-route none` removes it;
 *  - `text-route.filter`, `text-route.content`, `text-route.paused` change one choice of an existing route. */
export function setTextRoute(entityId: string, field: string, value: string, home: string = getOpenRigHome()): UpdateTextRoutesResult {
  const sub = field === "text-route" ? null : field.startsWith("text-route.") ? field.slice("text-route.".length) : undefined;
  if (sub === undefined) return { ok: false, error: `not a text route field: ${field}` };
  return updateTextRoutesFile((file, people) => {
    const person = people.find((p) => p.entityId === entityId);
    if (!person) return `no registered person '${entityId}'`;
    const existing = file.routes[entityId];
    if (sub === null) {
      if (value === "none") { delete file.routes[entityId]; return file; }
      const route: TextRoute = { connectorRef: value.trim(), filter: existing?.filter ?? "urgent-only", content: existing?.content ?? "summary", paused: existing?.paused ?? false };
      const problem = textRouteBindingProblem(route, person);
      if (problem) return problem;
      file.routes[entityId] = route;
      return file;
    }
    if (!existing) return `${entityId} has no text route yet: set text-route <connectorRef> first`;
    if (sub === "filter") {
      if (!TEXT_ROUTE_FILTERS.includes(value as TextRouteFilter)) return `text-route.filter must be ${TEXT_ROUTE_FILTERS.join(" or ")}`;
      existing.filter = value as TextRouteFilter;
    } else if (sub === "content") {
      if (!TEXT_ROUTE_CONTENTS.includes(value as TextRouteContent)) return `text-route.content must be ${TEXT_ROUTE_CONTENTS.join(" or ")}`;
      existing.content = value as TextRouteContent;
    } else if (sub === "paused") {
      if (value !== "true" && value !== "false") return "text-route.paused must be true or false";
      existing.paused = value === "true";
    } else {
      return `unknown text route field '${sub}' (fields: filter, content, paused)`;
    }
    return file;
  }, home);
}
