// <openrig-shell>: OpenRig's shared app shell. A generic, framework-free custom element with no dependencies: a header with the O mark,
// the network chooser, Help and the account button; a tool strip; a sidebar; the main area and a drawer slot, the same on every place (the
// one Studio shell, since kit 1.8.0). It knows no product, address, account or words of its own
// beyond a few overridable labels; the page that uses it passes everything in. Consumers may pin a byte-for-byte copy of this file.
//
// ## Layout (wide)
//   header:  [O mark + product name (slot "brand" replaces both)] [the network chooser] ............ [slot "help"] [slot "header-actions"]
//   frame:   <nav> tool strip (slot "tools")  |  sidebar: <nav> holding slots "sidebar" and "rail"  |  <main> (default slot)
//   drawer:  slot "drawer", after the frame: the consumer's own drawer element (e.g. the kit's <or-drawer>), which places itself.
// The header is 52px, the tool strip 44 (icons only; each label shows beside its icon on hover or focus; [tool-labels]: 72, an icon over an
// 11px label), the sidebar 256 (--or-topbar, --or-toolstrip, --or-sidebar). A
// region with nothing in it isn't drawn: no tools, no strip; nothing in the sidebar, no sidebar. The frame is full width; --ors-wrap caps it.
//
// ## Layout (narrow: below 760px of the element's own width; attribute `breakpoint` changes it)
//   The header is the O mark (no product name), the chooser filling the row, and the header actions (Help is wide only). The tool strip
//   becomes a 64px bottom bar: up to five sections show as they are; six or more show the first four, then a "More" button that opens the
//   rest as a sheet above the bar. The element marks those items with `data-ors-more` (its only write to the consumer's nodes) and clears
//   it when wide. The open section has a 2px bar above it. The sidebar isn't shown: a phone page drills down in the main area instead. A
//   consumer that still wants it behind a menu button sets `narrow-menu` (the 1.7 behaviour). The chooser's list opens under the header
//   across its width (inside the gutters). Tables stacking at phone width is the page's job.
//
// ## Attributes
//   place-name       The current network's (or place's) name, shown on the chooser.
//   place-state      The chooser dot: "ok" (green), "wait" (amber), "bad" (red), "idle" (grey), "off" or "none" (a hollow ring),
//                    "hidden" (no dot at all, and no space for one: a place that isn't one network, such as a list of them; 1.38.2). Unset:
//                    the place-kind colour (1.7.x). "idle" (last known) also greys the name (1.16.1).
//   no-network       Present: the chooser says there is no network (a self-hosted machine with none): the words of `no-network-label`
//                    (default "No network") and a hollow dot. place-name is ignored while it's set. With places slotted (e.g. "Create a
//                    network"), it is still a button that opens them.
//   no-network-label The words for no-network. Default "No network".
//   place-kind       "network" | "studio" | "rig". Picks the band's colour, and the chooser dot's when place-state is unset.
//   place-label      The sidebar band's whole text (1.7.x). The Studio app draws no band: leave it empty there. Empty: no band.
//   product          The product's name beside the O mark (e.g. "Studio"), wide only. Ignored when slot "brand" is used.
//   home-href        Where the O mark links. Default "/".
//   home-label       The mark's accessible name. Default "OpenRig", then the product's name.
//   rail-label       The sidebar <nav>'s aria-label. Default "Navigation".
//   tools-label      The tool strip <nav>'s aria-label. Default "Sections".
//   more-label       The narrow bar's More button: its visible text. Default "More".
//   switcher-label   Extra accessible text on the chooser button, after the name. Default "Switch network".
//   places-label     The chooser list's <nav> aria-label. Default "Networks".
//   menu-label       The narrow-width menu button's accessible name (with narrow-menu). Default "Menu".
//   breakpoint       The width in CSS px below which the frame folds. Default 760.
//   narrow-menu      Present: narrow, the sidebar folds behind a menu button in the header (1.7.x). Absent (1.8.0 on): no sidebar when narrow.
//   places-open      Reflected state: present while the chooser's list is open. Setting or removing it opens or closes the list.
//   rail-open        Reflected state: present while the folded sidebar is shown (narrow with narrow-menu only).
//   more-open        Reflected state: present while the narrow bar's More sheet is open. Setting or removing it opens or closes it.
//   sidebar-collapsed  Present: the sidebar is hidden at wide widths (the consumer's own collapse control sets it, or toggleSidebar()).
//   narrow           Reflected state, set by the element from its measured width. Read it; don't set it.
//   narrow-headless  Present (1.36.0): narrow, the shell draws no header. The consumer draws its own one row (an open app's bar, say), with a
//                    button that calls toggleRail(); the folded sidebar then opens with the network chooser at its top. Wide, no effect.
//   keyboard         Reflected state (1.36.0): narrow, while an on-screen keyboard is up (the visual viewport is more than 150px short of
//                    the window at normal zoom), or (1.36.2) while a text field of this page has focus on a touch screen. The bottom bar
//                    isn't drawn meanwhile. Read it; don't set it.
//   has-tools, has-sidebar  Reflected state: whether those regions have anything in them. Read them; don't set them.
//   topline          Present (1.40.0): the header is one "where you are" line: the mark (no product name), slot "crumbs-lead" and a "›",
//                    the chooser, slot "crumbs"; at the right, slot "from" before Help. Narrow: only a slotted [data-back] crumb ("‹ <parent>")
//                    and the current one ([aria-current]; else the chooser), each at least 40px tall; "crumbs-lead" and "from" aren't shown.
//   has-lead, has-crumbs, has-deep, has-from  Reflected state (1.40.0): whether those parts have anything (has-deep: a crumb that isn't
//                    a back link or a separator). Read them; don't set them.
//
// ## Slots
//   brand            Replaces the shell's own O mark and product name, top left. Leave it empty for the app header.
//   crumbs-lead      (1.40.0, with topline) Before the chooser: the level above the network (e.g. an <a> "My networks").
//   crumbs           (1.40.0, with topline) After the chooser: the levels below it, outermost first, as <a>/<button> items with
//                    <span class="ors-sl">›</span> between them; the current one carries aria-current="page"; one [data-back] <a> ("‹") is
//                    the narrow back link (hidden wide).
//   from             (1.40.0, with topline) At the right, before Help: where the page is looked at from (e.g. "on openrig.ai", or a
//                    "Viewing from <b>machine</b> ⌄" button and its menu). Wide only; narrow, put it in the chooser's list.
//   help             Top right, before the actions (e.g. a Help link). Wide only. A slotted <a> takes the header's link look.
//   header-actions   Top right, last (e.g. the account button: the kit's .or-avatar).
//   places           The chooser's list: the consumer's links (networks, never machines). Each top-level slotted <a>/<button> is styled as
//                    a list item ([aria-current] marks the open one), an <h2>/<h3>/[role=heading] as a small label, an <hr>/[role=separator]
//                    as a line. Anything deeper is the consumer's to style. With nothing in this slot the chooser shows the plain name.
//   tools            The place's sections: slotted <a>/<button>, each an icon (e.g. <or-icon size="20">) over its short label, and an
//                    optional count (<span class="or-badge">, kit components.css places it). [aria-current=page] or [aria-current=true]
//                    marks the open one. A section with nothing behind it shouldn't be slotted at all.
//   sidebar          The open section's own navigation: the kit's sidebar tree (.or-tree), or slotted <a>/<button> items
//                    ([aria-current] marks the open one), <h2>/<h3>/[role=heading] group labels, <hr>/[role=separator] lines.
//   rail             The same as "sidebar" (its earlier name; both may be used, in that order).
//   sidebar-foot     Pinned to the sidebar's bottom with a line above (1.15.0), e.g. an "Add a location" action: slotted <a>/<button> items,
//                    styled as the sidebar's. While the sidebar scrolls it stays in view; narrow, it follows the list. Empty: not drawn.
//   drawer           The consumer's drawer element, outside the frame. The shell only gives it a place; the drawer draws itself.
//   (default)        The page's content, inside <main>. Don't put another <main> in it.
//   Retired in 1.8.0: "ask" (the header has no "Ask your lead" now). Anything slotted there isn't shown.
//
// ## Events (all bubble and are composed)
//   openrig-shell-place-open    The chooser's list opened.
//   openrig-shell-place-close   The chooser's list closed. detail: { reason: "toggle" | "escape" | "outside" | "activate" | "attribute" }.
//   openrig-shell-rail-toggle   The folded sidebar opened or closed (narrow-menu). detail: { open: boolean }.
//   openrig-shell-more-toggle   The narrow bar's More sheet opened or closed. detail: { open: boolean }.
//   openrig-shell-navigate      A plain click on the O mark or a slotted places, tools, sidebar or rail link. detail: { href, from: "home" |
//                               "places" | "tools" | "rail" } ("rail" for the sidebar's and its foot's links too). Cancelable: a page with its own router
//                               calls preventDefault() and navigates itself; otherwise the link navigates.
//
// ## Custom property it sets (1.36.0)
//   --ors-vvh        On the element itself: the visual viewport's height in px, kept current. A page sizes a full-height area (an app's
//                    frame) from it, so an iPhone keyboard doesn't cover the area's lower part (100dvh doesn't shrink for the keyboard).
//
// ## What the shell is not
// Presentation only: it draws the frame and reports intent. It holds no daemon, auth, router or iframe logic, and never fetches.
//
// ## Methods
//   openPlaces(), closePlaces(), toggleRail(force?), toggleMore(force?), toggleSidebar(force?)
//
// ## Styling
// Shadow DOM with slots, so a framework's server-rendered children are never moved (React hydration and plain innerHTML renders both stay
// intact), and the shell's own styles can't leak into the page or be broken by it. It is themed by:
//   - OpenRig's token names (--or-base, --or-panel, --or-raised, --or-text, --or-text-2, --or-muted, --or-placeholder, --or-line, --or-signal,
//     --or-mark, --or-nav-active, --or-control-ring, --or-control-ring-open, --or-popover, --or-selected, --or-selected-ring, the status
//     colours, --or-sans, --or-mono, --or-space-*, --or-radius-*, --or-focus, --or-topbar, --or-toolstrip, --or-sidebar), read through the
//     shadow boundary with the kit's app values as fallbacks, so it looks right with or without the host's token file;
//   - its own: --or-place-network (default the signal colour), --or-place-studio (default #5ec4b6), --or-place-rig (default muted),
//     --ors-side (sidebar width, default --or-sidebar), --ors-gutter (16px), --ors-wrap (max content width, default 100%);
//   - ::part() names: header, home, brand, help, actions, menu-button, frame, tools, more-button, side, switcher, switcher-button, places,
//     band, rail (the sidebar's nav), main, drawer. ("ask" is retired.)
// Dark only. Focus rings come only from :focus-visible.
//
// Before the element is defined, its children render unstyled in the light DOM. A server-rendered page can hide that moment with
// `openrig-shell:not(:defined) { visibility: hidden; }`.
//
// ## Example: a Studio page (plain ES modules)
//   <script type="module" src="/kit/openrig-shell.mjs"></script>   (shipped in the kit release since 1.7.0)
//   <openrig-shell product="Studio" place-name="Example network" place-state="ok" rail-label="Agents">
//     <a slot="help" href="/help">Help</a>
//     <button slot="header-actions" class="or-avatar" type="button" aria-label="Account">S</button>
//     <h2 slot="places">Your networks</h2>
//     <a slot="places" href="/" aria-current="page">Example network</a>
//     <hr slot="places">
//     <a slot="places" href="https://network.example/">My networks</a>
//     <a slot="tools" href="/" ><or-icon name="home" size="20"></or-icon><span>Home</span></a>
//     <a slot="tools" href="/agents" aria-current="page"><or-icon name="agents" size="20"></or-icon><span>Agents</span></a>
//     <a slot="tools" href="/needs"><or-icon name="needs-you" size="20"></or-icon><span>Needs you</span><span class="or-badge">2</span></a>
//     <div slot="sidebar">…a search field and the kit's .or-tree…</div>
//     <or-drawer slot="drawer" mode="beside" …></or-drawer>
//     <div id="studio">…the place's own content…</div>
//   </openrig-shell>
//   A self-hosted machine with no network: <openrig-shell product="Studio" no-network>…</openrig-shell>.
//
// ## Example: a network page (React / Next.js; children are server-rendered, the element upgrades on the client)
//   // a client component imports the file once:  useEffect(() => { import("../kit/openrig-shell.mjs"); }, []);
//   <openrig-shell product="Studio" place-name={net.name} place-state="ok" rail-label="Network">
//     <a slot="help" href="/help">Help</a><AccountButton slot="header-actions" … />
//     {nets.map((n) => <a key={n.id} slot="places" href={n.href} aria-current={n.current ? "page" : undefined}>{n.name}</a>)}
//     <a slot="tools" href="/agents" aria-current="page"><Icon name="agents" />Agents</a>
//     <section>…the view…</section>
//   </openrig-shell>

