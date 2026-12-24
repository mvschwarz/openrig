/** The classic UI is served under its own path (the build's `base`, `/classic/`), loopback-only, while Studio is OpenRig's
 *  main UI. In-app links that don't go through the router get the same prefix from here; tests run with the base `/`. */
export const APP_BASE = import.meta.env.BASE_URL.replace(/\/+$/, "");

/** An absolute in-app path under the classic UI's base: `/fleet` becomes `/classic/fleet`. */
export function appPath(path: string): string {
  return `${APP_BASE}${path.startsWith("/") ? path : `/${path}`}`;
}
