/** An image's type as its first bytes show it (PNG, JPEG, GIF or WebP), or null. A type comes from here, never the file's
 *  name: a model's API refuses an image whose bytes don't match its declared type, and a network's hub keeps a file with an
 *  answer only when its bytes are one of these. rig_artifact_read types its image content by it, and the network
 *  connector checks a file the close names by it before sending one with an answer. */
export function imageTypeOf(bytes: Uint8Array): string | null {
  const starts = (sig: number[], at = 0) => bytes.length >= at + sig.length && sig.every((b, i) => bytes[at + i] === b);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (starts([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (starts([0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}
