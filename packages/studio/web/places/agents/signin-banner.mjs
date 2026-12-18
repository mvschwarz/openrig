// @ts-check
// Claude Code's not-signed-in banner, as the WHOLE line ('Not logged in · Please run /login'). One rule for the
// host's after-sign-in relaunch and wake (server/host.mjs) and the agent lines' words (everything.mjs sayOf), so they can't drift
// No browser or Node imports: both sides load it.
export const CLAUDE_NOT_SIGNED_IN = /^Not logged in\s*·\s*Please run \/login\.?$/;

/** Is this one message, trimmed, exactly the banner? A reply that merely mentions 'not logged in' and '/login' isn't. @param {unknown} text */
export const isNotSignedInBanner = (text) => CLAUDE_NOT_SIGNED_IN.test(String(text ?? "").trim());
/** A Conversation message that IS Claude Code's banner, in plain words: true before a sign-in and after it, never a command the person
 *  can't run in Studio (the lead's message from before its sign-in still read "Please run /login").
 *  -> the words, or null for any other message. @param {string | undefined} app @param {{ from?: unknown, text?: unknown }} m */
export const bannerWords = (app, m) => (app === "claude-code" && m?.from === "agent" && isNotSignedInBanner(m?.text) ? SIGNIN_HINT.banner : null);
/** Where a lead isn't signed in, Studio points to its own Accounts sign-in, not a terminal command. */
export const SIGNIN_HINT = { banner: "Claude wasn't signed in here yet, so this agent couldn't answer.", claude: "This agent isn't signed in to Claude.", codex: "This agent isn't signed in to Codex.", link: "Sign in from Sign-ins →", again: "Sign in again from Sign-ins →" };

// A sign-in on Accounts, told to every open Studio tab of this origin (a lead page opened BEFORE
// the sign-in, in another tab, never grew its Conversation tab). BroadcastChannel where the browser has it, and a storage event too
// (other tabs only, every browser). The receiving side is waitForConversation's re-read; nothing else listens.
export const SIGNIN_CHANNEL = "openrig-after-sign-in", SIGNIN_KEY = "openrig:after-sign-in";
/** Accounts: a sign-in for `provider` finished here (its after-sign-in ask answered). @param {string} provider */
export function announceSignIn(provider, { win = globalThis } = {}) {
  const note = { provider, at: Date.now() };
  try { if (typeof win.BroadcastChannel === "function") { const c = new win.BroadcastChannel(SIGNIN_CHANNEL); c.postMessage(note); c.close(); } } catch { /* best effort */ }
  try { win.localStorage?.setItem(SIGNIN_KEY, JSON.stringify(note)); } catch { /* storage may be off: the channel still told them */ }
}

/** Accounts asks the host to start agents waiting at a provider's sign-in once per provider AND sign-in attempt: the Sign in app's
 *  current.<p>.since (the verifiedAt of the attempt behind the current login). A sign-out and a new sign-in on one open page asks again,
 *  matching the host's own once per seat and attempt; re-reads of one sign-in never do. A sign-in with no attempt time (a token) asks
 *  once per page, as before. -> the ask's key, or null when the provider isn't signed in. @param {string} p @param {any} c */
export const askKeyOf = (p, c) => (c?.signedIn === true || c?.via === "token") ? `${p}|${typeof c?.since === "string" ? c.since : ""}` : null;

/** Does Accounts read this provider as signed in now (the Sign in app's current.<p>: signedIn true, or a token)? The agent page's "This agent
 *  isn't signed in" lines show only while it doesn't: a Conversation keeps Claude's old "Not logged in" message, and Core's startup fact can
 *  outlive the sign-in, so neither alone says it's still true (the line used to stay after signing in). A read that failed
 *  or isn't there (null) keeps the line, as before. @param {any} current the Sign in app's `current` @param {"claude" | "codex"} p */
export const signedInNow = (current, p) => current?.[p]?.signedIn === true || current?.[p]?.via === "token";
