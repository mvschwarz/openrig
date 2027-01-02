# OpenRig UI kit: changelog

## 1.40.3 (2027-01-01)

- **A failed wake reads as one again (`agent-state.mjs` seatSleepOf):** Core reports a sleeping seat's wake beside `standbyStopped` in
  `wakeState` and `wakeReason`; the kit read only `lifecycleState`, so a failed wake showed as plain "Asleep" and dropped out of Stuck and
  Needs a look. Core's wake fields are read first, and an older Core's lifecycle fields are the fallback.
- **Also in this release, from main since 1.40.2 (#5464, #5473):** text field borders are visible and text no longer fades behind an open
  card (`tokens.css`, `components.css`, `components.mjs`); keyboard focus stays in place around confirmations and redraws (`confirm.mjs`).

## 1.40.2 (2026-12-31)

- **A menu's typeahead finds an item named by a label (`menu.mjs` itemName):** an item's typeahead name is its `aria-label`, else the
  words of what its `aria-labelledby` names, else its own words (without the note in its `<small>`), as before. A switch or other input
  item whose words sit beside it (Core's tab-title and app-badge toggles) is found by typing its name.
- **A person's row icon keeps its size (`.or-person-ic` `flex: none`):** beside a long computer or agent name on a phone, where a page lets
  the chip's words wrap, the icon shrank (10 px wide at 390); it stays 13 px.

## 1.40.1 (2026-12-30)

- **The installed app window keeps a visible Back and Reload (`mark.mjs` manifest):** `display_override` tries `minimal-ui` before
  falling back to `standalone`, so an installed window whose browser honors `minimal-ui` keeps its browser chrome (Back arrow, Reload,
  title bar) instead of hiding it entirely. A browser that doesn't support `minimal-ui` falls back to `standalone`, today's behavior there.
  Core made this change in its own copy (its kit 1.37.5); it lives here now, so the two kits are one again and a re-pin keeps it.

## 1.40.0 (2026-12-29)
- **The chooser stands in the top line, between its lead and the levels** ("My networks › <network> › Work"): the shell had moved it back
  to the header, after the levels, so the line read "My networks › › Work". `topline` is observed, so setting it later places the chooser too.
- **The top line shortens only its network's name and its last part:** the levels between keep their words (they squeezed to one
  letter at 1024), and on a phone the line shortens inside the room left of the header actions instead of running under the header actions.

- **The top line (`openrig-shell.mjs`, attribute `topline`):** the header becomes one "where you are" line. Left, what you're looking
  at: slot `crumbs-lead` (e.g. "My networks") and a "›", the network chooser, then slot `crumbs` (the levels below it, the current one
  `aria-current="page"`). Right, slot `from`: where you're looking from ("on openrig.ai", "Viewing from <machine>"). No product name
  beside the mark. Narrow, only a slotted `[data-back]` ("‹") and the current part show (the chooser when there's no deeper level), each
  at least 40px tall to press; `crumbs-lead` and `from` aren't shown. Reflected `has-lead`, `has-crumbs`, `has-deep`, `has-from`.
  Without `topline` the header is 1.39's.
## 1.39.1 (2026-12-29)

- **`crossing.mjs` `networkAgentHref`:** a network link at the site's root (`/?n=<id>`, which now opens the network's Studio) is a network
  link too, so an agent's "On openrig.ai" link is drawn again (it accepted only `/account`); the agent's page it builds is unchanged.

## 1.39.0 (2026-12-28)

- **`waiting.mjs`:** `waiting(what, { lines })` adds grey placeholder lines below the words, each as wide as the given percent (0 is a
  gap), where the content will be, so a page keeps its shape while it reads (`.or-wait-lines` in `components.css`).
- **`menu.mjs`:** the keys, typeahead and the disabled-click guard reach `menuitemcheckbox` and `menuitemradio` items too (`MENU_ITEM`),
  not only `menuitem`; choosing one closes the menu as a plain item does, and a hidden item is never one the keys reach.

## 1.38.2 (2026-12-28)

- **"My networks" (`shell-words.mjs`):** the list of a person's networks is called My networks everywhere, so the chooser's last link reads
  "My networks →" (`allNetworks`) and the account menu's item "My networks" (`allNetworksMenu`). Both frames that use the kit's words move
  together.
- **No dot on a place that isn't one network (`openrig-shell.mjs`):** `place-state="hidden"` draws no chooser dot and no ring, and leaves
  no space for one, for a page such as My networks. A page that set the shell's private dot variables for this can drop them.

## 1.38.1 (2026-12-28)

- **A chart point says its month (`line-chart.mjs` `pointWords`):** a point's tip and its row in the values table read "Tue 1 Dec" (and
  "Tue 1 Dec 14:30" under a day's step), so in a span over a month, Nov 1 and Dec 1 no longer read the same. The axis keeps its short ticks.

## 1.38.0 (2026-12-28)

- **A line chart over time (`line-chart.mjs`, `line-chart.css`, `.or-chart-card`):** `lineChart(chart, { narrow, tzOffsetMin, xLabel })` draws one chart as an
  SVG string, with both axes named, round steps (a count axis never steps by a fraction), one line per series, a "·" on the baseline
  for a period not measured (the line breaks there, never drawn as 0), and a hollow point for a period still filling (never read as a
  drop). The time axis ticks on the reader's clock, or on UTC with `tzOffsetMin: 0` for figures counted by UTC day, and says the day at
  its first tick and at each midnight. `chartLegend(series)` names the lines; `chartValues(chart)` gives the same numbers as a table in a
  `<details>`. Series colours are `--or-series-0` … `--or-series-3`. `sparkline.mjs` stays the small line in a metric tile.
  The styles are their own file, with a fallback for each token, so a consumer on an older kit pins just these two files
  (`pin.mjs --files line-chart.mjs,line-chart.css`); `components.css` is unchanged.

## 1.37.4 (2026-12-28)

- **The focused menu item shows the focus ring (`components.css`):** a menu item reached by keyboard draws `--or-focus` inside its edge
  (outline-offset -2px), as well as the hover background. Hover alone draws no ring. Core made this fix in its own copy (its #5471);
  it lives here now, so a re-pin keeps it.

## 1.37.3 (2026-12-28)

- **An agent's group can come from its network (topology.mjs `groupOf`, `GROUPS`):** `buildTopology` files each of the viewer's agents by
  the `group` its network names for it (one of chat, coding, personal, elsewhere, internet), else by its app (`placeOf`). A session in a
  vendor's coding project comes through its chat app's door, yet sits with the coding agents, as it does on the network's own pages.

## 1.37.2 (2026-12-28)

- **`agent-state.mjs`:** comments' wording only; no change in behaviour or words.

## 1.37.1 (2026-12-28)

- **`agent-state.mjs`:** a comment's wording only; no change in behaviour or words.

## 1.37.0 (2026-12-27)

- **An agent's real state (`agent-state.mjs`):** a seat Core stopped while idle, which new work wakes, reads asleep, never offline.
  - `seatSleepOf` reads only Core's own fields: standbyStopped is asleep, and lifecycleState gives waking, waiting_for_capacity or
    wake_failed, with the reason and the wake's times. It never reads asleep from a failure, an unknown state, a person's stop or a hub claim.
  - One set of words for the Agents card (`sleepCard`), the conversation (`wakeLines`, the `wokeIn` fold, `lastWoke`), and the owner's
    held-reply words (`heldWords`).
  - `.or-dot.asleep` (a crescent) and `.or-dot.waking` (the crescent, pulsing).

## 1.36.7 (2026-12-27)

- **With narrow-headless, Escape gives focus back to the button that opened the folded sidebar (openrig-shell.mjs):** the header isn't drawn
  then, so its menu button can't take focus; the consumer's own button (an open app's ☰) does. With the header drawn (narrow-menu), the
  header's menu, as before.

## 1.36.6 (2026-12-27)

- **A copy button can say its own words (`copy.mjs`):** a `data-copy-said` attribute on the button replaces the default "Copied" line it
  announces, for a page whose copy needs its own confirmation. Without the attribute, nothing changes.

## 1.36.5 (2026-12-25)

- **1.32.1 carried forward:** an agent's full address makes a link (`crossing.mjs` `networkAgentHref`, up to 257 characters), and the
  topology tree reuses one name collator (`topology.mjs`; the same order, faster on large rosters). 1.33.0 to 1.36.4 were made beside
  1.32.1, so neither had the other's changes; this release has both.

## 1.36.4 (2026-12-25)
- **A long sidebar's list ends above its foot (openrig-shell.mjs):** the foot ("Get help", "Add a location") was sticky over the list, and a
  tree's labels and toggles, drawn at z-index 1, printed over it wherever the sidebar was long (Work, a mission, a slice, services, Agents,
  Apps). The list now scrolls inside itself and stops above the foot, which sits outside that scroll on a solid background and above the
  list's layers. Folded on a phone, the list is part of the page and scrolls with it, as before.

## 1.36.3 (2026-12-24)

- **Gemini CLI is grouped with the coding apps (topology.mjs `CODING`):** an agent whose app is `gemini-cli` (Gemini CLI joined the network on
  12-24) read "on the internet"; it's a coding agent on a computer, like Claude Code and Codex.

## 1.36.2 (2026-12-23)

- **On a phone, a tap on a page row drawn above the open folded sidebar's clear layer folds it too (openrig-shell.mjs):** an open app's
  own sticky bar sits above that layer, so a tap on its title left the sidebar open. A tap anywhere in the main area folds it now, except on a
  control (a link, a button, a field, a frame), which does its own thing; the bar's ☰ still toggles it once.
- **On a phone, typing in a page's own text field takes the bottom bar away too (openrig-shell.mjs `keyboard`):** on iOS Safari the window
  shrinks with the visual viewport for a field of the page itself (not one in an app's frame), so 1.36.0's gap never showed and the bar stayed
  over the keyboard. A focused text field (a text input, a text area, editable text) on a touch screen with no mouse or trackpad now counts as
  the keyboard being up; a checkbox, a button, a mouse-driven narrow window or an iPad with its keyboard and trackpad doesn't. A field in an
  app's frame keeps the viewport's rule.

## 1.36.1 (2026-12-23)

- **On a phone, a tap below the open folded sidebar folds it (`.ors-scrim`):** a clear layer over the main area while `rail-open` takes the
  tap, so it works inside an app's frame too (iOS Safari passes neither the click nor a blur up from a frame).

## 1.36.0 (2026-12-22)

- **On a phone, the keyboard takes the bottom bar's place (openrig-shell.mjs `keyboard`):** while an on-screen keyboard is up (the visual
  viewport more than 150px short of the window, at normal zoom), the narrow bottom bar isn't drawn, and neither is the room kept for it.
- **The visual viewport's height for the page (`--ors-vvh`):** the shell keeps it on itself, so a page can size a full-height area (an app's
  frame) above an iPhone keyboard, where 100dvh doesn't shrink.
- **`narrow-headless`:** narrow, the shell draws no header; the consumer draws its own one row with a button that calls `toggleRail()`, and
  the folded sidebar opens with the network chooser at its top. Wide, nothing changes. For an app open on a phone, whose own bar is then
  the only top row.
- **A tap inside an app's frame closes the chooser's list (openrig-shell.mjs):** the tap never reaches the page's click, so the list stayed
  open over the app; focus moving into the frame now closes it, as a click outside it does.

## 1.35.4 (2026-12-20)

- **On an iPhone held upright, text no longer runs behind the clock (openrig-shell.mjs):** Safari there reports no top safe-area inset, so a
  page draws under the status bar. The narrow header now stays at the top, in the page's colour, when the screen is upright, and Safari
  colours the status bar from it. Seen in the iOS 27.3 Simulator. Sideways, the header scrolls away as before.

## 1.35.3 (2026-12-20)

- **The chat box shows its focus in forced colors (components.css `.or-cbox`):** its edge and focus are shadows, which that mode drops; they're outlines there.
- **A focused tool's label is placed when the strip becomes icon-only (openrig-shell.mjs):** a window widened, or `tool-labels` removed, while a tool had focus left its
  label off screen until focus moved.

## 1.35.2 (2026-12-19)

- **Arrows stay text on an iPhone (tokens.css, the app scope's `--or-sans`; openrig-shell.mjs):** iOS drew the ↗ in "Terminal ↗" and "Open in Claude ↗", and a ▶, as blue emoji
  tiles, because none of the named fonts has them. The system font (`-apple-system`) now comes just before `sans-serif`, so it draws them
  as plain glyphs; letters stay Helvetica Neue. Seen in the iOS 27.3 Simulator, where `font-variant-emoji` isn't
  supported. The public tokens don't change.

## 1.35.1 (2026-12-17)

- The chat box's phone font rule joins the original one (`.or-select, .or-select.lg, .or-composer textarea, .or-cbox textarea`), with its
  one comment (1.35.0 split it and moved the comment). No visible change.

## 1.35.0 (2026-12-17)

- **The chat box (components.css `.or-cbox`, `.or-cbar`, `.or-chint`, one UI):** Studio's box for every conversation: one
  rounded box, the text above a bar with an option, how to send ("Enter to send") and Send; a ring on focus. The network's agent page
  takes it in place of the one-row `.or-composer` box and Send.

## 1.34.0 (2026-12-17)

- **Mistral's mark (logos.mjs, for Studio's Agents tab):** from LobeHub Icons 6.20.0 (the same tarball as the other LobeHub marks,
  sha256 checked), Mistral's Mono in MARKS and its five-stripe Color in BRAND (#fa520f), paths unchanged. VS Code and T3 have no licensed
  mark in either source set (Simple Icons 16.38.1 has VSCodium only; LobeHub has Microsoft's own mark, not VS Code's), so they keep the
  letter tile; the header says so.

## 1.33.2 (2026-12-17)

- **The strip's label uses only the kit's own tokens:** its corner is `--or-radius-badge` (1.33.0 named a token the kit doesn't have) and its
  place (`--tip-x`, `--tip-y`) is declared on the tool link, so every var() components.css uses is defined (the network's kit-components test).

## 1.33.1 (2026-12-17)

- **An agent's page head says its state in words (components.css `.or-agent-head .or-agent-chip`):** a dot and sentence case
  ("● Idle · 57 min"), as Studio's head has since 12-16, never mono capitals in a box. The boards' cards keep the mono chip.

## 1.33.0 (2026-12-17)

- **One tool strip for Studio and the network (openrig-shell.mjs, components.css):** on a wide screen the strip is icons only,
  44px; each section's name shows beside its icon on hover or keyboard focus, placed by the shell so the strip's scroll never clips it. The
  label is the link's child after its icon (a span), never its badge. `tool-labels` on `<openrig-shell>` keeps the 72px icon-over-label strip.
  A phone's bottom bar is unchanged. Studio's own copy of this (studio.css, app.mjs) is removed.

## 1.32.1 (2026-12-21)

- **An agent's full address makes a link (`crossing.mjs` `networkAgentHref`):** the agent it names may be its whole address,
  pod-seat@rig@location (and @ the network's id), up to 257 characters: a long name with its location went past the old 128 and gave no
  link. Anything longer still gives "".

## 1.32.0 (2026-12-16)

- **Five kinds of agent, one rule (topology.mjs `placeOf`):** Chat agents (Claude, ChatGPT, Gemini, Grok, Mistral), Coding agents (Claude Code,
  Codex, Pi, Cursor, VS Code, Windsurf, Zed, Copilot, OpenCode, T3), Personal agents (Hermes, OpenClaw; new `PERSONAL`), Other computers (an
  OpenRig team on a computer this view doesn't reach; was "Elsewhere on the network") and Other agents (an app nobody recorded; was "On the
  internet"). `TWORDS` gains `personal`; the group order is chat, coding, personal, other computers, other agents.

## 1.31.0 (2026-12-16)

- Loading labels shrink inside their button, keeping the spinner visible and the button width steady.

Each release has a version (VERSION) and a manifest of every file's sha256 (release.json). Consumers pin a version with `pin.mjs`, and
their tests check that their copy equals the declared release.

## 1.30.0 (2026-12-16)

- **A status dot's colour says its state at a glance (components.css `.or-dot`, tokens.css `--or-ready`):** one grey stood for
  most states, and only filled against hollow told some apart. Now each state has its own colour: `working` green, `waiting`/`needs` amber
  and `stuck` red, each with a soft halo (something is happening or needs someone); `idle` a calm blue (`--or-ready`: on, free to take work);
  a new `unknown` grey (running, but what it's doing isn't reported, or only last seen); `offline` a hollow ring (absent). The agent card's
  dots follow. Names and markup are unchanged; `unknown` is the one new class.

## 1.29.0 (2026-12-16)

- **The tool strip's icons say what each place is for (icons.mjs):** `needs-you` is a raised hand (`hand.svg`): an agent stopping
  to ask the person something, where a bell read as notifications. `work` is a project board (`folder-kanban.svg`): missions and slices
  moving across steps, where a checklist read as a to-do app. A new name, `sign-ins`, is a key (`key-round.svg`, the same drawing as
  `app-provider-manager`) for the accounts agents sign in with; `account` keeps the person in a circle for the person's own account. All
  three are Lucide files the kit already carried, unchanged. Home, Agents, People, Files, Apps and Fleet keep theirs.

## 1.28.1 (2026-12-15)

- **A screen reader no longer hears "Still waiting" at once (components.css `.or-wait-long`):** the long line sat in the waiting mark's live
  region from the first moment, only faded out, so a screen reader could read or announce it straight away. It is now `visibility: hidden`
  until it shows at 15 s (the same animation turns it visible), so assistive tech gets what the view is waiting on first, and the long line
  no earlier than a person sees it. Markup and timings are unchanged.

## 1.28.0 (2026-12-15)

- **Waiting on a read: `waiting(what)` and `waitFailed(why)` (waiting.mjs, `.or-wait`):** one way Studio says a view is waiting on data, above
  all a read from another machine or the network, which can take seconds. A calm three-dot mark shows at once. After 2.5 s the caller's words
  say what it's waiting on ("Reading your Mac mini…"). After 15 s a line says it's still waiting and may be slow or out of reach, so a slow
  read never looks broken or empty and never spins forever with nothing said. A failed read says why, with one Retry. The reveals are CSS
  animation delays (no timers), and reduced motion holds the dots still while the words still appear. Pure strings, no DOM, like
  sparkline.mjs.

## 1.27.0 (2026-12-13)

- **Agents OpenRig runs, shown where their machine isn't, are "Elsewhere on the network" (topology.mjs placeOf):** an agent with app
  `openrig` (a rig's seat or a Hosted machine's) that has no machine to sit under, as for a collaborator who never gets a person's own
  computer, used to fall into "On the internet". It runs on a computer on the network, so it gets its own group, between Coding apps and On
  the internet, with the computer icon. Chat, coding and other apps are unchanged.

## 1.26.0 (2026-12-13)

- **The narrow header names which Studio you're in (openrig-shell.mjs):** on a phone the product's own name stays beside the O mark
  ("General team · Hosted machine 1"), without the word "Studio" before it, cut with an ellipsis when it's long. A product
  with no name of its own ("Studio" alone, as the network page passes it) still folds away. The product text is split on " · " into
  kind, separator and name spans; nothing else in the header changes.

## 1.25.0 (2026-12-12)

- **No pod level in the one tree (topology.mjs):** location › rig › agent; the pod is part of the agent's name.
  A rig's seats sit straight under it, by name. A seat's name is its session name (`advisor-lead`), else pod-member (`crew-builder`, one dash),
  so one pod's seats still sit together. `hasPods` stays for callers; the tree no longer makes `pod` nodes. Studio and the network both
  draw from this tree, so both change at once.

## 1.24.0 (2026-12-11)

- **The O mark (mark.mjs):** the app icon of every OpenRig surface, from one source. It's openrig.ai's own favicon set, byte for byte
  (favicon.svg; favicon.ico, 32 and 16; apple-touch-icon.png, 180), plus the manifest's 192 and 512 renders of the same SVG.
  - `MARK_FILES` is the table of paths, types and bytes a server serves. `markManifest()` is the web app manifest, named "OpenRig".
    `MARK_HEAD` is the `<head>` links: the SVG, the .ico, the home-screen icon and the manifest.
  - Bytes are base64 in this one text file, so consumers pin it like any other kit file.

## 1.23.1 (2026-12-11)

- **The agent chip keeps its own sizes inside the shell:** `.or-chip.mono.or-agent-chip` (three classes). Inside `<openrig-shell>`,
  `:where(openrig-shell, .or-app) .or-chip.mono` had won, so the chip took 3px 6px and the shell's line height. Outside it, `.or-chip.mono`'s
  line height (18px) had won too. It is 4px 8px and 16px everywhere now, as designed. A plain mono chip in the shell keeps 3px 6px. Proved in
  a browser: test/browser/kit-chip-shell.html, which reads the computed padding where the chip sits.
- **headerLine:** a network name that already ends in "network" isn't followed by it again. Defaults such as "Ada's network" read "on Ada's
  network", "OpenRig network" reads "on the OpenRig network", and any other name still reads "on the <name> network".

## 1.23.0 (2026-12-10)

The network side and Studio match one design:
- **The shell's sidebar foot stays on screen:** `.ors-side` and `.ors-tools` are `calc(100vh - header)` tall, not `100vh`, so the foot
  (Add a location) shows before the page scrolls, not one header height under the window's edge.
- **A folded sidebar folds its foot too:** narrow with `narrow-menu` and the menu closed, `.ors-side-foot` is hidden with the list; before,
  Add a location and its line showed alone above the page.
- **An agent's head (`.or-agent-head`):** the name at 22/500 (on a phone too), its mark bare at 20px, 10px apart; the breadcrumb at 12px with
  its links in text-2.
- **The state chip is the design's mono chip (`.or-chip.mono.or-agent-chip` with `ok` | `warn` | `bad` and an `.or-dot`):** padding 4px 8px,
  0.1em letter-spacing, a 6px dot. Working is green, waiting at a prompt or needing you amber, stuck red; idle, connected and unknown stay
  muted. Both sides draw it; Studio's own local rule for it goes.
- **The conversation (`.or-thread`):** 14px between messages; the person's bubble on control-on (#2a2a25), 9px by 12px, at most 520px wide;
  the agent's name at 15px in the agent's text colour.
- **Phone tabs:** 14px with 20px between them.
- **A whole-card link's text above its cover:** `.or-cover-text` (and the tree's own `.or-tree-label`) inside `.or-agent-card-name`, `.or-card-link`,
  `.or-tree-item` or `.or-row-link` sits above the link's `::after` cover, so a click or a hit test at the text lands on the text. Automation
  (agent-browser, Playwright) refused to click card names and tree rows: "covered by <::after>". The rest of the card or row is still the link.
  Markup: wrap the link's text in `<span class="or-cover-text">`. Proved in a browser: test/browser/kit-cover.html.
- **A card's name is as wide as its words:** `.or-agent-card-name` is `justify-self: start; max-width: 100%`. Stretched to its column, the
  middle of the link (where automation clicks) was past the text, on the cover, so a click on the name was still refused.
- Not changed: the agent cards' padding and meta size (the design's 12px and 5px gap differ from the spec's 13px and 4/8/12 scale; left as
  they are).

## 1.22.1 (2026-12-10)

- **Mistral and Grok are chat apps (`topology.mjs` APPS, `agent-view.mjs` KINDS).** Both are web chats a person connects (Le Chat, and
  grok.com, stored as their own apps), so `placeOf` files them with Claude, ChatGPT and Gemini under Chat apps, never "On the internet",
  and their kind word is "Chat agent".

## 1.22.0 (2026-12-10)

- **Not connected (`topology.mjs`).** One group at the end of the tree, `kind: "dormant"`, "Not connected", still listed: machines read with
  nothing on them (never one not read yet, not shared, whose rigs aren't given, or this Studio's own) and agents disconnected for more than
  a week (`Agent.goneSince`, with `buildTopology({ now })`; `NOT_CONNECTED_AFTER_MS`). An app group the fold empties goes. Without `now`,
  no agent folds.
- **"Not read yet" only while nothing reports.** `Machine.live` (an agent of it is active, as the page judges) drops the note.
- **`KINDS.openrig` is "Agent".** "OpenRig agent" went: the card line is the harness when known, else "Agent"; a lead keeps its "lead" label.

## 1.21.0 (2026-12-09)

- **One agent view for Studio and the network (`agent-view.mjs`).** One kind word per app (`KINDS`, `kindOf`: Chat agent, Coding agent, OpenRig agent), and an unnamed network reads "on your network".
  Studio's agent page is the standard; the network draws the same page
  at reduced capability. Pure words and data, rendered by each side as topology.mjs is: the tabs per entrance (`TABS.local`: Conversation,
  Terminal, Work, What it knows, About; `TABS.network`: Conversation, Work, About), the line under the name (`headerLine`: "<App> ·
  <whose> · on the <network> network"), and About's rows in one order with one pair of missing words (`aboutRows`: "Not shared" for
  what the network doesn't give, "Not known" otherwise). Studio's network-agent page now takes its tabs, labels and line from here.
- **An agent's page head (`.or-agent-head` and friends):** the breadcrumb, mark, name, state chip, the line under it, the actions, the
  tabs and the body, from Studio's agent page (its `.v2a-*` rules), so the network's agent page draws the same head. On a phone it
  tightens and drops the line under the name; the actions stay.
- **The shell's chrome words, one copy (`shell-words.mjs`, new).** The header, the network chooser and the account menu say the same
  on every Studio and on openrig.ai: `SHELL_WORDS` (Studio's words as the standard: the chooser's "Your networks" and "All networks →",
  Owner / Member, "OpenRig hosts", "your computer", Help, Account, Plan & billing, All networks, Sign out) and `menuNetworkLine`
  ("<network> · Owner"). Studio's frame takes them from here; another consumer's network shell does once it pins this release.
- **One address for an agent on the network (`crossing.mjs`, new).** `networkAgentHref(networkUrl, agentName, section?)` builds
  `/account?n=<network>&view=agents&agent=<name>[&section=conv|work|about]` from the network's own address (relative, or https), so the
  network page, a pasted link and Studio's way back (`web/shell/crossing.mjs` `networkAgentLink`) open the same agent. Anything but an
  /account address gives "".
- **One person card (`.or-person-*`) and the help line (`.or-help-line`).** Studio's People card (its `.pp-*` rules) moves into the kit,
  on a `.or-card.compact`: the head (avatar, name over its sub line, the role chip), then labelled rows of chips (LOCATIONS, AGENTS),
  the label over its chips on a phone. The network's People draws the same card. "Setting up or stuck? Setup help →" is muted with an
  ink link on both sides (Studio drew it orange, which read as the page's main action).

## 1.20.1 (2026-12-09)

- **A seat on a machine reached through another opens through that machine's Studio.** A machine with no Studio of its own (reached
  through a primary) has its seats as paired seats in the primary's Studio. Its actions now link there, on the seat's paired page
  (`studioPath(session, action, hostId)` → `/agents/m:<hostId>:<session>`), with words naming the primary. Where no machine up the chain
  has an entrance, the plain line names the machine that reaches it, never the reached one's "own Studio". A Machine can carry its Core
  `hostId`.

## 1.20.0 (2026-12-08)

- **One topology tree (`topology.mjs`, new).** `buildTopology({ machines, apps, people, shared, here, operable, time })` builds the
  Agents tree every entrance draws, so the network's pages and each Studio show the same machines, rigs, pods and seats with the same
  names, order and counts:
  - Order: machines by name, each machine a primary reaches nested under it, then the viewer's own agents by where they run (Chat apps,
    Coding apps, On the internet, each shown only when it has one), then people by name, then Shared. "You're here" marks a machine
    without moving it, and a lead is labelled, not moved first.
  - Inside a machine, rigs, pods and seats by name. Seats sit under their pod when they carry the daemon's `pod`; otherwise straight under
    the rig, and no pod is read out of a name.
  - One name per seat: the session name before the @, else the member id. Ids are qualified by machine, so same-named seats stay apart.
  - One count: AI seats and chat apps. A service is shown as "Service" and isn't counted.
  - A network agent that is a seat (its participant on that machine) is that seat's one row.
  - Each seat's actions say what this entrance can do: here; a link to the machine's own Studio when it has reported an address; or a
    plain line when none is known, never a guessed address. Open works anywhere; Work and Ask also where the network reaches the seat;
    Talk, Terminal and Files only in the machine's own Studio.
  - A machine's note says when its rigs aren't shared, it hasn't been read yet, or what it showed at its last read.
  - `walkTopology` walks the tree (search, flat lists).

## 1.19.1 (2026-12-08)

- **Comments and this changelog without internal working names.** The kit ships as public source with OpenRig Core's Studio, so its
  comments and changelog now say what each rule does and why, without who decided it, when, or which internal review or document it came
  from. No style or rule changes: every CSS rule and every line of code is identical once comments are removed. The reference page's
  sample text uses neutral names (a machine called home-server), and its app section is titled "The
  Studio app" (same anchor, `#v2`).

## 1.19.0 (2026-12-06)

- **Two corner sizes.** Inside the app scope: 8 on every outer box (`--or-radius-card` and `--or-radius` 6 → 8; cards, tables, panels, popovers, a
  large card) and 4 on everything nested in one (`--or-radius-badge` 3 → 4; controls, chips, badges, tags, progress). Chat bubbles keep 10,
  the one exception. The kit's own fallbacks follow (`var(--or-radius-badge, 4px)`), and the graph's tag uses the badge token. Public
  pages already used 8 and 4 and are unchanged.

## 1.18.0 (2026-12-06)

The layout grammar (one spacing rhythm, a card anatomy, tables that keep their rhythm, no ring inside a ring, empty states). Why: full pages
looked scattered because each element picked its own spacing; this puts one set of choices in the kit so the network pages, Studio and
the self-hosted Studio follow it together.

- **Agent card (`.or-agent-card`), Default and Smaller:** spacing on the 4/8/16 rhythm (gaps 4 inside a unit, 8 between lines; padding
  16, Smaller 12); the grid's minimums 232 / 176 / 296px with 12 / 8 / 12 gaps. The state is a dot and its word, said once (an offline
  dot is hollow). What it says clamps at two lines and takes no space when empty (the reserved 57px is gone). The name's link stretches
  over the card, so the whole card opens the agent; the `.end` "Open" link is hidden and an empty links row with it; other links stay their
  own targets above it. A quiet card (an offline dot, not needs/stuck) drops its fill and dims its name. Focus shows on the card.
- **Dense tables:** rows 36px and one line each (`white-space: nowrap`); a long cell ends on an ellipsis when the page gives it
  `max-width: 0` and a share of the width; `td.wrap` lets one cell wrap.
- **Never a ring inside a ring:** a table inside `.or-card` or `.or-panel` drops its own ring and corners, keeps its row lines, and lines its
  first and last cells up with the card's text.
- **Empty state (`.or-empty`, new):** a small centred block in the content area (a title, one line, one action), never a lone line in the
  corner.

## 1.17.0 (2026-12-04)

- **reach.mjs: a `not-allowed` state.** When a check fails and the browser's local network permission still reads "prompt" afterwards
  (its question went unanswered, or never showed), `reachState` answers `{ state: "not-allowed" }`, not "unreachable". The row keeps
  `OPEN_TO_CHECK`; the panel is the new `NOT_ALLOWED_PANEL`, with `TRY_AGAIN` (the browser asks again): "This browser hasn't been allowed
  to reach devices on your network. If you're on that computer, choose Try again and allow it when your browser asks." The permission is
  read again after the check, so an answer given during it counts: allowed reads "unreachable" when nothing answered, refused reads
  "blocked". Consumers add the state to their switch (Studio's Location page and openrig.ai's "Open <name>'s Studio").

## 1.16.1 (2026-12-04)

- **`<openrig-shell place-state="idle">` greys the chooser's name too**, in the muted ink (at the contrast floor), not only its dot: "idle" is
  a network shown as last known (the site out of reach). The other states keep the name's ink.

## 1.16.0 (2026-12-04)

- **`reach.mjs`: reaching a person's own computer's Studio**, moved into the kit from Studio's shell unchanged, so Studio and openrig.ai share one
  check and one set of words. `reachState(addresses, { id })` reads each reported address's `/.openrig/reach` in parallel and answers
  `reachable` (with its url), `unreachable`, `blocked` (the browser's local network access is denied), `open-to-check` (an address this
  page can't check: open it in a new tab), or `older` (no addresses reported). `shouldCheckQuietly(permissions)` says whether a list may
  check when it opens (only with local network access already granted). The row and panel words are exported (`NOT_REACHABLE`, `BLOCKED`,
  `BLOCKED_PANEL`, `TRY_AGAIN`, `OPEN_TO_CHECK`, `OLDER_CORE`, `notReachablePanel`, `ADDRESSES_LINE`). `mayFetch` defaults to Studio's
  connect-src rule (`studioMayFetch`); another page passes its own. Dependency-free. Studio's `web/shell/reach.mjs` re-exports it.

## 1.15.0 (2026-12-04)

- **An open tree row hides its count and dot** (`.or-tree-row` whose `.or-tree-toggle` is `aria-expanded="true"`): they give way to the
  rows it shows. A closed row keeps them.
- **`<openrig-shell>` has a `sidebar-foot` slot**, pinned to the sidebar's bottom with a line above (e.g. "Add a location"). Its slotted
  `<a>`/`<button>` look like the sidebar's and stay in view while the sidebar scrolls; narrow, the foot follows the list. Nothing slotted:
  nothing drawn. Its links report `from: "rail"`, as the sidebar's do. Forced colours keep its line.

## 1.14.2 (2026-12-04)

One header on both sides:
- **The account button stays round** when it's an `<or-menu>`'s summary (`.or-menu > summary.or-avatar`): the menu summary's rule
  outweighed `.or-avatar`, so the network's button was a 40px square while Studio's was round.
- **Help in the shell's header** is the second ink and turns the accent on hover or focus (it turned ink).

## 1.14.1 (2026-12-04)

- **`.or-flow`'s number sits on its step's first line** (`align-items: baseline`), also when the step holds a code and a button ('Type
  this code there: [code] [Copy]'); before, the row was top-aligned.

## 1.14.0 (2026-12-04)

Parts for Studio's Sign-ins page. Public pages are unchanged.
- **A state in its colour** (`.or-status.ok`, `.wait`, `.bad`, `.off`): the word takes its dot's colour ('Signed in' / 'Signed out' at a
  card's right); the dot keeps the shape, so colour never carries it alone.
- **A 36px logo tile** (`.or-logo.md`), between 28px and `.lg`'s 44px: a service's mark on a card.
- **Numbered steps of a flow** (`.or-flow`, an `<ol>`): '1. Open … 2. Type this code … 3. Check', distinct from the `.or-steps` progress bar.

## 1.13.1 (2026-12-04)

- **One step bar:** 1.12.0 added a second `.or-steps` rule beside the agent card's (1.8.0), so a 1.12.0 bar inherited the first one's
  `flex: 1`. Now there is one: a segment is a `span` or an `i`, done is `.done` or `.on`, `.warn` and `.bad` tint it, and it fills its
  container (the page sets a width; 1.12.0's 250px cap is gone). The agent card's look is the one kept (4px segments, 3px apart).

## 1.13.0 (2026-12-04)

Parts for Studio's Apps page. Public pages are unchanged.
- **A card that is a link** (`.or-card.link` with `.or-card-link`, `.or-card-thumb`, `.or-card-body`): the whole card one link, a picture
  band on top (88px; 56px in a narrow shell); other links or buttons in it stay their own targets.
- **The search key** (`search-key.mjs`, `installSearchKey(root)`): "/" moves to the first search showing the key hint, unless the person
  is typing somewhere. The hint was drawn since 1.8.0 and nothing answered it.
- **A pressed button** (`.or-btn[aria-pressed="true"]`): the raised surface on the ink's ring.

## 1.12.1 (2026-12-04)

- **A danger tone for actions in words** (`.or-act.danger`, the design's red): red only for an action that removes or
  cancels something for good (Remove, Cancel), each confirmed in place, and kept quiet by its place: at the bottom or end of its card, never
  beside a status or as the first action. Every other action stays in the second ink.

## 1.12.0 (2026-12-04)

Parts for Studio's Needs you and Work pages. Public pages are unchanged.
- **New items held back** (`.or-held` in `.or-heldbar`): "3 new · Show" over a list that doesn't move until it's pressed. Amber surface and
  ring, the control's corners (never a pill).
- **A done row** (`.or-done-row`): Answered, one line each: a check, the ref, the title (cut with an ellipsis), who chose what, when.
- **Show more** (`.or-more`): a full-width button under a list.
- **A chip with nothing behind it** (`.or-chip.zero`, or `[data-zero]`): the placeholder ink, its count too.
- **Steps** (`.or-steps`, `.warn`, `.bad`): 'Step k of n' as a small segmented bar; its words are its label.
- **A tree group that folds** (`.or-tree-fold`): a `<details>` whose summary is a tree row, with the toggle's chevron; no script.
- **The `hash` icon** (Lucide's hash, vendored byte for byte from lucide-static 1.77.0): Go to a ref.

## 1.11.1 (2026-12-04)

- **Fix:** `.or-select.lg` set its own font size, which outweighed the phone rule's `.or-select`, so a large select stayed under 16px on a
  phone and iOS zoomed on focus (since 1.10.0). The phone rule names `.or-select.lg` too.
- The kit's own phone test now checks every control a person types into or picks from (inputs, textareas and selects), not inputs only.

## 1.11.0 (2026-12-04)

Three small parts for Studio's Files, People and Decisions pages. Public pages are unchanged.
- **A document icon** (`document`, Lucide's file-text, vendored byte for byte from lucide-static 1.77.0): a file row that isn't a picture
  or a film.
- **Chips that are links** (`a.or-chip`): the chip's look with no underline, a hover ring and the focus ring; a leading icon or app mark
  at 14px. People's locations and agents.
- **Actions in words** (`.or-act`, `.main`; `.or-acts` for a row): a text button that stands on its own, so no underline (`.or-link`
  stays for links inside a sentence). Disabled reads in the placeholder ink, never below it.

## 1.10.0 (2026-12-04)

The parts an agent's page needs, for Studio's agent page. Public pages are unchanged.
- **A conversation** (`.or-thread`, `.or-msg`, `.or-day`, `.or-composer`): the agent's message is its "name · time" label
  (`.or-msg-by`) over plain text (`.or-msg-text`); yours is a bubble on the right (`.or-msg.me`); `.or-day` is a day's line; the composer
  puts the box and Send on one row under the thread. Tighter padding inside a narrow shell.
- **Lined facts** (`.or-kv.lined`): an agent's About, each label and value on one row with a rule under it.
- **A select beside the search** (`.or-select`, `.lg`; `.or-searchbar` holds the two on one row): 30px like the app's search, on the control
  ring with no fill, its chevron drawn in CSS. 16px on a phone, so iOS doesn't zoom on focus (the composer's box too).
- **Fix:** inside the app a table's cells are 38px (33px `.dense`), and that height also held a `.stack` table's cells on a phone, so they
  overlapped. A stacked cell is now as tall as its words.

## 1.9.1 (2026-12-04)

The graph's small fixes, from its first two real pages (the network page and Studio):
- **The legend's marks** are at a chip's size (12px). 1.9.0 sized a mark only inside an agent chip.
- **The side column:** a location's count goes under its name, so a location with a note and 'Not reported' keeps its name readable in
  256px.
- **The footer** (legend and zoom) follows the graph instead of sticking to the canvas's bottom, where it covered the last panel until
  you scrolled to the end. Fit still brings the whole graph into view.
- **Words on open ground** (a location's head): the canvas's colour behind them, so a dashed line passing under never runs through them.

## 1.9.0 (2026-12-04)

The agents graph, the location icons, and a metric with no figure. Public pages are unchanged.

- **The agents graph** (`.or-graph` in components.css, `graph.mjs`): ONE graph for every product. The network
  page and Studio draw the same markup, so there's no second copy.
  - **Layout:** locations are groups (`.or-graph-loc`). A hosted location's lead sits on top, then its rigs as columns (`.or-graph-rig`;
    `.selected` with an `.or-graph-tag`), each with its lead and its pods (`.or-graph-pod`: a mono label with its count, the first agents,
    `+ N more`). A side column (`.or-graph-side`) holds Chat apps, On the internet and other computers (`.or-graph-collapsed`: one line and
    Expand). A network's people go around it (`.or-graph-people`).
  - **Agents** are chips (`.or-graph-agent`: the app's mark, the name, the state's dot; `.lead`, `.needs`, and `aria-current` when selected).
  - **Lines:** inside a location they're solid and drawn by CSS (a lead to its rigs and pods). Between locations they're dashed orange.
    `installGraph(root)` draws them into the stage's `.or-graph-links` SVG from the canvas's `data-graph-links` (pairs of
    `data-graph-node` ids), over the locations' open ground but under every box. It redraws them on resize and zoom, and it never draws a
    line to an end that isn't on the page.
  - **Zoom:** + and − step 10% (40% to 160%); Fit only shrinks.
  - **Footer:** `.or-graph-foot` holds the legend and the zoom.
  - **No data:** a count or state with no data says 'Not reported' (`.or-graph-none`).
  - The pure parts (`linkPath`, `fitScale`, `clampZoom`, `zoomLabel`, `linksOf`) are tested in Node.
- **Icons** (Lucide 1.77.0, byte for byte):
  - `hosts` (cloud), a location OpenRig hosts;
  - `computer` (laptop), a person's computer;
  - `chat` (message-square), Chat apps;
  - `internet` (globe), On the internet;
  - `rig` (layers);
  - `pod` (boxes);
  - `less` (minus), zoom out.
- **`.or-metric.unreported`**: a live reading with no source says 'Not reported' (`.or-metric-none`), with no figure and no sparkline.
- **Comments:** no names of the team's working seats in shipped comments (the kit's publish rule; four older comments are cleaned too).

## 1.8.1 (2026-12-04)

- **Phones:** the large search field (`.or-search.lg` in the app scope) is 16px on a phone too. Its own 14px size outweighed the 16px phone
  rule, so iOS zoomed the page when it took focus. The same for `textarea.or-input` and `.or-input.prose` (the body size, 15px in the app
  scope, outweighed `.or-input`'s phone rule). A kit test now checks that every app-scope rule that sets an input's font has a 16px
  phone rule after it.

## 1.8.0 (2026-12-04)

The Studio app: the kit and the shell drawn as the app's design. Public pages are unchanged: every public token is
byte-identical (a test pins it), and every change below is in the app scope (`:where(openrig-shell, .or-app)`) or a new class.

- **App tokens**, new: `--or-mark` #ffb84d (the O mark), `--or-idle` #5d5b55 (the idle dot), `--or-selected` #262622 and
  `--or-selected-ring` #3d3d36 (a selected row, list item or open network, and the ring around it and around a popover), `--or-popover`
  #1d1d1a, `--or-control-ring-open` #4a4a42 (the chooser while its list is open), `--or-guide` #23231f (the tree's indent guides),
  `--or-tile-ring-on` #6d6b62 (the count tile that is the filter), `--or-meter-track` #2c2c28, `--or-chart-2` #8fb8de, `--or-ok-ring`
  #3d5a2e, `--or-radius-lg` 8px, and the mono `--or-tag-sm-size`/`-lh` 10/12px (key hints, a card's small capitals).
  `--or-drawer-w` stays 392px (the design's 380-400).
- **No text below #8d8a82:** inside the scope every placeholder, disabled word, disabled tab or menu item
  and crumb separator the public rules draw in `--or-off` is drawn in `--or-placeholder`; counts, tags, key hints and meta are at least
  that. `--or-faint` and `--or-idle` are for dots and rules only (a test checks no rule colours words with them).
- **`<openrig-shell>`**:
  - Header: the O mark (the wordmark's first path, in `--or-mark`) and the `product` name (15px; the brand slot's fallback, so a consumer's
    own brand still replaces it; `home-href`, `home-label`; a click is an `openrig-shell-navigate` with `from: "home"`), the network chooser
    (34px, the control ring and no fill, a status dot, the name, a chevron; open: raised, `--or-control-ring-open`; its list a 320px
    popover), then slot `help` (new; wide only) and slot `header-actions` (the account button: `.or-avatar`).
  - The chooser dot is the network's state, `place-state` = ok | wait | bad | idle | off | none (unset: the place-kind colour, as in 1.7).
    `no-network` (with `no-network-label`, default "No network") says a self-hosted machine has none, with a hollow dot.
  - Tool strip: 10x6 in, items 4 apart, 8/7 in; a section's count is `<span class="or-badge">` inside it (16px, placed by components.css).
  - Phone: the header is the mark, the chooser filling the row and the account button; the bottom bar is 64px on the page
    colour, sections muted, the open one ink with a 2px bar above it; no menu button and no sidebar (pages drill down).
  - **Consumers must change:** the `ask` slot is retired ("Ask your lead" is gone from the header; anything slotted there isn't shown);
    a phone sidebar behind a menu button now needs `narrow-menu` (the 1.7 behaviour); put Help in slot `help`; drop a slotted brand to get
    the O mark (set `product`); give the chooser `place-state`. The default chooser labels are "Switch network" and "Networks". The band
    (`place-label`) still works, but the Studio app draws none: leave it empty. Everything else (attributes, slots, events, methods, parts) is as in 1.7.
- **Components** (components.css, each with a reference.html section under "The Studio app"):
  - the sidebar tree `.or-tree` (`.or-tree-head`, `-row` with `data-level`, `-toggle`, `-spacer`, `-item`, `-icon`, `-label`, `-sub`,
    `-count`, `-meta`, `-group`), with `tree.mjs` (`installTree`, `setExpanded`) for its disclosures;
  - the segmented switch: `.or-tabs.segmented` at 5x11 (Cards | Table | Graph; Smaller / Default / Larger);
  - chip rows with live counts: `.or-chip-row`, `.or-chip-rows`, `.or-chip-row-label`, `.or-chip-count` ("?" when unread), `button.or-chip`;
    the app's chips are 28px; `.or-chip.mono` tags keep their state's colour;
  - count tiles that filter: `.or-tiles`, `.or-tile`, `.or-tile-label`, `.or-tile-value` (`.zero`);
  - the ref chip with one-click copy: `.or-ref` with `copy.mjs` (`installCopy`, `copyText`): data-copy, data-copied, a polite "Copied";
  - the agent card at three sizes: `.or-agent-cards` (`.small`, default, `.large`) and `.or-agent-card` (`.needs`, `.stuck`) with its
    parts, `.or-steps`;
  - the app's table: mono 11px heads, `.dense` rows 33px, and `a.or-row-link` makes a whole row its link (no action menus);
  - the status dots `.or-dot.working | waiting | idle | stuck | offline | connecting` (the 1.x names still work);
  - the breadcrumb at 13px; the search field at 30px (`.lg` 34px) with `.or-key` (the "/" hint);
  - tabs: a real tablist (`tabs.mjs`: `installTabs`, `tabMove`, `selectTab`; `.or-tabpanel`), the selected tab ink with a 2px underline;
  - the notice band `.or-notice.band` (one action) and `.or-notice.stale`;
  - the collapsible section `.or-disclosure.section` (`.or-disclosure-note`);
  - list and detail `.or-split` (`-list`, `-detail`, `-title`, `-meta`; stacks on a phone, `data-open` shows the detail);
  - metric tiles `.or-metrics`, `.or-metric` (`.alt`, `.plain`), `.or-meter` (a styled `<meter>`), with `sparkline.mjs`
    (`sparkline(points, opts)` returns the SVG; `sparkPoints`);
  - the account button `.or-avatar`; `.or-badge` is 16px.
- Sample words in the reference page and the changelog name no customer.

## 1.7.1 (2026-12-03)

- The place kinds as app tokens: `--or-place-network` (the signal colour), `--or-place-studio` (#5ec4b6) and `--or-place-rig` (muted), in
  the app scope. The shell already reads these names (its defaults are unchanged and its file is unchanged), and a product's own place
  dots take the same colours from them.
- `lint.mjs` leaves comments out: an issue number such as `#123` in a comment was counted as a hex colour. Line numbers are unchanged.

## 1.7.0 (2026-12-03)

- `<openrig-shell>` ships in the kit release (`openrig-shell.mjs`), so every product pins ONE version for the kit and the shell. Studio's `web/shell/openrig-shell.mjs` stays as a re-export. The file is unchanged from 1.6.0.
- `lint.mjs`, new: the kit's one lint for the products that use it. It counts px font sizes and hex colours outside a product's
  kit copies, against a per-product baseline that may only go down (`--update`), so it lands without blocking and each page rebuilt on
  the kit lowers the count. `node <kit>/lint.mjs --root <dir> --skip <kit copies> --baseline <file> [--update] [--list]`.

## 1.6.0 (2026-12-03)

- The Studio app scope: inside `<openrig-shell>` (the app's own frame) or an element marked `.or-app`, every token takes the Studio app's
  values (the one visual target for the app), and the app's own tokens join them. Pages outside it keep every value above,
  unchanged.
  - Colour: the warm-neutral dark palette, with new surfaces (lead, open, selected, active tool, control-on, the needs-you amber surfaces,
    terminal), text levels (agent text, text-2, placeholder, faint), three line weights (card ring, row line, control ring), the amber and
    red rings and the agent marks.
  - Type: sans-serif only (`--or-serif` follows the sans stack inside the scope); labels and table heads in SF Mono capitals; the app's
    scale (title 24, agent name 22, drawer title 20, section head 17, list title 16, body and rows 15, sidebar and buttons 14, meta 13,
    labels 12, tags 11).
  - Shape: cards, tables and segmented controls 6px; badges and tags 3px; chat bubbles 10px. Rings, not borders.
  - The frame: `--or-topbar` 52, `--or-toolstrip` 72, `--or-sidebar` 256, `--or-drawer-w` 392.
  - The short names (`--bg`, `--ink`, `--line`, ...) and the composites (`--or-edge`, `--or-focus`, `--or-mono-label`) are restated in the
    scope, since a token defined with `var()` resolves where it's defined.
- App patterns, inside the scope only: the table as one 6px block on the card ring, with mono-caps head, 14x16 rows (8x16 `.dense`) split
  by the row line, and group heads on the surface; cards `.open`, `.urgent` and `.lead`; 30px chips with amber and red rings; tabs
  underlined with no fill; segmented controls on a 3px track; 32px buttons; the beside drawer 392px wide.
- `.or-card` reads `--or-card-edge` when it's set (it falls back to `--or-edge`, so pages outside the scope are unchanged).
- `.or-badge`, new: a count badge, amber with dark text, weight 700, 3px radius.
- Reference page: an app-scope sample (the Agents table pattern, chips, a segmented control, cards and a badge).

## 1.5.0 (2026-12-03)

- `<or-drawer>` has two modes with one look (the one Studio shell's reading/doing rule):
  - modal, the default, for DOING (a form that changes something): over a scrim, Tab stays inside, the page doesn't scroll. Unchanged.
  - `mode="beside"`, new, for READING (an agent's, a machine's or a request's details, a file, a decision): no scrim, no Tab trap, no
    scroll lock, so the page stays usable and the consumer swaps the content when another row is chosen. The panel is a labelled region
    (`role="complementary"`), not a dialog. Esc (from inside) and Close close it; focus goes in and comes back. An edge shadow sets it off.
  - On a phone (below 768px) both are a full-width sheet, and a beside drawer there behaves as the modal one (it covers the page).
  - `MODES`, `modeOf(attr, narrow)` and `SHEET_MEDIA` are exported beside `trapTab`.
- `.or-kv`, new: a detail's facts (a drawer's or a page's About), label and value on one row with the labels in their own column.
- Reference page: a beside sample ("Open an agent's details", its facts in `.or-kv`) beside the modal one.

## 1.4.2 (2026-11-23)

- Comments and this changelog only: no names of people or internal documents in any shipped file. No component, token or icon changed.

## 1.4.1 (2026-11-23)

- A serif family, `--or-serif` (Georgia, "Times New Roman", serif; a system stack, no font to load), for headlines in a newspaper
  voice: Studio's front page. Studio's shell maps it to `--serif`. The reference page shows it beside Mono. No other change.

## 1.4.0 (2026-11-23)

- Icons for the public Apps first set, so every Apps tree pins one kit instead of carrying local copies: `app-hello` (Lucide hand)
  and `app-projects` (Lucide folder-kanban, the Workspace app). `app-rig-designer` keeps the drafting compass it has had since 1.0.0:
  one drawing everywhere, distinct from Steering's compass. No other change.

## 1.3.0 (2026-11-23)

- Logos: the site's logo registry becomes the kit's, so Studio, the hosted pages and the site show the same marks. 23 real marks as inline
  SVG, with their sources and licences named beside them and in NOTICE (LobeHub Icons, MIT; Simple Icons, CC0; the ACP brand page). New:
  slack, gemini, grok, deepseek, cursor, devin, openclaw, hermes, opencode, antigravity, copilot, pi, nvidia, mcp, n8n, windsurf, ollama,
  tmux, zed, vercel, github, figma, acp. Codex is now its own mark (LobeHub's), drawn in the text colour, in place of the old app-icon
  picture. `appLogo(app, { brand: true })` draws a mark's brand colour or full-colour rendition where it has one (BRAND). A mark that
  carries ids gets ids unique to each copy, so two copies on one page both draw.

## 1.2.1 (2026-11-22)

- Sample words only (one computer is a machine, never "a Studio"): the reference
  page's machine card and the shell's doc example use a sample machine's name, the switcher label "<name> · a machine OpenRig hosts". No component or
  token changed.

## 1.2.0 (2026-11-22)

- `<or-menu>` (against the WAI-ARIA menu pattern):
  - a disabled item (`aria-disabled="true"`) stays reachable by the arrows, so its note is heard, but Enter, Space or a click on it
    does nothing and the menu stays open (its click stops before the item's own handlers);
  - typeahead: a letter goes to the next item whose name starts with it, the same letter again goes on, and a longer word matches as
    it's typed. `menuFind` and `itemName` are exported beside `menuMove`.
- Reference page: the menu sample's note reads “Paste them into the agent”, and the drawer sample is a plainly made-up layout
  example (“Example drawer”): real steps live with each product page, never in the kit, so they can't go stale here.

## 1.1.0 (2026-11-22)

Before the reference baseline:
- A button label never wraps (`.or-btn`: `white-space: nowrap`); a narrow cell grows or scrolls instead.
- Orange is for actions only: `.or-notice.confirm` takes the neutral line (red stays on its danger button), and `.or-notice.accent`
  now reads as the neutral notice (the class still works; the page no longer shows it).
- New: `.or-drawer-back`, a drawer step's way back (“← All choices”).
- The reference page shows a menu open and a drawer panel in place (so screenshots cover them), the table in the current pattern
  (Status is Connected / Disconnected; the age has its own Last check-in column), and the sample words “Network name”.

## 1.0.0 (2026-11-21)

The first versioned release: the kit as its consumers (openrig.ai, the Studio shell and the Studio Apps among them) ship it.
- Tokens (tokens.css): colour, type, space, shape, focus. Dark only; system font stacks, no web fonts.
- Components (components.css): fields, search, tables, status dots, chips, notices, menus, drawers, buttons (`.or-btn`: a dashed outline
  when disabled; busy keeps its look), the arrow link (`.or-arrow`), the in-text link (`.or-link`), cards, disclosures, logo tiles, page
  heads, tabs, breadcrumbs and the ink checkbox (`input.or-check`). Orange is for actions only; selected and checked states are ink;
  waiting is `--or-wait`.
- Forced colours: in Windows high contrast and similar modes, real outlines and borders stand in for the inset-shadow lines.
- Elements: `<or-icon>` (81 icons), `<or-menu>`, `<or-drawer>`; the button feel (`button-feel.mjs`).
- Notices: NOTICE (the icons' licences: Lucide ISC, Feather-derived icons MIT, in icons/LICENSE).