const TAG = "openrig-shell";
const SVG_NS = "http://www.w3.org/2000/svg";
const KINDS = new Set(["network", "studio", "rig"]);
const DEFAULT_BREAKPOINT = 760;
// How far the visual viewport must fall short of the window before it's taken for an on-screen keyboard: more than a browser's own
// toolbar ever takes (about 100px), less than any phone keyboard (about 260px and up).
const KEYBOARD_PX = 150;
// A field that brings up an on-screen keyboard (1.36.2): text inputs, text areas and editable text, not a checkbox, a button or a picker.
const TYPES_TEXT = (n) => !!n && n.nodeType === 1 && ((n.localName === "textarea" && !n.disabled && !n.readOnly) || n.isContentEditable === true
  || (n.localName === "input" && !n.disabled && !n.readOnly && /^(?:text|search|email|url|tel|password|number|)$/.test(String(n.getAttribute?.("type") ?? "").toLowerCase())));
let uid = 0;

// Lucide paths (ISC): chevron-down and menu, stroked in the text colour.
const ICONS = { chevron: ["m6 9 6 6 6-6"], menu: ["M4 5h16", "M4 12h16", "M4 19h16"], more: ["M5 12h.01", "M12 12h.01", "M19 12h.01"] };
// The OpenRig O mark: the wordmark's first path (kit wordmark.mjs WORDMARK_PATHS[0]; a test keeps the two equal), drawn in --or-mark.
export const MARK_PATH = "M306.0 -14.0Q426.0 -14.0 495.0 59.5Q564.0 133.0 564.0 272.0V428.0Q564.0 563.0 495.0 638.5Q426.0 714.0 306.0 714.0Q186.0 714.0 117.0 638.5Q86.79292297363281 605.4473266601562 69.80999755859375 560.9911499023438L198.7979278564453 531.2119750976562Q211.2019805908203 556.6514892578125 233.0 573.0Q261.0 594.0 306.0 594.0Q351.0 594.0 378.5 573.0Q406.0 552.0 419.0 516.0Q432.0 480.0 432.0 436.0V264.0Q432.0 194.0 405.0 150.0Q378.0 106.0 306.0 106.0Q234.0 106.0 207.0 150.0Q180.0 194.0 180.0 264.0V436.0Q180.0 456.5721130371094 182.7324981689453 475.3953552246094L54.454036712646484 505.0107727050781Q48.0 469.2881164550781 48.0 428.0V272.0Q48.0 133.0 117.0 59.5Q186.0 -14.0 306.0 -14.0Z";
const MARK_VIEWBOX = "8 -754 596 808";
// The narrow bar's sections before More (up to five show as they are; six or more, the first four plus More).
const BAR = 4;

