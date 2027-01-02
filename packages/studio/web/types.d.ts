// The Studio UI's typed boundaries: the shapes that cross between the host, the shell and a place. No build: the
// .mjs files stay plain JavaScript; a file that opts in with `// @ts-check` names these through JSDoc (`import("…/types").Place`), and
// `npm run typecheck` (tsc --noEmit, jsconfig.json) checks them. Nothing here is shipped to the browser as code.

/** What ctx.api answers: the host's JSON, or { ok: false, status, why } for an HTTP failure (never thrown; web/shell/api.mjs). */
export interface ApiFailure { ok: false; status?: number; why?: string; outcome?: string; terminal?: boolean }
export interface ApiInit { method?: string; body?: unknown; signal?: AbortSignal; fresh?: boolean; headers?: Record<string, string> }
/** A read through this Studio's host. The answer's shape is the route's; a place names it where it reads it. */
export type ApiRead = (path: string, init?: ApiInit) => Promise<any>;

/** A place's own view state, kept per tab (sessionStorage) under the place's namespace. */
export interface PlaceStore {
  get(key: string, fallback?: any): any;
  set(key: string, value: unknown): void;
  /** Use the receiving place's same tab state for an explicit cross-place handoff. */
  forPlace?(place: string): PlaceStore;
}

/** The ctx every place gets (the shell's ctxFor, web/shell/app.mjs). */
export interface PlaceCtx {
  api: ApiRead;
  go(to: string, opts?: { replace?: boolean }): void;
  /** A link to any place's route, e.g. { agent: id }, { item: id }, { work: { view } }, { needs: { open } }. */
  href(target: Record<string, any>): string;
  /** This view keeps itself current: background changes never redraw it. */
  live?(): void;
  askAbout?(about: { item: string; agent?: string | null; ref?: string | null; title?: string }): void;
  peek?(target: Record<string, any>): void;
  readonly me?: unknown;
  /** Who signed in, as the account menu shows them, or null. */
  readonly viewer?: { email?: string; name?: string } | null;
  /** A door in front of this Studio (its info carries a Sign out): People invites in place and lists who can open it. */
  readonly behindDoor?: boolean;
  /** A door of the host's own (info.door): it admits, but serves none of the sign-in door's routes. */
  readonly ownDoor?: boolean;
  /** The viewer's role at the door ("owner", "collaborator", ...), "" with none. */
  readonly access?: string;
  /** The chosen person's id (the You menu), or null. */
  readonly person?: string | null;
  readonly lead: string | null;
  readonly workspace: string;
  /** The workspace as configured: the key for what this browser keeps per workspace. Never shown. */
  readonly workspaceKey?: string;
  /** What this Studio has set up (network): a place skips a read the Studio can't answer. */
  has?(capability: string): boolean;
  store: PlaceStore;
  badge?(n: number | string | null): void;
  /** openrig.ai's pages for this Studio (frame.mjs siteLinks): account, help, networks, plan, invite, addHosted, and its origin (site) and
   *  the network's id (net); "" when unknown. */
  readonly cloud?: Record<string, string>;
  /** This route has no sidebar (true) or has one again (false): the shell hides the column without touching the person's collapse choice. */
  sideless?(on: boolean): void;
  /** Draws the sidebar again in place; undefined once the route's signal has aborted. */
  refreshSidebar?(): Promise<unknown> | undefined;
  /** The shell's shared Needs-you watch (web/shell/needs-watch.mjs), where this Studio provides one. */
  readonly needsWatch?: {
    /** A read's other consumers. */
    add(fn: (d: any) => void): () => void;
    /** A read's start, before the fetch: a consumer captures the state the read begins under. */
    onStart?(fn: () => void): () => void;
    mount(): () => void;
    arm(on: boolean): void;
    readAll(): void;
    stop(): void;
  };
}

/** A place's parsed route: its own keys (agent, tab, view, item, open, …). */
export type Route = Record<string, any>;

/** A place module's default export (web/shell/registry.mjs lists them). Each draws into the element it's given, until its signal aborts. */
export interface Place {
  id: string;
  label: string;
  glyph: string;
  order: number;
  sideButton?: string;
  parse(segments: string[], params: Record<string, string>): Route | null;
  href(route?: Route): string;
  sidebar?(el: HTMLElement, route: Route, ctx: PlaceCtx, signal: AbortSignal): Promise<unknown> | unknown;
  main(el: HTMLElement, route: Route, ctx: PlaceCtx, signal: AbortSignal): Promise<unknown> | unknown;
  badge?(ctx: PlaceCtx, signal: AbortSignal): Promise<number | string | null | undefined>;
  /** The one drawer: the peek kinds this place draws (?peek=<kind>:<ref>); Files draws 'file'. */
  peekKinds?: string[];
  /** Of those, the kinds that sit beside the page rather than over it (an agent's chat beside an app): the sidebar folds for their room
   *  while one is open, and only its ✕ or Esc closes it, never a click on the page. */
  sideBySide?: string[];
  /** Draw a peek's body; for a kind, return its head ({ kind, name, filesHref?, fullHref? }), which the shell draws. */
  peek?(el: HTMLElement, target: any, ctx: PlaceCtx, signal: AbortSignal): Promise<PeekHead | unknown> | PeekHead | unknown;
  [extra: string]: unknown;
}

