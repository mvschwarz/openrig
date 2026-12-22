/** Paths belong to the daemon host, regardless of the browser's operating system. */
function windowsRoot(value: string): { root: string; rest: string } | null {
  if (value.startsWith("/\\")) return null;
  let path = value.replaceAll("\\", "/");
  if (/^\/\/(?:\?\/UNC\/)?[^/?]+\/[^/]+$/i.test(path)) path += "/";
  const match = /^(\/\/\?\/UNC\/[^/]+\/[^/]+\/|\/\/\?\/[A-Za-z]:\/|\/\/[^/?]+\/[^/]+\/|[A-Za-z]:\/)(.*)$/i.exec(path);
  return match ? { root: match[1]!, rest: match[2]! } : null;
}

function normalized(root: string, rest: string, windows: boolean): string {
  const parts: string[] = [];
  for (const part of rest.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  const result = root + parts.join("/");
  return windows ? result.replaceAll("/", "\\") : result;
}

export function serverPathBasename(value: string): string {
  const path = (windowsRoot(value) ? value.replaceAll("\\", "/") : value).replace(/\/+$/, "");
  return path.slice(path.lastIndexOf("/") + 1);
}

export function serverPathIsAbsolute(value: string): boolean {
  return !value.includes("\0") && (windowsRoot(value) !== null || value.startsWith("/"));
}

export function resolveServerFileReference(source: string | null | undefined, ref: string): string | null {
  if (!source || !ref || source.includes("\0") || ref.includes("\0")) return null;
  const sourceRoot = windowsRoot(source);
  if (sourceRoot) {
    const value = ref.replaceAll("\\", "/");
    const absolute = windowsRoot(ref);
    if (absolute) return normalized(absolute.root, absolute.rest, true);
    // Drive-relative refs need per-drive process cwd; the browser has no such evidence.
    if (/^[A-Za-z]:/.test(value) || value.startsWith("//")) return null;
    const parent = sourceRoot.rest.slice(0, sourceRoot.rest.lastIndexOf("/") + 1);
    return normalized(sourceRoot.root, value.startsWith("/") ? value.slice(1) : parent + value, true);
  }
  if (ref.startsWith("/")) return normalized("/", ref.slice(1), false);
  if (!source.startsWith("/")) return null;
  return normalized("/", source.slice(1, source.lastIndexOf("/") + 1) + ref, false);
}

/** Return a transport-relative path, preserving POSIX literal backslashes and case. */
export function relativeServerPath(candidate: string, directory: string): string | null {
  if (candidate.includes("\0") || directory.includes("\0")) return null;
  const win = windowsRoot(directory);
  const canonical = (value: string) => {
    const root = windowsRoot(value);
    if (!root) return value.startsWith("/") ? normalized("/", value.slice(1), false) : null;
    // Compare equivalent Windows roots without rewriting the path sent to the daemon.
    const plain = root.root.replace(/^\/\/\?\/UNC\//i, "//").replace(/^\/\/\?\//, "");
    const identity = /^[A-Za-z]:\/$/.test(plain) ? plain.toUpperCase() : plain;
    return normalized(identity, root.rest, true);
  };
  const child = canonical(candidate), parent = canonical(directory);
  if (!child || !parent || Boolean(windowsRoot(candidate)) !== Boolean(win)) return null;
  const sep = win ? "\\" : "/";
  if (child === parent) return "";
  const prefix = parent.endsWith(sep) ? parent : parent + sep;
  if (!child.startsWith(prefix)) return null;
  const relative = child.slice(prefix.length);
  return win ? relative.replaceAll("\\", "/") : relative;
}

export function serverPathIsWithin(candidate: string, directory: string): boolean {
  return relativeServerPath(candidate, directory) !== null;
}
