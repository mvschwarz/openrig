// @ts-check
// The composer under a typing terminal: on a phone, typing straight into a terminal is hard, so a
// person writes (or dictates, with the keyboard's microphone) in an ordinary box and sends it to the agent's prompt, and can paste or pick a
// picture, which reaches the agent as a file path it can open (Core's image route). Send writes the words through the terminal's own input
// (Type mode's socket: a bracketed paste, then Enter in the same guarded write); nothing is sent while the socket is down.
import { atPermission, trueState } from "./agent-page.mjs";

export const COMPOSER_WORDS = Object.freeze({
  // Short enough for a phone's composer (~150 px beside Picture and Send); Picture says the rest.
  placeholder: "Write to the agent's prompt",
  send: "Send", picture: "Picture", label: "Write to the terminal",
  sendingPicture: "Sending the picture…",
  pictureBusy: "The picture is still on its way. Send once its path is at the prompt.",
  pictureIn: "The picture's path is at the prompt. Add words if you like, then Send.",
  empty: "Write something to send first.",
  pictureFailed: (/** @type {string} */ why) => why || "The picture didn't reach the agent. Try again.",
  down: "The terminal isn't connected, so nothing was sent.",
  waiting: (/** @type {string} */ n) => `${n} is waiting on a choice. Answer it first (Esc clears it), then send the picture.`,
  waitingWords: (/** @type {string} */ n) => `${n} is waiting on a choice, so your words weren't sent: Enter would pick an option. Answer it first (Esc clears it), then Send.`,
  draftWords: (/** @type {string} */ n) => `${n}'s prompt already has text in it, so your words weren't sent: Enter would send both together. Clear it in the terminal, then Send.`,
  joinedWords: (/** @type {string} */ n) => `Your words reached ${n}'s prompt, but other text joined them there, so Enter wasn't pressed. Check the terminal: send it from there, or clear it.`,
  stagedWords: (/** @type {string} */ n) => `Your words reached ${n}'s prompt, but Enter wasn't pressed. Check the terminal: send them from there, or clear them.`,
  talkHeld: (/** @type {string} */ n) => `Talk kept your words from ${n}'s terminal (its line beside the terminal says why). They're back in the box.`,
  unconfirmed: (/** @type {string} */ n) => `OpenRig couldn't confirm your words were sent to ${n}. Check the terminal before sending again.`,
  notSent: (/** @type {string} */ n) => `Your words didn't reach ${n}'s prompt. They're back in the box: Send again.`,
});

/** Whether the agent is waiting on a choice in its terminal: the roster's own "waiting" state, or the agent page's own rule for a
 *  prompt (atPermission: Core's activity "needs-input", which is how a Claude Code permission question arrives; its state stays "running"). */
export const waitingOnChoice = (/** @type {any} */ a) => a?.state === "waiting" || atPermission(a);

/** Whether a fresh read positively says the agent isn't waiting on a choice: it's offline, or Core reads it working or idle. A reading
 *  Core couldn't make ("unknown", or no activity at all) says nothing either way, so a person's tap still goes. @param {any} a */
export const notWaitingNow = (a) => {
  if (!a || waitingOnChoice(a)) return false;
  const act = a?.about?.activity ?? a?.activity;
  return trueState(a) === "offline" || act === "working" || act === "idle";
};

/** The agent as the roster has it now (not as it was when the view opened: a menu may have come up, or been answered, since). Falls
 *  back to `a` when the roster can't be read. @param {any} ctx @param {any} a */
export const freshAgent = async (ctx, a) => (await ctx.api("/api/studio/agents", { fresh: true }).catch(() => null))?.agents?.find?.((/** @type {any} */ x) => x?.id === a.id) ?? a;

/** The picture types Core takes as they are; anything else (HEIC, a huge PNG) is redrawn as a JPEG first. */
export const SENDABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export const PICTURE_MAX = 9.5 * 1024 * 1024;   // under Core's 10 MB, with room for a redraw's rounding
export const needsRedraw = (/** @type {{ type: string, size: number }} */ f) => !SENDABLE.has(f.type) || f.size > PICTURE_MAX;

/** The frame that puts words at the prompt and presses Enter after them (Core's text frame with submit: the Enter goes in the same
 *  guarded write, and never when the words didn't land). Control characters other than newline and tab are dropped: pasted from a
 *  terminal, an escape such as the end of a bracketed paste would otherwise arrive as keystrokes. Empty words: nothing, unless a picture's
 *  path is waiting at the prompt (pictureWaiting), when Send submits no words: Core presses Enter only after the same checks as for words
 *  (no menu on the screen, nothing else at the prompt), never as a bare Enter key. */