declare global {
  interface Window {
    /** The Apps place's operator panel for an own app's Set up (`await window.top.__collabShellPanel`): the panel's promise, never called. */
    __collabShellPanel?: Promise<unknown>;
  }
  // The places query only HTML they drew themselves (no SVG is queried), so a query or closest() defaults to HTMLElement. Where the code
  // needs more (an input's value, a button's disabled, a link's sheet) it says so with a JSDoc cast at that line.
  interface ParentNode {
    querySelector<E extends Element = HTMLElement>(selectors: string): E | null;
    querySelectorAll<E extends Element = HTMLElement>(selectors: string): NodeListOf<E>;
  }
  interface Element { closest<E extends Element = HTMLElement>(selectors: string): E | null }
}

/** Who an address is, for this viewer (server/places/lib/items.mjs classify). */
export type Who =
  | { kind: "you"; address: string }
  | { kind: "person"; address: string; name: string | null }
  | { kind: "agent"; address: string; name: string; rig: string }
  /** A person's own coding-agent conversation (Core's issued conversation-<hex>@kernel address); runtime: "Claude Code", "Codex" or null. */
  | { kind: "conversation"; address: string; runtime: string | null }
  | { kind: "unknown"; address: string };

/** One queue item as the host sends it (server/places/lib/items.mjs toItem, from a Core row). */
export interface Item {
  id: string;
  title: string | null;
  /** Core's permission ask: "<agent> asks to run:" and its command, drawn as code on the card. */
  permission?: { lead: string; command: string };
  /** A held reply (tags held-reply + question 'send'): the request it answers (for), its asker (a chat's, or read from that request), and
   *  the agent holding the words. */
  heldReply?: { for: string | null; asker: string | null; agent: string };
  /** A held reply its asker reads: only the wait, nothing to press. */
  heldWait?: boolean;
  network?: { from: string | null; fromId?: string; to?: string | null; toId?: string };
  /** Whoever asked has left (a network agent removed from its network, say): the server's words for the card's note. A Decline then tells
   *  nobody, and there's no one to ask. */
  senderGone?: { note: string };
  body: string | null;
  evidence: string | null;
  state: string;
  stateWords: string | null;
  open: boolean;
  assignee: Who;
  from: Who | null;
  answeredFor?: Who;
  handedTo: Who | null;
  /** A handed-on item's next item, when Core recorded one by id. */
  nextItem?: string | null;
  blockedOn: string | null;
  workstream: string | null;
  alsoIn: string[];
  project: string | null;
  mission: string | null;
  slice: string | null;
  reference: { ref: string; [k: string]: unknown } | null;
  ask: {
    intent: "decision" | "update" | null;
    questions: { id: string; question: string; options: { id: string; label: string; recommended: boolean }[] }[] | null;
    answers: Record<string, unknown> | null;
    detail: string | null;
    recorded: { text: string; at: string | null; by: Who | null; provenance: string | null; reply: string | null; via?: string; networkName?: string } | null;
  };
  delegatedDecision: { applicationId: unknown; by: Who; at: string | null; reason: string | null; choices: { question: string; chosen: string; options: { id: string; label: string }[] }[] } | null;
  revision: string | null;
  /** The ask as the person reads it apart from its answers (items.mjs askShape): a step's tick sends the one it drew. */
  shape?: string;
  urgency: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  answersRead: boolean;
  tour: boolean;
  layer: string;
  [extra: string]: unknown;
}

/** One agent in this Studio's roster (GET /api/studio/agents). */
export interface Agent {
  id: string;
  name: string;
  rig?: string;
  pod?: string;
  app?: string;
  state?: string;
  why?: string;
  capabilities?: { conversation?: boolean; terminal?: boolean; work?: boolean; [k: string]: boolean | undefined };
  about?: Record<string, any>;
  [extra: string]: unknown;
}
/** The drawer's head for a peek kind: 'KIND · name', then Open in Files (only when Files can open it) or Open full. */
/** back: what the drawer goes back to (an app's name), shown as "‹ <name>" in place of ✕ where the drawer is a sheet over the page (a phone). */
export type PeekHead = { kind?: string; name?: string; filesHref?: string; fullHref?: string; back?: string };
