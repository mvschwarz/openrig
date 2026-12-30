// The mark that a request came to this daemon over its own link to its home: the machine's reverse-channel dialer adds it to every frame
// from the home it delivers, and nothing else knows it. A per-boot random value held only in this process (never written down, never sent
// out), so no caller can claim it, with this machine's operator token or without: X-OpenRig-Relay is a label anyone can send.
import { randomBytes, timingSafeEqual } from "node:crypto";

export const HOME_LINK_HEADER = "x-openrig-home-link";
const MARK = randomBytes(32).toString("hex");

/** The mark the dialer sets on a frame from the home (reverse-channel.ts). */
export const homeLinkMark = (): string => MARK;
/** Whether a request carries this boot's mark: it came over this machine's link to its home. @param {string | undefined} value */
export function cameOverHomeLink(value: string | undefined): boolean {
  if (typeof value !== "string") return false;
  // Compared as bytes: a value of the right length in characters can still differ in bytes, which timingSafeEqual refuses by throwing.
  const given = Buffer.from(value), mark = Buffer.from(MARK);
  return given.length === mark.length && timingSafeEqual(given, mark);
}
