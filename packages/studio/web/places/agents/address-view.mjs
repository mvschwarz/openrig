// @ts-check
// How a network agent's address shows (address.mjs has the address itself and its words): muted monospace, byte-exact, never
// lowercased, and never a flat <slug>@n-<id> (shownAddress gives "" for one, and nothing is drawn). Only network agents have one; this
// machine's own seats keep their names.
import { html, nothing } from "../../shell/tpl.mjs";
import { shownAddress, ADDRESS_WORDS, COPIED_MS } from "./address.mjs";

/** The agent page's head: the address alone on a muted monospace line under the title. @param {unknown} address */
export const addressLine = (address) => (shownAddress(address) ? html`<p class="v2a-address or-address" data-agent-address>${address}</p>` : nothing);

/** A card's line under the name: the address alone, no label. @param {unknown} address */
export const cardAddress = (address) => (shownAddress(address) ? html`<div class="or-agent-card-address or-address" data-card-address>${address}</div>` : nothing);

/** After a name in a line of words (Work's drawer, Needs you's "From <name>"): a space, then the address in muted monospace.
 *  @param {unknown} address */
export const addressAfter = (address) => (shownAddress(address) ? html` <span class="or-address" data-agent-address>${address}</span>` : nothing);

/** A name with its address in the tooltip (Work's From -> To, an agent's direct messages, People's chips): the name alone when there's
 *  no address to show. @param {unknown} name @param {unknown} address */
export const nameWithAddress = (name, address) => { const a = shownAddress(address);
  return html`<span title=${a || nothing} data-agent-address=${a || nothing}>${name}</span>`; };

/** Copy the address, then say "Copied" on the button for COPIED_MS. The clipboard refusing leaves "Copy" as it was.
 *  @param {any} e @param {{ clipboard?: { writeText(t: string): Promise<void> }, ms?: number }} [o] */
export async function copyAddress(e, o = {}) {
  const button = e?.currentTarget ?? e?.target, value = button?.getAttribute?.("data-copy-address") ?? "";
  const clip = o.clipboard ?? globalThis.navigator?.clipboard;
  if (!button || !value || !clip) return false;
  try { await clip.writeText(value); } catch { return false; }
  button.textContent = ADDRESS_WORDS.copied;
  clearTimeout(button._orAddressTimer);
  button._orAddressTimer = setTimeout(() => { button.textContent = ADDRESS_WORDS.copy; }, o.ms ?? COPIED_MS);
  return true;
}

/** About's Address value: the kit's or-field-copy, the address as code, then "Copy". @param {unknown} address */
export const addressField = (address) => (shownAddress(address)
  ? html`<div class="or-field-copy" data-address-field><code>${address}</code><button class="or-btn small" type="button" data-copy-address=${address} aria-live="polite" @click=${copyAddress}>${ADDRESS_WORDS.copy}</button></div>`
  : nothing);
