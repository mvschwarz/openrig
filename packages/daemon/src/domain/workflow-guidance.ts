import { shellQuote as quote } from "../adapters/shell-quote.js";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { parse } from "yaml";
import { parseAddress, parseMarkdownSections, resolveAddress, slugifyHeader } from "./markdown-address.js";
import type { ContextPackLibraryService } from "./context-packs/context-pack-library-service.js";

type Mapping = Record<string, any>;
type Source = { kind: string; path: string; sha256: string; binding: "matches-bound" | "differs-from-bound" | "not-bound" };
type Component = { id: string; owner?: string; admission?: string };
export interface GuidanceInput {
  instanceId: string;
  contextRefs?: string[];
  binding?: Record<string, unknown> | null;
  stepId?: string;
  ownerSession?: string;
  packetId?: string;
  component?: string;
  full?: boolean;
  library?: ContextPackLibraryService;
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const mapping = (value: unknown, at: string): Mapping => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error(at + ": expected a mapping");
  return value as Mapping;
};
const string = (value: unknown, at: string): string => {
  if (typeof value !== "string" || !value.trim()) throw Error(at + ": expected non-empty text");
  return value;
};

type Edge = { from: string; to: string; when?: string };
type Manifest = { kind: string; path: string; document: Mapping };
export interface SdlcSelectionInput {
  contextRefs?: string[];
  binding?: Record<string, unknown> | null;
  stepId?: string;
}

/** The one authored SDLC selection resolver, shared by guidance and the scopes read: project -> mission -> one explicit slice.
 *  A narrower components list replaces the broader one and its edges; the catalog keeps the file that declared it. Reads only. */
export function resolveSdlcSelection(input: SdlcSelectionInput) {
  const unknowns: string[] = [], sources: Source[] = [], manifests: Manifest[] = [];
  const bound = Array.isArray(input.binding?.sources) ? input.binding.sources as Array<{kind: string; path: string; sha256: string}> : [];
  const refs = [...new Set([...(input.contextRefs ?? []), ...bound.filter(s => s.kind !== "slice").map(s => s.path)])];
  let components: Component[] = [], edges: Edge[] = [];
  let selectionSource: string | null = null, catalogSource: string | null = null, edgesSource: string | null = null, catalog: Mapping | null = null;
  let selected = false, invalid = false;
  let rawComponents: unknown, rawEdges: unknown = [];
  const readManifest = (kind: string, path: string) => {
    const text = readFileSync(path, "utf8"), sha256 = hash(text), prior = bound.find(s => resolve(s.path) === resolve(path));
    sources.push({kind, path, sha256, binding: !prior ? "not-bound" : prior.sha256 === sha256 ? "matches-bound" : "differs-from-bound"});
    const document = mapping(parse(text), path);
    manifests.push({kind, path, document});
    return document;
  };
  try {
    for (const kind of ["project", "mission"]) {
      const paths = refs.filter(ref => ref.endsWith("/" + kind + ".yaml"));
      if (paths.length > 1) throw Error("Multiple " + kind + " sources; select unambiguous authored context: " + paths.join(", "));
      if (paths[0]) readManifest(kind, paths[0]);
    }
    // Bound members are membership, not the active slice. Only an explicit
    // context or a legacy slice's exact executable identity establishes it.
    const slicePaths = refs.filter(ref => ref.endsWith("/slice.yaml"));
    if ((input.binding?.graphSource as Mapping | undefined)?.mode === "legacy-slices" && input.stepId) {
      for (const source of bound.filter(s => s.kind === "slice")) {
        const doc = mapping(parse(readFileSync(source.path, "utf8")), source.path);
        if ((doc.metadata?.id ?? dirname(source.path).split("/").at(-1)) === input.stepId) slicePaths.push(source.path);
      }
    }
    const slices = [...new Set(slicePaths)];
    if (slices.length > 1) throw Error("Active slice unknown: multiple explicit slice contexts: " + slices.join(", "));
    if (slices[0]) readManifest("slice", slices[0]);
    for (const source of manifests) {
      if (!("sdlc" in source.document)) continue;
      selected = true;
      const at = source.path + "#sdlc", sdlc = mapping(source.document.sdlc, at);
      if ("catalog" in sdlc) { catalog = sdlc.catalog; catalogSource = source.path; }
      if ("components" in sdlc) {
        rawComponents = sdlc.components; selectionSource = edgesSource = source.path;
        rawEdges = []; // Replacement never appends ancestor gates or edges.
      }
      if ("edges" in sdlc) { rawEdges = sdlc.edges; edgesSource = source.path; }
    }
    if (selected && !selectionSource) throw Error("Explicit SDLC selection has no components list; no default gates selected.");
    if (selected) {
      // Validate only the effective fields consumed below, not overridden advice.
      if (!Array.isArray(rawComponents)) throw Error(selectionSource + "#sdlc.components: expected a list");
      components = rawComponents.map(raw => {
        const c = mapping(raw, selectionSource + "#sdlc.components");
        return {id: string(c.id, selectionSource + "#sdlc.components.id"),
          ...(c.owner === undefined ? {} : {owner: string(c.owner, selectionSource + "#sdlc.components.owner")}),
          ...(c.admission === undefined ? {} : {admission: string(c.admission, selectionSource + "#sdlc.components.admission")})};
      });
      if (new Set(components.map(c => c.id)).size !== components.length) throw Error(selectionSource + "#sdlc.components: duplicate IDs");
      if (!Array.isArray(rawEdges)) throw Error("Effective sdlc.edges: expected a list");
      edges = rawEdges.map(raw => {
        const e = mapping(raw, "sdlc.edges");
        return {from: string(e.from, "sdlc.edges.from"), to: string(e.to, "sdlc.edges.to"),
          ...(e.when === undefined ? {} : {when: string(e.when, "sdlc.edges.when")})};
      });
    }
    for (const edge of edges) if (![edge.from, edge.to].every(id => components.some(c => c.id === id))) throw Error("SDLC edge names an unselected component: " + edge.from + " -> " + edge.to);
  } catch (error) { invalid = true; unknowns.push(String(error)); }
  return {selected, invalid, manifests, sources, selectionSource, edgesSource, catalogSource, catalog, components, edges, unknowns};
}
export type SdlcSelection = ReturnType<typeof resolveSdlcSelection>;

