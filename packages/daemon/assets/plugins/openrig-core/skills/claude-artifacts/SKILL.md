---
name: claude-artifacts
description: "Use when a person or Studio asks you to start a Claude artifacts folder in Studio's Files, build a page into it, bring a Claude artifact in, refresh one, or publish one back to Claude; or when a request names a Claude artifacts folder or claude.ai artifact links. Any agent can start the folder and build pages in it. Bringing in, refreshing and publishing need a Claude agent with the artifacts connector (in Claude Code, the Artifact tool)."
---

# Claude artifacts in Studio's Files

A person's Claude artifacts are private to the Claude account that made them, and only a Claude agent with the artifacts connector can
read or publish them. Studio keeps a copy of each in its Files library, where every agent on the machine (Claude, Codex, Gemini, any
coding agent) can open and change it as ordinary files. You move artifacts between the two. Studio never talks to Claude itself: it asks
you.

**What any agent can do:** start the library (below) and build a page straight into it. **What needs a Claude agent with the artifacts
connector:** bringing an artifact in, refreshing it, and publishing it back. Without the connector, answer for those: "This needs a Claude
agent with the artifacts connector," and hand the request back to whoever sent it.

## The library

- **Where it is:** a folder named exactly `Claude artifacts` at the top of a Studio Files folder, on the team's main machine. Studio looks
  for it only there. The request gives its absolute path; use that path.
- **Starting it:** Files offers "Share your Claude artifacts with your agents" on a folder with no library. It shows the person a prompt
  that names the folder's absolute path and asks you to make it. Make that folder, then tell the person in a few lines how to use it.
- **One folder per artifact:** `Claude artifacts/<slug>/`, where the slug is the title in lower case with dashes (`trip-planner`). Add `-2`,
  `-3` when the slug is taken by another artifact.
- **Inside it:**
  - every file the artifact published, at its published path (`index.html` first);
  - `artifact.json`, its record (below);
  - `COMMENTS.md` when the artifact had comments in Claude.
- **Write only inside the artifact's own folder.** Leave other artifacts' folders as they are.

`artifact.json`, written last, after every file is in place:

```json
{
  "title": "Trip planner",
  "url": "https://claude.ai/artifact/AbCdEf123456",
  "account": "the Claude account you read it with (see below)",
  "version": "the version you copied",
  "copiedAt": "2026-12-28T04:00:00Z",
  "page": "index.html",
  "kind": "page",
  "powers": ["stored data"],
  "comments": 2
}
```

- **`kind`:** `page` for a web page; `doc`, `design`, `slides` or `sheet` for an artifact made from a Claude artifact type.
- **`powers`:** the Claude-only features the page uses. See "What only works in Claude".
- **`comments`:** how many comments came across (0 when none). Leave it out when you couldn't read the comments, so 0 never stands for
  "not read".
- **`account`:** the account's name or email when your connector shows it. When it doesn't (Claude Code's Artifact tool names no
  account), write whose it is in words the person knows, such as "the reviewer seat's Claude account". Leave it out when you don't know
  it, or know only an id: Studio shows neither. It shows the account on the card as "From Claude · <account>", so keep it short.
- **`url`:** the artifact's claude.ai link, `https://claude.ai/artifact/<id>` or `https://claude.ai/code/artifact/<uuid>`. Studio shows
  no other link.

## A page made here

Any agent can build a page straight into the library: a new folder by the slug rule, its page (`index.html` first) and its files, then an
`artifact.json` with a `title`, `"page"` and `"kind": "page"`, and no `url` or `account`. Studio shows it as a card that reads "Made here".
Publishing it to Claude later is the same as publishing any artifact (below), by a Claude agent.

## Bring an artifact in

1. **Find it.** The request names it by link, or by title from the person ("my trip planner"). List the account's artifacts and match.
   If several match, or none does, answer with the candidates' titles and links and stop; never pick one silently.
   - **"Bring all my Claude artifacts":** list the account's artifacts and bring in each, one folder each. Skip any already in the library
     (the same `url`), and say which came in. Files shows up to 60.
2. **Read it whole:** the page, every file it published, its comments, and its version. Read with the connector, by link.
3. **Write the folder** as above: each file byte for byte, at its published path. Write what you read as it is, not retyped, then compare
   each file's size with what you read. Write `artifact.json` last.
   - A **typed artifact** (a Doc, a Design, Slides, a Sheet) is a fixed page Claude owns plus the account's own data files. Copy the
     data files as they are, then write an `index.html` that shows that content plainly (a Doc's Markdown as a page, a Sheet's rows as
     a table). Set `kind`, and say in the page's first line: "Made from a Claude <type>. Edit the data files to change it."
4. **What only works in Claude:** look through the page's scripts.
   - **The signs:** `window.claude` (asking Claude from the page, `use("db")` saved data, connected data), and file uploads that go to
     Claude.
   - **Record them** in `powers` with plain names: "saved data", "asks Claude", "connected data", "uploads".
   - **Never strip or rewrite** them. Most pages already say what still works without them. If a page would break outright, add one
     short notice at the top of its body: "Parts of this page only work in Claude: <powers>."
5. **Comments:** write the comments that exist in Claude once, as text, into `COMMENTS.md` (who, when, what they said, and what they
   were about), and set `comments`.
6. **Answer** with the folder's path, the title, and what came across ("3 files; it uses saved data, which only works in Claude").

## Refresh

**Refresh** is a bring-in over the same folder, when the person asks.
- Read the artifact's current version, and compare it with `artifact.json`'s `version`.
  - Same version: answer "Already up to date" and change nothing.
  - Newer: replace the files Claude publishes, keep files the person or other agents added, and rewrite `artifact.json`.
- Files and edits made in Studio since the copy are the person's. If a file you would replace has changed since `copiedAt` (its
  modified time is later), stop and ask before overwriting it.

## Publish to Claude

The request names the artifact's folder.

1. **Read `artifact.json`.**
2. **Before you publish, check for OpenRig-only things.** Say so if the page uses anything that only works inside OpenRig: links to
   this Studio, local file paths, `/api/studio/` calls, files outside its folder. Don't publish a page that would lose its own content.
3. **Your account owns the artifact or can edit it:** first read the live artifact and compare its version with the record's
   `version`.
   - **The same:** publish a new version to its link, naming that version as the one you start from.
   - **Different:** it changed in Claude since the copy. Don't publish the folder over it: the connector doesn't always refuse a
     publish built on an older version, and a newer change can be lost. Read the live files,
     merge both sides (keep every change from each; when the same lines changed, keep both and say so), then publish.
   - If the publish is refused because it changed again meanwhile, read, merge and publish again.
4. **It belongs to another account you can't edit:** publish it as a new artifact on your account. Say it plainly, never as a
   refusal: "This goes to <your account>, not <its account>."
   - Keep what the page could do: if `powers` lists saved data (or other Claude features), declare the same features on the new
     artifact. If your connector asks you to confirm that first, ask the person once, naming the feature and who will see the data.
5. **Update `artifact.json`:**
   - `version` and `copiedAt`;
   - `url` and `account` too, if it went to a new artifact;
   - and keep the original link as `"from": "<old link>"`.
6. **Answer** with the link. Sharing, publishing to the web, and who can see it are a click on claude.ai, never yours: "It's on Claude
   at <link>. To share it, open that link and use Share."
