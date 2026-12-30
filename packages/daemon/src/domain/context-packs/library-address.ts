// Resolve a library address `<pack-ref>/<file>[#H2-slug[/H3-slug]]` against the context-pack library: the one resolver
// behind GET /library/resolve-address and `rig context check`, so a check says exactly what `rig context get` would.
import { readFileSync } from "node:fs";
import type { ContextPackLibraryService } from "./context-pack-library-service.js";
import type { ContextPackEntry } from "./context-pack-types.js";
import { AddressResolutionError, parseAddress, resolveAddress } from "../markdown-address.js";

export type LibraryAddressResult =
  | { ok: true; body: { address: string; packRef: string; filePath: string; headerPath?: string[]; headerLine?: number; text: string; ownText?: string } }
  | { ok: false; status: 400 | 404 | 422; body: { error: string; message: string }; candidates?: string[] };

export function resolveLibraryAddress(lib: Pick<ContextPackLibraryService, "list" | "resolveFileWithinPack">, address: string): LibraryAddressResult {
  let parsed;
  try {
    parsed = parseAddress(address);
  } catch (err) {
    return { ok: false, status: 400, body: { error: "invalid_address", message: (err as Error).message } };
  }

  // Longest-prefix pack match: pack refs and file paths share '/', so the
  // library index decides the split — never a guess. BORROWED INVARIANT,
  // named here because this loop's correctness rests on it (r1 4c rec): the
  // scanner does NOT recurse into a pack directory, so no pack ref can be a
  // segment-boundary prefix of another and this loop matches AT MOST ONE
  // pack. If sub-pack indexing is ever added, this split becomes ambiguous —
  // the no-nested-packs pin in context-pack-address-route.test.ts goes red
  // there so the change cannot land silently.
  const entries = lib.list();
  const segments = parsed.ref.split("/");
  let entry: ContextPackEntry | undefined;
  let filePath = "";
  for (let cut = segments.length - 1; cut >= 1; cut--) {
    const candidateRef = segments.slice(0, cut).join("/");
    const found = entries.find((e) => e.relativePath === candidateRef);
    if (found) {
      entry = found;
      filePath = segments.slice(cut).join("/");
      break;
    }
  }
  if (!entry) {
    return { ok: false, status: 404, body: { error: "pack_not_found", message: `no library pack matches any prefix of '${parsed.ref}' — run 'rig context list' for the available refs` } };
  }
  if (filePath.length === 0) {
    return { ok: false, status: 400, body: { error: "missing_file_path", message: `'${parsed.ref}' names pack '${entry.relativePath}' but no file within it — the addressable unit is the file: <pack-ref>/<file>[#...]` } };
  }
  const declared = entry.files.find((f) => f.path === filePath);
  if (!declared) {
    return { ok: false, status: 404, body: { error: "file_not_in_pack", message: `pack '${entry.relativePath}' declares no file '${filePath}' — declared: ${entry.files.map((f) => f.path).join(", ")}` },
      candidates: entry.files.map((f) => `${entry!.relativePath}/${f.path}`) };
  }
  let fileText: string;
  try {
    fileText = readFileSync(lib.resolveFileWithinPack(entry, filePath), "utf-8");
  } catch (err) {
    return { ok: false, status: 422, body: { error: "file_unreadable", message: `pack '${entry.relativePath}' file '${filePath}': ${(err as Error).message}` } };
  }
  if (parsed.headerPath.length === 0) {
    return { ok: true, body: { address, packRef: entry.relativePath, filePath, text: fileText } };
  }
  try {
    const section = resolveAddress(fileText, parsed.headerPath);
    return { ok: true, body: { address, packRef: entry.relativePath, filePath, headerPath: section.headerPath, headerLine: section.headerLine, text: section.text, ownText: section.ownText } };
  } catch (err) {
    if (err instanceof AddressResolutionError) {
      return { ok: false, status: 422, body: { error: "address_unresolved", message: `${parsed.ref}: ${err.message}` } };
    }
    throw err;
  }
}