/** Resolves a valid selection's catalog and each selected component's addressed section. No fallback catalog. */
export function resolveSdlcCatalog(selection: SdlcSelection, library?: ContextPackLibraryService) {
  const unknowns: string[] = [], teaching: Array<Component & { address: string; text: string }> = [];
  const {catalogSource, components} = selection;
  let catalogPath: string | null = null, catalogHash: string | null = null;
  try {
    if (!selection.catalog || !catalogSource) throw Error("Selected SDLC catalog is missing; no fallback catalog chosen.");
    const catalog = mapping(selection.catalog, catalogSource + "#sdlc.catalog");
    const {ref, headerPath} = parseAddress(string(catalog.address, catalogSource + "#sdlc.catalog.address"));
    if (catalog.root !== undefined && catalog.root !== "repository") throw Error("Unknown SDLC catalog root: " + String(catalog.root));
    if (catalog.root === "repository") {
      const repository = execFileSync("git", ["-C", dirname(catalogSource), "rev-parse", "--show-toplevel"], {encoding:"utf8", stdio:["ignore","pipe","pipe"], timeout:2000}).trim();
      catalogPath = resolve(repository, ref);
    } else if (ref.startsWith("$OPENRIG_HOME/")) {
      if (!process.env.OPENRIG_HOME) throw Error("OPENRIG_HOME is unavailable for " + ref);
      catalogPath = join(process.env.OPENRIG_HOME, ref.slice("$OPENRIG_HOME/".length));
    } else if (isAbsolute(ref) || ref.startsWith("./") || ref.startsWith("../")) {
      catalogPath = resolve(dirname(catalogSource), ref);
    } else {
      // Existing library owns pack refs. Unmatched refs are paths relative
      // to the declaring manifest, never daemon cwd.
      const entry = library?.list().filter(e => ref.startsWith(e.relativePath + "/")).sort((a,b) => b.relativePath.length - a.relativePath.length)[0];
      if (entry) {
        const file = ref.slice(entry.relativePath.length + 1);
        if (!entry.files.some(f => f.path === file)) throw Error(ref + ": file is not declared by the context pack");
        catalogPath = library!.resolveFileWithinPack(entry, file);
      } else catalogPath = resolve(dirname(catalogSource), ref);
    }
    catalogPath = realpathSync(catalogPath);
    const text = readFileSync(catalogPath, "utf8"); catalogHash = hash(text);
    // Preserve prose verbatim; only address uniqueness matters to this reader.
    resolveAddress(text, headerPath);
    const sections = parseMarkdownSections(text).filter(s => headerPath.every((p,i) => s.headerPath[i] === p));
    for (const c of components) {
      const candidates = sections.filter(s => slugifyHeader(s.title) === slugifyHeader(c.id));
      if (candidates.length !== 1) { unknowns.push(catalog.address + ": component " + c.id + " missing or ambiguous"); continue; }
      const section = candidates[0]!;
      teaching.push({...c, address: catalogPath + "#" + section.headerPath.join("/"), text: section.text});
    }
  } catch (error) { unknowns.push("SDLC catalog unavailable: " + String(error)); }
  return {catalogPath, catalogHash, teaching, unknowns};
}