const CSS = `
:host {
  --_bg: var(--or-base, #121211); --_panel: var(--or-panel, #181816); --_raised: var(--or-raised, #1f1f1c); --_ink: var(--or-text, #eeeae2);
  --_muted: var(--or-muted, #9d9a91); --_line: var(--or-line, #2a2a26); --_signal: var(--or-signal, #f39a4a);
  --_text2: var(--or-text-2, #c9c6bd); --_nav: var(--or-nav-active, #23231f); --_sel: var(--or-side-selected, #1f1f1c);
  --_cring: var(--or-control-ring, #34342f); --_cring-open: var(--or-control-ring-open, #4a4a42); --_ph: var(--or-placeholder, #8d8a82);
  --_pop: var(--or-popover, #1d1d1a); --_selected: var(--or-selected, #262622); --_sring: var(--or-selected-ring, #3d3d36);
  --_mark: var(--or-mark, #ffb84d);
  --_sans: var(--or-sans, "Helvetica Neue", Helvetica, Arial, -apple-system, sans-serif);
  --_mono: var(--or-mono, "SF Mono", Menlo, monospace);
  --_s1: var(--or-space-1, 4px); --_s2: var(--or-space-2, 8px); --_s3: var(--or-space-3, 12px); --_s4: var(--or-space-4, 16px);
  --_s5: var(--or-space-5, 24px); --_s6: var(--or-space-6, 32px);
  --_rc: var(--or-radius-card, 6px); --_rk: var(--or-radius-control, 4px); --_rl: var(--or-radius-lg, 8px);
  --_focus: var(--or-focus, 3px solid var(--or-signal, #f39a4a));
  --_gutter: var(--ors-gutter, 16px); --_side: var(--ors-side, var(--or-sidebar, 256px)); --_head: var(--ors-head, var(--or-topbar, 52px));
  --_kind: var(--_line); --_dot: var(--_kind); --_dot-ring: transparent;
  display: block; box-sizing: border-box; min-height: 100%; background: var(--_bg); color: var(--_ink);
  font: 400 var(--or-body-size, 15px)/var(--or-body-lh, 22px) var(--_sans); color-scheme: dark; -webkit-font-smoothing: antialiased;
}
:host([place-kind="network"]) { --_kind: var(--or-place-network, var(--_signal)); }
:host([place-kind="studio"]) { --_kind: var(--or-place-studio, #5ec4b6); }
:host([place-kind="rig"]) { --_kind: var(--or-place-rig, var(--_muted)); }
/* The chooser's dot (app): the network's state, filled; no network (or offline), a hollow ring. */
:host([place-state="ok"]) { --_dot: var(--or-ok, #a6d189); }
:host([place-state="wait"]) { --_dot: var(--or-wait, #e5c07b); }
:host([place-state="bad"]) { --_dot: var(--or-danger, #e5907b); }
:host([place-state="idle"]) { --_dot: var(--or-idle, #5d5b55); }
/* 1.16.1: "idle" is a network shown as last known (the site out of reach): its name takes the muted ink too, not only the dot. */
:host([place-state="idle"]) .ors-label { color: var(--_muted); }
:host([place-state="off"]), :host([place-state="none"]), :host([no-network]) { --_dot: transparent; --_dot-ring: var(--_ph); }
:host([place-state="hidden"]) .ors-dot { display: none; }
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
:focus { outline: none; }
:focus-visible { outline: var(--_focus); outline-offset: 2px; border-radius: var(--_rk); }
.ors-wrap { width: min(var(--ors-wrap, 100%), 100%); margin-left: auto; margin-right: auto; padding-left: var(--_gutter); padding-right: var(--_gutter); }
/* The header: 52px, 0 16px, items 14px apart, a 1px line under it. */
.ors-head { display: flex; align-items: center; gap: 14px; min-height: var(--_head); box-shadow: inset 0 -1px 0 var(--_line); }
:host([narrow]) .ors-head { gap: 10px; padding-left: var(--_s3); padding-right: var(--_s3); }
.ors-head .ors-brand { flex: none; }
.ors-head .ors-switch { flex: 0 1 auto; min-width: 0; }
.ors-head .ors-actions { flex: none; }
/* Narrow: the chooser takes the room; the mark and the actions keep their own size. */
:host([narrow]) .ors-head .ors-switch { flex: 1 1 auto; }
.ors-brand { display: flex; align-items: center; min-width: 0; }
.ors-home { display: flex; align-items: center; gap: 9px; color: var(--_ink); text-decoration: none; border-radius: var(--_rk); }
.ors-mark { display: block; flex: none; width: 16px; height: 22px; fill: var(--_mark); }
.ors-product { font-size: 15px; line-height: 22px; white-space: nowrap; }
/* 1.26.0: narrow, the product's own name stays (which Studio you're in), without the word "Studio" before it, cut with an
   ellipsis when it's long; a product with no name of its own still folds away. */
:host([narrow]) .ors-home { min-width: 0; }
:host([narrow]) .ors-product { min-width: 0; max-width: 46vw; overflow: hidden; text-overflow: ellipsis; font-size: 0.87em; line-height: 20px; color: var(--_text2); }
:host([narrow]) .ors-product:not(.named), :host([narrow]) .ors-product-kind, :host([narrow]) .ors-product-sep { display: none; }
.ors-actions { margin-left: auto; display: flex; align-items: center; gap: var(--_s4); min-width: 0; }
.ors-help { display: flex; align-items: center; gap: var(--_s4); }
:host([narrow]) .ors-help { display: none; }
.ors-help ::slotted(a), .ors-actions > ::slotted(a) { color: var(--_text2); font-size: 14px; line-height: 20px; text-decoration: none; }
.ors-help ::slotted(a:hover), .ors-help ::slotted(a:focus-visible), .ors-actions > ::slotted(a:hover), .ors-actions > ::slotted(a:focus-visible) { color: var(--or-signal, #f39a4a); }   /* 1.14.2: one header: second ink, accent on hover or focus */
.ors-btn { display: inline-flex; align-items: center; justify-content: center; gap: var(--_s2); margin: 0; padding: 0; border: 0;
  background: none; color: inherit; font: inherit; cursor: pointer; }
.ors-icon { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
.ors-menu { width: 40px; height: 40px; margin-left: calc(-1 * var(--_s2)); border-radius: var(--_rk); color: var(--_ink); }
.ors-menu .ors-icon { width: 20px; height: 20px; }
.ors-menu:hover { background: var(--_panel); }
/* The frame: the tool strip 72, the context sidebar 256 and the main area as full-height columns split by 1px lines,
   no gaps; the main area padded 22x26. The frame spans the width (the gutter is the columns' own padding). */
.ors-frame { display: grid; grid-template-columns: auto var(--_side) minmax(0, 1fr); gap: 0; align-items: stretch; padding: 0;
  min-height: calc(100vh - var(--_head)); }
.ors-frame.ors-wrap { padding-left: 0; padding-right: 0; }
:host(:not([has-tools])) .ors-frame { grid-template-columns: var(--_side) minmax(0, 1fr); }
:host(:not([has-sidebar])) .ors-frame, :host([sidebar-collapsed]:not([narrow])) .ors-frame { grid-template-columns: auto minmax(0, 1fr); }
:host(:not([has-tools]):not([has-sidebar])) .ors-frame, :host(:not([has-tools])[sidebar-collapsed]:not([narrow])) .ors-frame { grid-template-columns: minmax(0, 1fr); }
:host(:not([has-tools])) .ors-tools { display: none; }
:host(:not([has-sidebar])) .ors-side, :host([sidebar-collapsed]:not([narrow])) .ors-side, :host([narrow]:not([narrow-menu])) .ors-side { display: none; }
:host([narrow]) .ors-frame { grid-template-columns: minmax(0, 1fr); gap: var(--_s4); min-height: 0; padding-top: var(--_s4); padding-bottom: calc(64px + var(--_s4) + env(safe-area-inset-bottom, 0px)); }
:host([narrow]:not([has-tools])) .ors-frame { padding-bottom: var(--_s6); }
/* The tool strip: 10x6 in, items 4 apart, each an icon over an 11px label, 8/7 in, 6px corners; the open one on nav-active.
   It stays in view on a long page (since 1.7.0): sticky, at most the viewport tall, scrolling inside when longer. */
.ors-tools { position: sticky; top: 0; max-height: calc(100vh - var(--_head)); overflow-y: auto; display: flex; flex-direction: column; gap: 4px; width: var(--or-toolstrip, 72px); min-width: 0; padding: 10px 6px; box-shadow: inset -1px 0 0 var(--_line); }
.ors-tools ::slotted(a), .ors-tools ::slotted(button) {
  position: relative; box-sizing: border-box; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 4px;
  margin: 0; padding: 8px 0 7px; border: 0; border-radius: var(--_rc); background: none; color: var(--_text2);
  font: 400 11px/14px var(--_sans); text-align: center; text-decoration: none; cursor: pointer; overflow-wrap: anywhere;
}
.ors-tools ::slotted(a:hover), .ors-tools ::slotted(button:hover) { background: var(--_nav); color: var(--_ink); }
.ors-tools ::slotted([aria-current="page"]), .ors-tools ::slotted([aria-current="true"]) { background: var(--_nav); color: var(--_ink); }
.ors-tools ::slotted([hidden]) { display: none !important; }
/* 1.33.0 (one strip for Studio and the network): a wide screen's strip is icons only, 44px; each section's name shows beside
   its icon on hover or keyboard focus (the link's label, a span after its icon, styled by components.css), placed by this element.
   [tool-labels] keeps the 72px icon-over-label strip. A phone's bottom bar is unchanged. */
:host(:not([narrow]):not([tool-labels])) .ors-tools { width: var(--or-toolstrip-compact, 44px); padding: 8px 4px; z-index: 20; }
:host(:not([narrow]):not([tool-labels])) .ors-tools ::slotted(a), :host(:not([narrow]):not([tool-labels])) .ors-tools ::slotted(button) { min-height: 36px; padding: 8px 0; gap: 0; }
.ors-more { display: none; }
/* Narrow: the bottom bar: 64px on the page colour under a 1px line; each section an icon over its label, muted; the open
   one ink with a 2px bar above it. */
:host([narrow]) .ors-tools { position: fixed; left: 0; right: 0; bottom: 0; top: auto; z-index: 30; width: auto; max-height: none; overflow: visible;
  flex-direction: row; flex-wrap: wrap; gap: 0; padding: 0 0 env(safe-area-inset-bottom, 0px); background: var(--_bg); box-shadow: inset 0 1px 0 var(--_line); }
:host([narrow]) .ors-tools ::slotted(*) { order: 2; flex: 1 1 0; min-height: 64px; justify-content: flex-start; gap: 3px; padding: 8px 2px 0;
  border-radius: 0; background: none; color: var(--_muted); }
:host([narrow]) .ors-tools ::slotted(a:hover), :host([narrow]) .ors-tools ::slotted(button:hover) { background: none; color: var(--_ink); }
:host([narrow]) .ors-tools ::slotted([aria-current="page"]), :host([narrow]) .ors-tools ::slotted([aria-current="true"]) {
  color: var(--_ink); background: linear-gradient(var(--_signal), var(--_signal)) no-repeat top center / 40% 2px; }
:host([narrow]) .ors-tools ::slotted([data-ors-more]) { display: none; order: 1; flex: 1 1 100%; min-height: 44px; flex-direction: row; justify-content: flex-start;
  gap: var(--_s3); padding: var(--_s2) var(--_s4); background: none; font-size: 14px; line-height: 20px; color: var(--_ink); }
:host([narrow][more-open]) .ors-tools ::slotted([data-ors-more]) { display: flex; }
:host([narrow][more-open]) .ors-tools { padding-top: var(--_s2); box-shadow: inset 0 1px 0 var(--_line), 0 -12px 30px rgba(0, 0, 0, 0.53); }
:host([narrow]) .ors-more:not([hidden]) { order: 3; flex: 1 1 0; display: flex; flex-direction: column; justify-content: flex-start; gap: 3px; min-height: 64px;
  padding-top: 8px; color: var(--_muted); font: 400 11px/14px var(--_sans); }
:host([narrow]) .ors-more .ors-icon { width: 22px; height: 22px; }
:host([narrow]) .ors-more[aria-expanded="true"] { color: var(--_ink); }
.ors-side { position: sticky; top: 0; max-height: calc(100vh - var(--_head)); overflow-y: auto; display: flex; flex-direction: column; gap: 6px; min-width: 0; padding: 12px 10px; box-shadow: inset -1px 0 0 var(--_line); }
:host([narrow]) .ors-side { position: static; max-height: none; overflow: visible; padding: 0 var(--_gutter); box-shadow: none; }
/* The sidebar's foot (1.15.0): after the list, at the bottom of the sidebar, a line above; it stays in view while the list scrolls. A long
   list scrolls inside itself and ends above the foot, so nothing scrolls under it: the foot is outside that scroll, on a solid background and
   above the list's own layers (a tree's labels and toggles sit at z-index 1, and printed over a sticky foot on Work, a mission, Agents and
   Apps). */
/* The sidebar and tool strip start under the header, so they're one header shorter than the window: the sidebar's foot (Add a location) stays
   on screen before the page scrolls, not 52px under it. */
.ors-side > .ors-rail { flex: 0 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; }
.ors-side-foot { position: relative; z-index: 2; flex: none; margin: auto -10px -12px; padding: 8px 10px 12px; background: var(--_bg); box-shadow: inset 0 1px 0 var(--_line); }
.ors-side-foot[hidden] { display: none; }
/* Folded behind the menu button (narrow-menu, closed), the foot folds with the list: it showed alone above the page with its line. */
:host([narrow]:not([rail-open])) .ors-side-foot { display: none; }
:host([narrow]) .ors-side-foot { position: static; margin: var(--_s3) 0 0; padding: var(--_s3) 0 0; background: none; }
:host([narrow]) .ors-side > .ors-rail { flex: none; overflow: visible; }   /* narrow, the folded sidebar is part of the page and scrolls with it */
.ors-main { min-width: 0; display: block; padding: 22px 26px; }
.ors-scrim { display: none; }
:host([narrow][rail-open]) .ors-main { position: relative; }
:host([narrow][rail-open]) .ors-scrim { display: block; position: absolute; inset: 0; z-index: 4; background: transparent; cursor: default; }
:host([narrow]) .ors-main { padding: 0 var(--_gutter); }
.ors-switch { position: relative; min-width: 0; }
/* The top line (1.40.0, [topline]): one row, left = what you're looking at, right = where from. The last part never shortens; the
   middle ones do first. Narrow: only the slotted [data-back] ("‹ <parent>") and the current part ([aria-current]), each >= 40px. */
.ors-line { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 0 1 auto; }
.ors-lead, .ors-crumbs { display: none; align-items: center; gap: 8px; min-width: 0; }
:host([topline][has-lead]) .ors-lead, :host([topline][has-crumbs]) .ors-crumbs { display: flex; }
.ors-sl, .ors-crumbs ::slotted(.ors-sl) { color: var(--_text2); flex: none; }
.ors-lead ::slotted(a), .ors-crumbs ::slotted(a), .ors-crumbs ::slotted(button) { color: var(--_text2); text-decoration: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; font: inherit; font-size: 15px; background: none; border: 0; padding: 0; cursor: pointer; }
.ors-lead ::slotted(a:hover), .ors-crumbs ::slotted(a:hover), .ors-crumbs ::slotted(button:hover) { color: var(--_text); }
/* Only the network's name and the last part shorten (INVENTORY "Long titles"): the levels between keep their words; the current one
   ends in "…" when the line is full. */
.ors-crumbs ::slotted(a:not([aria-current]):not([data-back])) { flex: 0 0.05 auto; min-width: 0; }   /* gives way only when nothing else can */
.ors-lead { flex: none; }   /* the lead keeps its words */
:host([topline]) .ors-line .ors-switch { flex: 0 1 auto; min-width: 6ch; }   /* the network's name shortens */
.ors-crumbs ::slotted([aria-current]) { color: var(--_text); font-weight: 500; flex: 0 1 auto; min-width: 0; max-width: none; }
.ors-crumbs ::slotted([data-back]) { display: none; }
:host([topline]) .ors-product { display: none; }
:host([topline][has-crumbs]) .ors-sw .ors-label { color: var(--_text2); }
.ors-from { display: none; align-items: center; }
:host([topline][has-from]) .ors-from { display: flex; }
.ors-from ::slotted(*) { font-size: 14px; color: var(--_text2); white-space: nowrap; }
:host([topline][narrow]) .ors-lead, :host([topline][narrow]) .ors-from { display: none; }
:host([topline][narrow][has-deep]) .ors-switch { display: none; }
:host([topline][narrow]) .ors-crumbs ::slotted(:not([aria-current]):not([data-back])) { display: none; }
:host([topline][narrow]) .ors-crumbs ::slotted([data-back]) { display: inline-flex; }
:host([topline][narrow]) .ors-crumbs { order: -1; }   /* "‹ <parent>" comes first, before the chooser or the current level */
:host([topline][narrow]) .ors-crumbs ::slotted(a), :host([topline][narrow]) .ors-crumbs ::slotted(button), :host([topline][narrow]) .ors-sw { min-height: 40px; display: inline-flex; align-items: center; }
:host([topline][narrow]) .ors-crumbs ::slotted([aria-current]) { max-width: none; flex: 0 1 auto; }
/* On a phone the line takes the room left of the header actions and shortens inside it, never running under them. */
:host([topline][narrow]) .ors-line { flex: 1 1 auto; overflow: hidden; }
:host([topline][narrow]) .ors-crumbs { flex: 0 1 auto; min-width: 0; overflow: hidden; }
/* The current part is a block there, so its words can end in "…" (an inline-flex box can't). */
:host([topline][narrow]) .ors-crumbs ::slotted([aria-current]) { display: inline-block; line-height: 40px; }
/* Narrow: the list hangs from the header, not the chooser, inside the gutters, so it never runs off the screen at phone width. */
:host([narrow]) .ors-head { position: relative; }
/* 1.35.4: an iPhone held upright reports no top safe-area inset, so Safari draws the page under the status bar and text runs behind the clock.
   A header that stays at the top is what Safari colours the status bar from (seen on iOS 27.3), so on a narrow, upright screen it sticks, in
   the page's colour. Sticky also anchors the places list, as relative did. Not sideways: 52px would take a sixth of the view there. */
@media (orientation: portrait) { :host([narrow]) .ors-head { position: sticky; top: 0; z-index: 25; background: var(--_bg); } }
:host([narrow]) .ors-switch { position: static; }
:host([narrow]) .ors-places { left: var(--_gutter); right: var(--_gutter); width: auto; max-width: none; }
/* The network chooser: 34px, 0 10px, 4px corners, the control ring and no fill; the status dot, the name (15px) and a muted
   chevron, 8 apart. Open: the raised surface and the stronger ring. */
.ors-sw, .ors-name { height: 34px; max-width: 100%; padding: 0 10px; gap: 8px; border-radius: var(--_rk); font-size: 15px; line-height: 22px; }
.ors-sw { justify-content: flex-start; background: none; box-shadow: inset 0 0 0 1px var(--_cring); color: var(--_ink); }
.ors-sw:hover { box-shadow: inset 0 0 0 1px var(--_muted); }
.ors-sw[aria-expanded="true"] { background: var(--_raised); box-shadow: inset 0 0 0 1px var(--_cring-open); }
.ors-sw .ors-icon { color: var(--_muted); }
:host([narrow]) .ors-sw, :host([narrow]) .ors-name { width: 100%; font-size: 14px; line-height: 20px; }
:host([narrow]) .ors-sw .ors-label { flex: 1; text-align: left; }
.ors-name { display: inline-flex; align-items: center; padding-left: 0; }
.ors-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.ors-dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: var(--_dot); box-shadow: inset 0 0 0 1.5px var(--_dot-ring); }
.ors-band .ors-dot { background: none; box-shadow: inset 0 0 0 2px var(--_kind); }
.ors-vh { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; }
/* The chooser's list: a popover, 320 wide, on the popover surface with the stronger ring and a deep shadow. */
.ors-places { position: absolute; left: 0; top: calc(100% + 8px); z-index: 20; width: 320px; max-width: calc(100vw - 2 * var(--_gutter));
  padding: 6px; background: var(--_pop); border-radius: var(--_rl); box-shadow: 0 0 0 1px var(--_sring), 0 14px 40px rgba(0, 0, 0, 0.55);
  display: flex; flex-direction: column; gap: 2px; }
.ors-band { display: flex; align-items: flex-start; gap: var(--_s2); margin: 0; padding: var(--_s2) var(--_s3); border-radius: var(--_rk);
  background: var(--_panel); background: color-mix(in srgb, var(--_kind) 8%, transparent); color: var(--_ink);
  font-size: 13px; line-height: 20px; overflow-wrap: anywhere; }
.ors-band .ors-dot { margin-top: 6px; }
.ors-rail { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
:host([narrow]:not([rail-open])) .ors-rail { display: none; }
/* 1.36.0, narrow-headless: no header; the chooser sits at the top of the folded sidebar, shown only while it's open. */
:host([narrow][narrow-headless]) .ors-head { display: none; }
:host([narrow][narrow-headless][rail-open]) .ors-side { display: block; }
:host([narrow]) .ors-side > .ors-switch { position: relative; margin: 0 0 var(--_s3); }   /* the list hangs from the chooser here */
:host([narrow]:not([rail-open])) .ors-side > .ors-switch { display: none; }
:host([narrow]) .ors-side > .ors-switch .ors-places { left: 0; right: 0; }
/* 1.36.0: while an on-screen keyboard is up, the bottom bar goes, and so does the room kept for it. */
:host([narrow][keyboard]) .ors-tools { display: none; }
:host([narrow][keyboard]) .ors-frame { padding-bottom: var(--_s4); }
:host([narrow][rail-open]) .ors-rail { padding-bottom: var(--_s3); box-shadow: inset 0 -1px 0 var(--_line); }
.ors-list ::slotted(a), .ors-list ::slotted(button) {
  box-sizing: border-box; display: flex; align-items: center; gap: var(--_s2); width: 100%; min-height: 40px; margin: 0; padding: var(--_s2);
  border: 0; border-radius: var(--_rk); background: none; color: var(--_ink); font: 400 14px/24px var(--_sans);
  text-align: left; text-decoration: none; cursor: pointer; overflow-wrap: anywhere;
}
.ors-list ::slotted(a:hover), .ors-list ::slotted(button:hover) { background: var(--_panel); }
.ors-list ::slotted([aria-current="page"]), .ors-list ::slotted([aria-current="true"]) { background: var(--_panel); font-weight: 500; }
/* The context sidebar's plain items (a consumer without the kit's .or-tree): 14px at 5x8, the selected one on the selected surface. */
.ors-rail ::slotted(a), .ors-rail ::slotted(button) { min-height: 30px; padding: 5px 8px; color: var(--_text2); line-height: 20px; }
.ors-rail ::slotted(a:hover), .ors-rail ::slotted(button:hover) { background: var(--_sel); color: var(--_ink); }
.ors-rail ::slotted([aria-current="page"]), .ors-rail ::slotted([aria-current="true"]) { background: var(--_selected); box-shadow: inset 0 0 0 1px var(--_sring); color: var(--_ink); font-weight: 400; }
.ors-list ::slotted(h2), .ors-list ::slotted(h3), .ors-list ::slotted([role="heading"]) {
  margin: var(--_s3) 0 0; padding: var(--_s1) var(--_s2) var(--_s2); color: var(--_muted);
  font: 400 11px/14px var(--_mono); letter-spacing: 0.12em; text-transform: uppercase; overflow-wrap: anywhere;
}
.ors-list ::slotted(hr), .ors-list ::slotted([role="separator"]) { box-sizing: border-box; height: 1px; margin: 6px 4px; border: 0; background: var(--_line); }
.ors-places ::slotted(a), .ors-places ::slotted(button) { min-height: 0; padding: 8px 10px; border-radius: 5px; font-size: 14px; line-height: 20px; }
.ors-places ::slotted(a:hover), .ors-places ::slotted(button:hover) { background: var(--_raised); }
.ors-places ::slotted([aria-current="page"]), .ors-places ::slotted([aria-current="true"]) { background: var(--_selected); font-weight: 400; }
.ors-places ::slotted(h2), .ors-places ::slotted(h3), .ors-places ::slotted([role="heading"]) { margin: 0; padding: 8px 10px 6px; }
.ors-list ::slotted([hidden]) { display: none !important; }
@media (forced-colors: active) {
  .ors-sw, .ors-menu, .ors-places, .ors-more { outline: 1px solid CanvasText; outline-offset: -1px; }
  .ors-btn:focus-visible, .ors-list ::slotted(a:focus-visible), .ors-list ::slotted(button:focus-visible) { outline: 2px solid Highlight; outline-offset: -2px; }
  .ors-dot { border: 1px solid CanvasText; }
  .ors-mark { fill: CanvasText; }
  .ors-side-foot { border-top: 1px solid CanvasText; }   /* its line is a shadow, which forced colours drop */
}
`;

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== false && v != null) el.setAttribute(k, v === true ? "" : String(v));
  for (const k of kids) el.append(k);
  return el;
}
function svg(attrs, paths) {
  const s = document.createElementNS(SVG_NS, "svg");
  for (const [k, v] of Object.entries({ "aria-hidden": "true", focusable: "false", ...attrs })) s.setAttribute(k, v);
  for (const d of paths) { const p = document.createElementNS(SVG_NS, "path"); p.setAttribute("d", d); s.append(p); }
  return s;
}
const icon = (name) => svg({ class: "ors-icon", viewBox: "0 0 24 24" }, ICONS[name]);
function mark() {
  const s = svg({ class: "ors-mark", viewBox: MARK_VIEWBOX, part: "mark" }, []);
  const g = document.createElementNS(SVG_NS, "g"); g.setAttribute("transform", "scale(1,-1)");
  const p = document.createElementNS(SVG_NS, "path"); p.setAttribute("d", MARK_PATH); g.append(p); s.append(g);
  return s;
}
const ACTIVATES = (n) => n && n.nodeType === 1 && (n.matches?.("a[href], button, [role='menuitem'], [role='link']") ?? false);
// A control in the page (1.36.2): a tap on one does its own thing, never also folds the open sidebar.
const CONTROL = (n) => n && n.nodeType === 1 && (n.matches?.("a[href], button, input, textarea, select, label, summary, iframe, [role='button'], [role='menuitem'], [role='link'], [role='tab'], [contenteditable='true'], [contenteditable='']") ?? false);

