# The Studio UI's browser gate

The Studio UI's own suite (`npm test` at the top) runs on bare Node with no dependencies. This folder is the browser half.
It's a separate package, so its one dependency, Playwright, never reaches the Studio UI itself.

## Run it

```sh
cd e2e
npm ci
npx playwright install chromium   # on Linux CI: npx playwright install --with-deps chromium
npx playwright test               # the whole gate (project "chromium")
npx playwright test --project=macos-smoke   # the short macOS pass: the @smoke tests, on a Mac's own fonts
```

`serve.mjs` serves the repository root on 127.0.0.1 (PORT, default 8791). Playwright starts it. Nothing here talks to a daemon.

## What it checks

| Spec | What a person would meet |
|---|---|
| `harnesses.spec.mjs` | Every place, drawn with lit-html from recorded reads, under the live-update case: typing while rows arrive, a stale read, leaving and coming back, a disconnect, markup drawn as text, keyed rows updated in place, the Needs poll. Each `test/browser/*.html` runs its own checks, and every one must pass. |
| `kit.spec.mjs` | The kit's reference page against approved screenshots; an action menu and the drawer by keyboard (focus in, arrows, Tab trapped, Escape back to the opener); one menu open at a time. |
| `shell.spec.mjs` | `<openrig-shell>` on its own page: places and the rail are links in labelled navs (never an ARIA menu); a place click is a cancelable navigation intent; the switcher by keyboard. |
| `offline.spec.mjs` | From a cold cache with every outside request blocked, the kit, the shell and every place still draw, and none of them asks for an outside file. |

## Screenshot baselines

Baselines live in `baselines/<platform>/`, per platform, because system fonts differ by OS.

- A run never writes or accepts a baseline (`updateSnapshots: "none"`). A missing or changed baseline fails the run.
- To propose new baselines, run `npx playwright test --update-snapshots` on the platform in question. Have someone other than
  their author review the images, and commit them only once they're approved. Nobody approves their own baselines.

Which platform holds which:

| Spec | Linux (`chromium`, the whole gate) | macOS (`macos-smoke`, the @smoke tests) |
|---|---|---|
| `kit.spec.mjs` | `reference-full.png` | `reference-full.png` |
| `terminal.spec.mjs` | all 8 shots | none: its tests aren't @smoke, so the macOS pass never runs them |

The terminal shots are the look only. What they show is checked by name in `test/browser/terminal.mjs`, which `harnesses.spec.mjs`
runs on every platform:
- the rows, the font and the box;
- the wrap at 80 columns;
- the resize to 100x30;
- the 90-column note for an unknown size;
- the full-screen prompt row;
- "Open all terminals" and its plain line;
- the tab reading "Watching" once its socket is open.

Baselines are per platform: regenerate the kit reference and terminal shots on each platform whenever their page changes. On Linux,
the terminal font has no "⎿", so the full-screen shot draws an empty box there.

The Linux baselines also depend on the machine's installed fonts, not just the OS. They were made on a Linux machine whose only fonts
are DejaVu (`fc-match sans-serif` gives DejaVu Sans, `fc-match monospace` DejaVu Sans Mono). On a machine with more fonts (Noto
Sans, for example) the page draws other glyphs and the screenshots fail, and the long kit reference screenshot can time out while
fonts load. Run the Linux gate, and regenerate its baselines, on a DejaVu-only machine. Check with `fc-list | wc -l` and `fc-match sans-serif`.

Check `fc-match Arial` and `fc-match serif` too: they must resolve to DejaVu Sans and DejaVu Serif. The kit asks for Arial before
generic sans-serif, so an installed Liberation Sans can change wrapping even when the generic font is right. Do not accept a
mixed-font screenshot as a new baseline. The Linux reference baseline covers kit 1.40.2, including its line-chart example and API
entry; the original 1.32.0 image predates that content. A taller page can be correct, but compare the changed sections before updating it.

The static server returns an empty 204 for the browser's automatic `/favicon.ico` request. All other missing files still return 404;
the browser checks keep reporting console and page errors.