export function sendFrames(words, { pictureWaiting = false } = {}) {
  const t = String(words ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trimEnd();
  return t ? [{ type: "text", text: t, submit: true }] : pictureWaiting ? [{ type: "text", text: "", submit: true }] : [];
}

/** Send's state and steps for one composer. What it sends is what the box held when Send was pressed: the box stays editable while
 *  the roster is read, and words written meanwhile stay there for the next Send. One Send at a time. Each Send says how many of the
 *  pictures already at the prompt it covers, so a picture delivered after Send was pressed waits for the next one (Core holds a Send
 *  whose prompt has more). `held(why, o)` is Core saying a Send didn't go: words that never left come back to an empty box; words
 *  already at the prompt (staged) don't come back, and the page says where they are.
 *  @param {{ box: { value: string }, open: () => boolean, fresh: () => Promise<any>, send: (frame: any) => void, live: () => void,
 *    say: (words: string) => void, name: string, typed?: () => void, signal?: AbortSignal }} io */
export function composerSender(io) {
  if (io.typed) /** @type {any} */ (io.box).addEventListener?.("input", io.typed, { signal: io.signal });
  let pictures = 0;   // pictures delivered to the prompt that no Send has covered yet: an empty Send sends them on their own
  let lastSent = { id: "", words: "", pictures: 0 };   // the last Send, so a held-back one puts back only its own words
  let submitting = false, sends = 0;
  return {
    get pictureWaiting() { return pictures > 0; },
    pictureDelivered() { pictures++; },
    /** @param {{ pictureBusy?: boolean }} [o] */
    async submit({ pictureBusy = false } = {}) {
      if (submitting) return;
      if (!io.open()) { io.say(COMPOSER_WORDS.down); return; }
      if (pictureBusy) { io.say(COMPOSER_WORDS.pictureBusy); return; }
      const words = io.box.value, covered = pictures;
      const frames = sendFrames(words, { pictureWaiting: covered > 0 });
      if (!frames.length) { io.say(COMPOSER_WORDS.empty); return; }
      submitting = true;
      try {
        // Words then Enter at a numbered menu: the menu ignores the words and Enter picks its highlighted option (a permission's "Yes").
        // While it waits on a choice, the words stay in the box and the choice is answered first (the unstick keys, or the terminal).
        if (waitingOnChoice(await io.fresh())) { io.say(COMPOSER_WORDS.waitingWords(io.name)); return; }
        if (!io.open()) { io.say(COMPOSER_WORDS.down); return; }
        const id = `s${Date.now().toString(36)}${++sends}`;
        io.live();   // the words go, and the view goes back to live to see them land
        for (const f of frames) io.send({ ...f, id, pictures: covered });
        lastSent = { id, words, pictures: covered };
        pictures -= covered;
        if (io.box.value === words) io.box.value = "";
        io.say("");
      } finally { submitting = false; }
    },
    /** @param {string} why @param {{ staged?: boolean, id?: string | null }} [o] */
    held(why, { staged = false, id = null } = {}) {
      if (id && id !== lastSent.id) return;   // about an earlier Send: this composer has moved on
      pictures += lastSent.pictures;   // its pictures are still at the prompt, unsent
      lastSent = { ...lastSent, pictures: 0 };
      // Joined by other text, or otherwise stopped after the words were pasted: they're at the prompt already, so they don't come back.
      if (why === "words_changed") { io.say(COMPOSER_WORDS.joinedWords(io.name)); return; }
      // Staged: a menu that came up or a terminal that closed means Enter was never pressed. Any other failure after the paste (Enter
      // itself failing, a paste whose end wasn't confirmed) may have gone: say it couldn't be confirmed, never that it didn't go.
      if (staged) { io.say(why === "choice_waiting" || why === "terminal_closed" ? COMPOSER_WORDS.stagedWords(io.name) : COMPOSER_WORDS.unconfirmed(io.name)); return; }
      if (!io.box.value && lastSent.words) io.box.value = lastSent.words;
      io.say(why === "draft_waiting" ? COMPOSER_WORDS.draftWords(io.name) : why === "choice_waiting" ? COMPOSER_WORDS.waitingWords(io.name)
        : why.startsWith("talk_") ? COMPOSER_WORDS.talkHeld(io.name) : COMPOSER_WORDS.notSent(io.name));
    },
  };
}

/** A Blob as base64 (no data: header). */
export async function base64Of(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = ""; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** A picture Core can take: as it is, or redrawn as a JPEG no wider or taller than 2400 px (a browser decodes HEIC for us). */
export async function sendablePicture(file) {
  if (!needsRedraw(file)) return file;
  const img = await createImageBitmap(file);
  const k = Math.min(1, 2400 / Math.max(img.width, img.height));
  const c = new OffscreenCanvas(Math.round(img.width * k), Math.round(img.height * k));
  c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
  return await c.convertToBlob({ type: "image/jpeg", quality: 0.85 });
}