export type SdlcLevel = "project" | "mission" | "slice";
/** Core's resolved selection as the scopes read returns it. */
export interface SdlcSelectionRead {
  status: "selected" | "part-a" | "unknown";
  level: SdlcLevel | null;
  source: string | null;
  components: Component[];
  edges: Edge[];
  catalog: { address: string | null; root?: string; level: SdlcLevel | null; source: string; path: string | null } | null;
  sources: Array<{ kind: string; path: string }>;
  unknowns: string[];
  basis: string;
}

/** The effective selection for display, without a workflow instance: the shared resolver, never the guidance renderer.
 *  Selection is advice, not a cursor: no step, position or tier is derived, and nothing is written. `gaps` are problems
 *  found while locating the chain (an unresolved project); any gap or unknown means status unknown, never Part A. */
export function readSdlcSelection(input: { contextRefs: string[]; library?: ContextPackLibraryService; gaps?: string[] }): SdlcSelectionRead {
  const s = resolveSdlcSelection({contextRefs: input.contextRefs});
  const resolved = s.selected && !s.invalid ? resolveSdlcCatalog(s, input.library) : null;
  const unknowns = [...(input.gaps ?? []), ...s.unknowns, ...(resolved?.unknowns ?? [])];
  const levelOf = (file: string | null) => (s.sources.find(m => m.path === file)?.kind ?? null) as SdlcLevel | null;
  const named = (file: string | null) => levelOf(file) + " (" + file + ")";
  const raw = s.catalog && typeof s.catalog === "object" && !Array.isArray(s.catalog) ? s.catalog : null;
  const status = unknowns.length ? "unknown" : s.selected ? "selected" : "part-a";
  return {
    status, level: levelOf(s.selectionSource), source: s.selectionSource,
    // A malformed selection has no effective components; a valid one stays readable when only its catalog is unresolved.
    components: s.invalid ? [] : s.components, edges: s.invalid ? [] : s.edges,
    catalog: s.catalogSource ? {address: typeof raw?.address === "string" ? raw.address : null, ...(typeof raw?.root === "string" ? {root: raw.root} : {}),
      level: levelOf(s.catalogSource), source: s.catalogSource, path: resolved?.catalogHash ? resolved.catalogPath : null} : null,
    sources: s.sources.map(({kind, path}) => ({kind, path})),
    unknowns,
    basis: status === "unknown" ? "Not resolved: " + unknowns[0] + (unknowns.length > 1 ? " (and " + (unknowns.length - 1) + " more)" : "")
      : status === "part-a" ? "No SDLC composition in " + (s.sources.length ? s.sources.map(m => m.kind + ".yaml").join(", ") : "any manifest (none present)") + "; Part A applies."
      : "Components from " + named(s.selectionSource) + (s.edgesSource && s.edgesSource !== s.selectionSource ? "; edges from " + named(s.edgesSource) : "")
        + "; catalog from " + named(s.catalogSource) + ".",
  };
}