const Base = globalThis.HTMLElement ?? class {};

export class OpenRigShell extends Base {
  static get observedAttributes() {
    return ["place-name", "place-kind", "place-label", "place-state", "no-network", "no-network-label", "product", "home-href", "home-label",
      "rail-label", "tools-label", "more-label", "switcher-label", "places-label", "menu-label", "breakpoint", "narrow-menu", "narrow-headless", "places-open", "rail-open", "more-open", "tool-labels", "topline"];
  }

  constructor() {
    super();
    const id = `ors-${++uid}`;
    const root = this.attachShadow({ mode: "open" });
    const style = document.createElement("style"); style.textContent = CSS;
    const $ = (this._el = {});
    $.menu = h("button", { class: "ors-btn ors-menu", type: "button", part: "menu-button", "aria-expanded": "false", "aria-controls": `${id}-rail`, hidden: true }, icon("menu"));
    // The O mark and the product's name: the brand slot's fallback, so a consumer's own brand still replaces it.
    $.product = h("span", { class: "ors-product" });
    $.home = h("a", { class: "ors-home", part: "home", href: "/" }, mark(), $.product);
    $.swName = h("span", { class: "ors-label" });
    $.swHint = h("span", { class: "ors-vh" });
    $.sw = h("button", { class: "ors-btn ors-sw", type: "button", part: "switcher-button", "aria-expanded": "false", "aria-controls": `${id}-places`, hidden: true },
      h("span", { class: "ors-dot", "aria-hidden": "true" }), $.swName, $.swHint, icon("chevron"));
    $.plainName = h("span", { class: "ors-label" });
    $.plain = h("span", { class: "ors-name" }, h("span", { class: "ors-dot", "aria-hidden": "true" }), $.plainName);
    $.placesSlot = h("slot", { name: "places" });
    // The places are links in a nav, opened by a disclosure button (aria-expanded/aria-controls), never an ARIA menu: role=menu is for
    // action menus only (the WAI-ARIA disclosure-navigation pattern). The open place carries aria-current.
    $.places = h("nav", { class: "ors-places ors-list", id: `${id}-places`, part: "places", hidden: true, "aria-label": "Networks" }, $.placesSlot);
    $.switch = h("div", { class: "ors-switch", part: "switcher" }, $.sw, $.plain, $.places);
    // The top line (1.40.0, attribute `topline`): what you're looking at, left to right: "crumbs-lead" (e.g. My networks), the chooser
    // (the network), then "crumbs" (the levels below it). "from" sits at the right: where you're looking from. Each is the consumer's.
    $.leadSlot = h("slot", { name: "crumbs-lead" }); $.crumbsSlot = h("slot", { name: "crumbs" }); $.fromSlot = h("slot", { name: "from" });
    $.lead = h("span", { class: "ors-lead", part: "crumbs-lead" }, $.leadSlot, h("span", { class: "ors-sl", "aria-hidden": "true" }, "›"));
    $.crumbs = h("span", { class: "ors-crumbs", part: "crumbs" }, $.crumbsSlot);
    $.line = h("div", { class: "ors-line", part: "line" }, $.lead, $.switch, $.crumbs);
    // The header: the mark and product, the chooser (where you are, at every width), then Help and the account button.
    $.header = h("header", { class: "ors-head ors-wrap", part: "header" },
      $.menu,
      h("div", { class: "ors-brand", part: "brand" }, h("slot", { name: "brand" }, $.home)),
      $.line,
      ($.actions = h("div", { class: "ors-actions", part: "actions" }, h("div", { class: "ors-from", part: "from" }, $.fromSlot), h("div", { class: "ors-help", part: "help" }, h("slot", { name: "help" })), h("slot", { name: "header-actions" }))));
    $.bandText = h("span", {});
    $.band = h("p", { class: "ors-band", part: "band", hidden: true }, h("span", { class: "ors-dot", "aria-hidden": "true" }), $.bandText);
    // The tool strip: the place's sections; narrow, the bottom bar with More for the rest.
    $.toolsSlot = h("slot", { name: "tools" });
    $.moreText = h("span", {});
    // More is a disclosure for the sections past the bar, which show inside the strip itself: it controls the strip.
    $.more = h("button", { class: "ors-btn ors-more", type: "button", part: "more-button", "aria-expanded": "false", "aria-controls": `${id}-tools`, hidden: true }, icon("more"), $.moreText);
    $.tools = h("nav", { class: "ors-tools", id: `${id}-tools`, part: "tools" }, $.toolsSlot, $.more);
    $.railSlot = h("slot", { name: "rail" });
    $.sidebarSlot = h("slot", { name: "sidebar" });
    $.rail = h("nav", { class: "ors-rail ors-list", id: `${id}-rail`, part: "rail" }, $.sidebarSlot, $.railSlot);
    $.footSlot = h("slot", { name: "sidebar-foot" });
    $.foot = h("div", { class: "ors-side-foot ors-list", part: "side-foot", hidden: true }, $.footSlot);
    $.side = h("div", { class: "ors-side", part: "side" }, $.band, $.rail, $.foot);
    // On a phone with the folded sidebar open, a tap anywhere in the page below it folds it. A clear layer over the main area takes that
    // tap: a tap inside an app's frame never reaches this page, on iOS Safari not even as a blur.
    $.scrim = h("div", { class: "ors-scrim", "aria-hidden": "true" });
    $.main = h("main", { class: "ors-main", part: "main" }, h("slot", {}), $.scrim);
    $.frame = h("div", { class: "ors-frame ors-wrap", part: "frame" }, $.tools, $.side, $.main);
    $.drawer = h("div", { class: "ors-drawer", part: "drawer" }, h("slot", { name: "drawer" }));
    root.append(style, $.header, $.frame, $.drawer);

    this._onDocClick = (e) => { if (this.placesOpen && !this._inSwitcher(e)) this.closePlaces("outside"); };
    this._onDocKey = (e) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;   // a key the page already handled (a dialog, a menu) never also folds the rail
      if (this.placesOpen) { this.closePlaces("escape"); this._el.sw.focus(); return; }
      if (this.hasAttribute("more-open")) { this.toggleMore(false); this._el.more.focus(); return; }
      // Back to what opened it: the header's menu, or, with no header drawn (narrow-headless), the consumer's own button that called
      // toggleRail() (1.36.7), so focus never lands on a button nobody can see.
      if (this.hasAttribute("narrow") && this.hasAttribute("rail-open")) {
        const back = this.hasAttribute("narrow-headless") && this._railOpener?.isConnected ? this._railOpener : this._el.menu;
        this.toggleRail(false); back.focus();
      }
    };
    $.sw.addEventListener("click", () => (this.placesOpen ? this.closePlaces("toggle") : this.openPlaces()));
    $.menu.addEventListener("click", () => this.toggleRail());
    $.scrim.addEventListener("click", () => { if (this.hasAttribute("narrow") && this.hasAttribute("rail-open")) this.toggleRail(false); });
    // 1.36.2: a page row drawn above the clear layer (an open app's own sticky bar) takes the tap itself; anywhere on it but a control
    // (its ☰, its ⋯) folds the sidebar too (a tap on the app's title left it open).
    $.main.addEventListener("click", (e) => {
      if (!this.hasAttribute("narrow") || !this.hasAttribute("rail-open")) return;
      const p = e.composedPath(); if (p.includes($.scrim) || p.some(CONTROL)) return;
      this.toggleRail(false);
    });
    $.more.addEventListener("click", () => this.toggleMore());
    $.home.addEventListener("click", (e) => this._intent(e, "home"));
    $.tools.addEventListener("click", (e) => { if (e.composedPath().some((n) => n !== $.more && ACTIVATES(n))) { this._intent(e, "tools"); if (this.hasAttribute("more-open")) this.toggleMore(false); } });
    for (const slot of [$.toolsSlot, $.railSlot, $.sidebarSlot, $.footSlot]) slot.addEventListener("slotchange", () => this._syncRegions());
    // The icon-only strip's label is fixed beside its icon (so the strip's own scroll never clips it): placed from the link on hover or focus.
    const tip = (/** @type {Event} */ e) => this._placeTip(/** @type {Element} */ (e.target));
    this.addEventListener("pointerover", tip); this.addEventListener("focusin", tip);
    $.places.addEventListener("click", (e) => { if (e.composedPath().some(ACTIVATES)) { this._intent(e, "places"); this.closePlaces("activate"); } });
    $.rail.addEventListener("click", (e) => { if (e.composedPath().some(ACTIVATES)) { this._intent(e, "rail"); if (this.hasAttribute("narrow") && this.hasAttribute("rail-open")) this.toggleRail(false); } });
    $.foot.addEventListener("click", (e) => { if (e.composedPath().some(ACTIVATES)) { this._intent(e, "rail"); if (this.hasAttribute("narrow") && this.hasAttribute("rail-open")) this.toggleRail(false); } });
    $.switch.addEventListener("focusout", (e) => { if (this.placesOpen && e.relatedTarget && !this._contains(e.relatedTarget)) this.closePlaces("outside"); });
    $.placesSlot.addEventListener("slotchange", () => this._syncSwitcher());
    for (const sl of [$.leadSlot, $.crumbsSlot, $.fromSlot]) sl.addEventListener("slotchange", () => this._syncLine());
  }

  connectedCallback() {
    this._syncAll();
    document.addEventListener("click", this._onDocClick);
    document.addEventListener("keydown", this._onDocKey);
    if (typeof ResizeObserver === "function") {
      this._ro = new ResizeObserver((entries) => { for (const en of entries) this._measure(en.contentRect?.width); });
      this._ro.observe(this);
    } else {
      this._onResize = () => this._measure(this.getBoundingClientRect?.().width);
      globalThis.addEventListener?.("resize", this._onResize);
    }
    this._measure(this.getBoundingClientRect?.().width || globalThis.innerWidth);
    this._onViewport = (e) => this._viewport(e);
    globalThis.visualViewport?.addEventListener("resize", this._onViewport);
    // A page's own field: on iOS Safari the window shrinks with the visual viewport there, so the gap never shows (Home's
    // Advisor conversation, for one). Its focus says the keyboard is up instead; a field in an app's frame keeps the viewport's rule.
    document.addEventListener("focusin", this._onViewport); document.addEventListener("focusout", this._onViewport);
    this._viewport();
    // A tap inside an app's frame never reaches this document's click, so the open list stayed over the sheet on a phone: the page loses
    // focus to the frame instead, and that closes it as an outside click would.
    this._onWinBlur = () => { if (this.placesOpen && document.activeElement?.localName === "iframe") this.closePlaces("outside"); };
    globalThis.addEventListener?.("blur", this._onWinBlur);
  }

  disconnectedCallback() {
    document.removeEventListener("click", this._onDocClick);
    document.removeEventListener("keydown", this._onDocKey);
    if (this._onWinBlur) globalThis.removeEventListener?.("blur", this._onWinBlur);
    this._ro?.disconnect(); this._ro = null;
    if (this._onResize) globalThis.removeEventListener?.("resize", this._onResize);
    if (this._onViewport) { globalThis.visualViewport?.removeEventListener("resize", this._onViewport); document.removeEventListener("focusin", this._onViewport); document.removeEventListener("focusout", this._onViewport); }
  }

  attributeChangedCallback(name, was, now) {
    if (was === now || !this._el) return;
    if (name === "places-open") return this._applyPlaces(now !== null, "attribute");
    if (name === "rail-open") return this._applyRail();
    if (name === "more-open") return this._applyMore();
    if (name === "breakpoint") return this._measure(this._width);
    if (name === "tool-labels") this._focusedTip();
    if (name === "topline") return this._placeSwitch();   // the chooser moves into the line, or back to the header
    if (name === "narrow-menu" || name === "narrow-headless") {
      this._syncMenu(); this._placeSwitch();
      if (now === null && this.hasAttribute("rail-open") && !this._railFolds()) this.removeAttribute("rail-open");
      return;
    }
    this._syncAll();
  }

  get placesOpen() { return this.hasAttribute("places-open"); }
  openPlaces() { if (this._hasPlaces()) this.toggleAttribute("places-open", true); }
  closePlaces(reason = "toggle") { if (!this.placesOpen) return; this._reason = reason; this.removeAttribute("places-open"); }
  // The folded sidebar: only narrow, and only when the consumer asked for it (narrow-menu).
  toggleRail(force) {
    const open = force === undefined ? !this.hasAttribute("rail-open") : !!force;
    if (open && !this._railFolds()) return;
    // The element that had focus when it opened (the consumer's ☰ under narrow-headless): Escape gives focus back to it.
    if (open && !this.hasAttribute("rail-open")) this._railOpener = /** @type {HTMLElement | null} */ (globalThis.document?.activeElement ?? null);
    this.toggleAttribute("rail-open", open);
  }
  // The narrow bar's More sheet: only narrow, and only when some sections didn't fit the bar.
  toggleMore(force) {
    const open = force === undefined ? !this.hasAttribute("more-open") : !!force;
    if (open && (!this.hasAttribute("narrow") || !this._overflow().length)) return;
    this.toggleAttribute("more-open", open);
  }
  // The sidebar at wide widths (the consumer's collapse control calls this, or sets sidebar-collapsed itself).
  toggleSidebar(force) { return this.toggleAttribute("sidebar-collapsed", force === undefined ? !this.hasAttribute("sidebar-collapsed") : !!force); }

  _railFolds() { return this.hasAttribute("narrow") && (this.hasAttribute("narrow-menu") || this.hasAttribute("narrow-headless")); }
  // narrow-headless: the chooser lives at the top of the folded sidebar while the header isn't drawn, and back in the header otherwise.
  _placeSwitch() {
    const $ = this._el, inSide = this.hasAttribute("narrow") && this.hasAttribute("narrow-headless");
    if (inSide) { if ($.switch.parentNode !== $.side) $.side.prepend($.switch); return; }
    // With the top line (1.40.0) the chooser is its part between the lead and the levels ("My networks › <network> › Work"), else the header's.
    const line = this.hasAttribute("topline"), home = line ? $.line : $.header, before = line ? $.crumbs : $.actions;
    if ($.switch.parentNode !== home || $.switch.nextSibling !== before) home.insertBefore($.switch, before);
  }
  // The visual viewport: its height for the page (--ors-vvh), and whether a keyboard is up (keyboard). Zoomed in, the viewport is short
  // too, so only a normal zoom counts.
  _viewport(e) {
    const vv = globalThis.visualViewport;
    if (vv) this.style.setProperty("--ors-vvh", `${Math.round(vv.height)}px`);
    const short = !!vv && Math.abs((vv.scale ?? 1) - 1) < 0.01 && (globalThis.innerHeight || 0) - vv.height > KEYBOARD_PX;
    // focusout's own target is still the active element: the field being left is never counted, what takes focus next (relatedTarget) is.
    const field = e?.type === "focusout" ? e.relatedTarget : document.activeElement;
    // A touch screen with no mouse or trackpad attached: an iPad with a keyboard and trackpad brings up no on-screen keyboard.
    const mm = (/** @type {string} */ q) => globalThis.matchMedia?.(q)?.matches === true;
    const typing = TYPES_TEXT(field) && mm("(pointer: coarse)") && !mm("(any-pointer: fine)");
    const kb = this.hasAttribute("narrow") && (short || typing);
    if (kb !== this.hasAttribute("keyboard")) this.toggleAttribute("keyboard", kb);
  }

  _syncAll() {
    const $ = this._el, a = (n) => this.getAttribute(n) ?? "";
    const kind = a("place-kind"), none = this.hasAttribute("no-network");
    $.swName.textContent = $.plainName.textContent = none ? (a("no-network-label") || "No network") : a("place-name");
    $.swHint.textContent = this.hasAttribute("switcher-label") ? a("switcher-label") : "Switch network";
    $.places.setAttribute("aria-label", a("places-label") || "Networks");
    if ($.swHint.textContent) $.swHint.textContent = ` (${$.swHint.textContent})`;
    // "Studio · General team · Hosted machine 1": the kind, then its own name, each in a span, so narrow can keep just the name.
    { const [kind = "", ...rest] = a("product").split(" · "); const name = rest.join(" · ");
      $.product.textContent = ""; $.product.append(h("span", { class: "ors-product-kind" }, kind));
      if (name) $.product.append(h("span", { class: "ors-product-sep" }, " · "), h("span", { class: "ors-product-name" }, name));
      $.product.setAttribute("class", name ? "ors-product named" : "ors-product"); }
    $.home.setAttribute("href", a("home-href") || "/");
    $.home.setAttribute("aria-label", a("home-label") || (a("product") ? `OpenRig ${a("product")}` : "OpenRig"));
    $.bandText.textContent = a("place-label");
    $.band.hidden = !a("place-label");
    $.band.dataset.kind = KINDS.has(kind) ? kind : "";
    $.rail.setAttribute("aria-label", a("rail-label") || "Navigation");
    $.menu.setAttribute("aria-label", a("menu-label") || "Menu");
    $.tools.setAttribute("aria-label", a("tools-label") || "Sections");
    $.moreText.textContent = a("more-label") || "More";
    this._syncSwitcher();
    this._syncRegions();
  }

  // The sections and sidebar items the consumer slotted: whether each region has anything (has-tools, has-sidebar), and narrow, which
  // sections go behind More (data-ors-more on the consumer's own node, cleared when wide or no longer past the bar).
  _tools() { return this._el.toolsSlot.assignedNodes({ flatten: true }).filter((n) => n.nodeType === 1 && !n.hasAttribute("hidden")); }
  _overflow() { return this.hasAttribute("narrow") ? this._tools().slice(this._tools().length > BAR + 1 ? BAR : BAR + 1) : []; }
  // The top line's parts: whether each has anything (has-lead, has-crumbs, has-from), so an empty part and its "›" take no room.
  _syncLine() {
    const $ = this._el, any = (/** @type {HTMLSlotElement} */ sl) => sl.assignedNodes({ flatten: true }).some((n) => n.nodeType === 1 && !(/** @type {Element} */ (n)).hasAttribute("hidden"));
    this.toggleAttribute("has-lead", any($.leadSlot)); this.toggleAttribute("has-crumbs", any($.crumbsSlot)); this.toggleAttribute("has-from", any($.fromSlot));
    // has-deep: a level below the chooser (not only a back link or a separator): narrow, it replaces the chooser as the current part.
    this.toggleAttribute("has-deep", $.crumbsSlot.assignedNodes({ flatten: true }).some((n) => n.nodeType === 1 && !(/** @type {Element} */ (n)).hasAttribute("hidden") && !(/** @type {Element} */ (n)).hasAttribute("data-back") && !(/** @type {Element} */ (n)).classList.contains("ors-sl")));
  }
  _syncRegions() {
    const $ = this._el, tools = this._tools();
    const side = [$.sidebarSlot, $.railSlot].some((sl) => sl.assignedNodes({ flatten: true }).some((n) => n.nodeType === 1)) || !!this.getAttribute("place-label");
    this.toggleAttribute("has-tools", tools.length > 0);
    this.toggleAttribute("has-sidebar", side);
    const foot = $.footSlot.assignedNodes({ flatten: true }).some((n) => n.nodeType === 1);
    if ($.foot.hidden === foot) $.foot.hidden = !foot;   // only on a change
    // Five sections fit the bar as they are; more than five: four, then More (a More for one section would hide it for nothing).
    const over = new Set(this._overflow());
    for (const n of this._el.toolsSlot.assignedNodes({ flatten: true })) if (n.nodeType === 1) n.toggleAttribute("data-ors-more", over.has(n));
    $.more.hidden = over.size === 0;
    if (!over.size && this.hasAttribute("more-open")) this.removeAttribute("more-open");
  }

  _hasPlaces() { return this._el.placesSlot.assignedNodes({ flatten: true }).some((n) => n.nodeType === 1); }
  _syncSwitcher() {
    const $ = this._el, has = this._hasPlaces(), named = !!this.getAttribute("place-name") || this.hasAttribute("no-network");
    $.sw.hidden = !has;
    $.plain.hidden = has || !named;
    if (!has && this.placesOpen) this.closePlaces("toggle");
  }
  _syncMenu() { this._el.menu.hidden = !this._railFolds(); }

  _applyPlaces(open, fallbackReason) {
    const $ = this._el;
    if (open && !this._hasPlaces()) { this.removeAttribute("places-open"); return; }
    $.places.hidden = !open;
    $.sw.setAttribute("aria-expanded", String(open));
    const reason = this._reason || fallbackReason; this._reason = null;
    this._fire(open ? "openrig-shell-place-open" : "openrig-shell-place-close", open ? {} : { reason });
  }

  _applyMore() {
    const open = this.hasAttribute("more-open");
    if (open && (!this.hasAttribute("narrow") || !this._overflow().length)) { this.removeAttribute("more-open"); return; }
    this._el.more.setAttribute("aria-expanded", String(open));
    this._fire("openrig-shell-more-toggle", { open });
  }

  _applyRail() {
    const open = this.hasAttribute("rail-open");
    if (open && !this._railFolds()) { this.removeAttribute("rail-open"); return; }
    // narrow-headless keeps the chooser in the folded sidebar: its list folds with it, so reopening never shows it still open.
    if (!open && this._el.switch.parentNode === this._el.side) this.closePlaces("toggle");
    this._el.menu.setAttribute("aria-expanded", String(open));
    this._fire("openrig-shell-rail-toggle", { open });
  }

  // The icon-only strip's label goes beside its icon. Also called when the strip becomes icon-only, for a tool that already has focus (1.35.3: its
  // label stayed off screen until focus moved).
  _placeTip(/** @type {Element | null | undefined} */ from) {
    if (this.hasAttribute("narrow") || this.hasAttribute("tool-labels")) return;
    const a = /** @type {HTMLElement | null} */ (from?.closest?.('[slot="tools"]') ?? null);
    if (!a || a.parentElement !== this) return;
    const r = a.getBoundingClientRect(); a.style.setProperty("--tip-x", `${Math.round(r.right + 8)}px`); a.style.setProperty("--tip-y", `${Math.round(r.top + r.height / 2)}px`);
  }
  _focusedTip() { this._placeTip(/** @type {any} */ (this.getRootNode?.())?.activeElement); }

  _measure(width) {
    if (!(width > 0)) return;
    this._width = width;
    const bp = Number(this.getAttribute("breakpoint")) || DEFAULT_BREAKPOINT;
    const narrow = width < bp;
    if (narrow === this.hasAttribute("narrow")) return;
    this.toggleAttribute("narrow", narrow);
    this._syncMenu(); this._placeSwitch(); this._viewport();
    if (!narrow && this.hasAttribute("rail-open")) this.removeAttribute("rail-open");
    if (!narrow && this.hasAttribute("more-open")) this.removeAttribute("more-open");
    this._syncRegions();
    if (!narrow) this._focusedTip();
  }

  // Inside the switcher: its own shadow parts, or a light-DOM node slotted into "places".
  _inSwitcher(e) { return e.composedPath().includes(this._el.switch); }
  _contains(node) {
    for (let n = node; n; n = n.parentNode) {
      if (n === this._el.switch) return true;
      if (n.parentNode === this && n.getAttribute?.("slot") === "places") return true;
    }
    return false;
  }

  _fire(type, detail) { this.dispatchEvent(new CustomEvent(type, { bubbles: true, composed: true, detail })); }
  // Navigation intent: the shell never routes. A plain click on a slotted link (or the O mark) fires a cancelable
  // openrig-shell-navigate { href, from }; a page with its own router calls preventDefault() on it and navigates itself, and the shell
  // then stops the link's default. Nobody listening, or a modified click (a new tab), is the browser's ordinary navigation.
  _intent(e, from) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.composedPath().find((n) => n?.nodeType === 1 && n.matches?.("a[href]"));
    if (!a || (a.target && a.target !== "_self") || a.hasAttribute("download")) return;
    const ev = new CustomEvent("openrig-shell-navigate", { bubbles: true, composed: true, cancelable: true, detail: { href: a.href || a.getAttribute("href"), from } });
    if (!this.dispatchEvent(ev)) e.preventDefault();
  }
}

if (globalThis.customElements && !globalThis.customElements.get(TAG)) globalThis.customElements.define(TAG, OpenRigShell);