/** Current authored advice. No component cursor, scheduler, cache or adoption write. */
export function readWorkflowGuidance(input: GuidanceInput) {
  const selection = resolveSdlcSelection(input);
  const {selected, sources, manifests, selectionSource, catalogSource, catalog, components, edges} = selection;
  const unknowns = [...selection.unknowns], stories: Array<{ address: string; text: string }> = [];
  const command = "rig workflow guidance " + quote(input.instanceId) + (input.packetId ? " --packet " + quote(input.packetId) : "");

  if (selected) for (const source of manifests) {
    try {
      const ref = source.document.composition?.[source.kind + "_markdown"]?.spec ?? "SPEC.md";
      const address = resolve(dirname(source.path), string(ref, source.path + ": spec"));
      const text = readFileSync(address, "utf8");
      const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      const intent = frontmatter ? parse(frontmatter[1]!)?.intent : undefined;
      stories.push({address: address + (typeof intent === "string" ? " (frontmatter intent)" : "#intent"),
        text: typeof intent === "string" ? intent : resolveAddress(text, ["intent"]).text});
    } catch (error) { unknowns.push(source.path + ": original intent unavailable: " + String(error)); }
  }
  let catalogPath: string | null = null, catalogHash: string | null = null;
  let teaching: Array<Component & { address: string; text: string }> = [];
  if (selected && !selection.invalid) {
    const resolved = resolveSdlcCatalog(selection, input.library);
    ({catalogPath, catalogHash, teaching} = resolved);
    unknowns.push(...resolved.unknowns);
  }
  const owned = teaching.filter(c => c.owner === input.ownerSession);
  const relevant = input.component ? teaching.filter(c => c.id === input.component) : owned;
  if (input.component && !relevant.length) unknowns.push("Requested component is not available in the effective selection: " + input.component);
  const expanded = input.full ? (input.component ? relevant : (owned.length ? owned : teaching)) : (input.component ? relevant : owned.length ? owned : teaching).slice(0,1);
  const position = "UNKNOWN: component position is not authored. Exact owner matches establish relevance, not a stage; choose from selected components and explicit edges using current evidence. Array order is presentation only.";
  const blocks = [
    ...unknowns.map(u => "UNKNOWN: " + u),
    selected ? "Selected SDLC advice from " + selectionSource + "; catalog from " + catalogSource + ": " + catalog?.address : "No SDLC composition selected in the available authored context.",
    ...(selected ? ["Current authored advice; component prose is not an adopted executable snapshot. Binding status: " + sources.map(s => s.kind + "=" + s.binding).join(", ") + ". Inspect/adopt YAML changes with rig workflow revise " + quote(input.instanceId) + ".", "Original story:", ...stories.map(s => s.address + "\n" + s.text),
      position,
      "Selected components" + (components.length > 20 && !input.full ? " (first 20 of " + components.length + ")" : "") + ": " + (input.full ? components : components.slice(0,20)).map(c => c.id + (c.owner ? " owner=" + c.owner : " owner=unknown") + (c.admission ? " admission=" + c.admission : "")).join("; "),
      ...(expanded.length ? expanded.map(c => "Selected teaching preview " + c.id + (input.component ? " (explicit component choice), " : owned.length ? " (owner match; not process position), " : " (menu preview; owner relevance unknown), ") + c.address + "\n" + c.text) : ["No exact owner match for " + (input.ownerSession ?? "unknown owner") + "; choose a selected component explicitly to expand."]),
      "Authored edges: " + (edges.length ? (input.full ? edges : edges.slice(0,20)).map(e => e.from + " -> " + e.to + (e.when ? " when " + e.when : "")).join("; ") : "none; do not infer dependencies"),
      "Selection sources: " + sources.map(s => s.path + " sha256=" + s.sha256 + " " + s.binding).join("; "),
      "Referenced teaching: " + catalogPath + " sha256=" + catalogHash + ". Current authored advice, not a bound executable snapshot. YAML edits require inspection/adoption with rig workflow revise " + quote(input.instanceId) + "; catalog prose refreshes on read and does not revise the graph."] : []),
  ];
  // Omit whole blocks, never cut a Stop/Skip caveat into a misleading fragment.
  const lines: string[] = []; let omitted = false, size = 0;
  for (const block of blocks) {
    const rendered = block.split("\n").map(line => "Workflow method: " + line);
    if (!input.full && size + rendered.join("\n").length > 5600) { omitted = true; continue; }
    lines.push(...rendered); size += rendered.join("\n").length;
  }
  const expansionCommand = command + " --full" + (input.component ? " --component " + quote(input.component) : "");
  lines.push("Workflow method: " + (omitted ? "Some complete blocks omitted by the compact budget. " : "") + "Expand relevant teaching: " + expansionCommand + "; select another with --component <id>. Read authored caveats and edges before adapting; advice grants no extra assignment.");
  return {state: unknowns.length ? "unknown" : selected ? "selected" : "unselected", selectionSource, catalogSource, catalogPath, catalogHash,
    sources, position, ownerSession: input.ownerSession ?? null, unknowns, expansionCommand, lines,
    ...(input.full ? {stories, components, edges, teaching: expanded} : {})};
}
