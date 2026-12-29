// A login switch in OpenRig's own Codex home: its auth.json is OpenRig's link to the person's sign-in, recorded by a marker
// beside it. Switching that home to a saved login first keeps that link (the file it points at, as its marker records it,
// never a copy of the sign-in) under a name in the home's saved logins, then replaces the link with the login and drops the
// marker, and leaves the person's own auth.json as it was. `rig auth switch <that name>` puts the same link back, keeping
// the login that was active then as a saved login first. A link OpenRig didn't make is still refused, as before. The
// logins are placeholders.
import { afterEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { authList, authSwitch, resolveCodexHome } from "../src/domain/codex-auth.js";
import { isOpenRigAuthLink } from "../src/domain/codex-managed-home.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

const AT = new Date("2026-12-29T22:00:00.000Z");
const KEPT = "before-switch-20261229T220000.000Z";
const LATER = new Date("2026-12-29T23:30:00.000Z");
const LATER_KEPT = "before-switch-20261229T233000.000Z";

function homes(marked: boolean) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-auth-link-")); roots.push(root);
  const personal = path.join(root, "home", ".codex"), managed = path.join(root, "openrig", "codex-home");
  for (const dir of [personal, path.join(managed, "auth-profiles")]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(personal, "auth.json"), "the person's own login (placeholder)", { mode: 0o600 });
  fs.writeFileSync(path.join(managed, "auth-profiles", "work.json"), "a saved work login (placeholder)", { mode: 0o600 });
  fs.symlinkSync(path.join(personal, "auth.json"), path.join(managed, "auth.json"));
  if (marked) fs.writeFileSync(path.join(managed, ".openrig-auth-link"), `${path.join(personal, "auth.json")}\n`, { mode: 0o600 });
  return { personal, managed, target: path.join(personal, "auth.json"), active: path.join(managed, "auth.json"),
    paths: resolveCodexHome({ HOME: path.join(root, "home"), CODEX_HOME: managed }) };
}

it("switching OpenRig's own home replaces its link with the chosen login and leaves the person's sign-in alone", () => {
  const h = homes(true);
  const result = authSwitch(h.paths, "work", { now: () => AT });
  expect(result).toMatchObject({ ok: true, name: "work", keptLink: KEPT });
  expect(fs.lstatSync(h.active).isSymbolicLink()).toBe(false);
  expect(fs.readFileSync(h.active, "utf8")).toBe("a saved work login (placeholder)");
  expect(fs.statSync(h.active).mode & 0o777).toBe(0o600);
  expect(fs.existsSync(path.join(h.managed, ".openrig-auth-link"))).toBe(false);
  expect(fs.readFileSync(h.target, "utf8")).toBe("the person's own login (placeholder)");
  if (!result.ok) return;
  // The way back is named, with what it changes: OpenRig's link to the person's file, the login active then kept first.
  expect(result.note).toContain(`rig auth switch --codex-home ${h.managed} ${KEPT}`);
  expect(result.note).toContain(h.target);
  expect(result.note).toContain("is unchanged");
});

it("keeps OpenRig's link before replacing it: the file it points at, in the home's saved logins, never a copy of the sign-in", () => {
  const h = homes(true);
  expect(authSwitch(h.paths, "work", { now: () => AT })).toMatchObject({ ok: true, keptLink: KEPT });
  const kept = path.join(h.paths.profileDir, `${KEPT}.openrig-link`);
  expect(fs.lstatSync(kept).isFile()).toBe(true);
  expect(fs.statSync(kept).mode & 0o777).toBe(0o600);
  expect(fs.statSync(h.paths.profileDir).mode & 0o777).toBe(0o700);
  expect(fs.readFileSync(kept, "utf8")).toBe(`${h.target}\n`);
  expect(fs.readFileSync(kept, "utf8")).not.toContain("placeholder");
  // It isn't a saved login: listing, and switching to it as one, still see only the logins.
  expect(authList(h.paths)).toEqual(["work"]);
  // A name the caller chose (the provider switch's recovery name) is used as given.
  const other = homes(true);
  expect(authSwitch(other.paths, "work", { keepLinkAs: "before-switch-chosen" })).toMatchObject({ ok: true, keptLink: "before-switch-chosen" });
  expect(fs.readFileSync(path.join(other.paths.profileDir, "before-switch-chosen.openrig-link"), "utf8")).toBe(`${other.target}\n`);
});

it("switching to the kept link puts OpenRig's link back, keeps the login active then first, and never writes the person's file", () => {
  const h = homes(true);
  expect(authSwitch(h.paths, "work", { now: () => AT })).toMatchObject({ ok: true });
  // The switched-in login refreshed in this home since.
  fs.writeFileSync(h.active, "the work login, refreshed here (placeholder)", { mode: 0o600 });
  const restored = authSwitch(h.paths, KEPT, { now: () => LATER });
  expect(restored).toMatchObject({ ok: true, name: KEPT, activePath: h.active, mode: "link",
    restoredLink: { target: h.target, savedBefore: LATER_KEPT } });
  expect(fs.lstatSync(h.active).isSymbolicLink()).toBe(true);
  expect(fs.readlinkSync(h.active)).toBe(h.target);
  expect(fs.readFileSync(path.join(h.managed, ".openrig-auth-link"), "utf8")).toBe(`${h.target}\n`);
  expect(isOpenRigAuthLink(h.active)).toBe(true);
  expect(fs.readFileSync(path.join(h.paths.profileDir, `${LATER_KEPT}.json`), "utf8")).toBe("the work login, refreshed here (placeholder)");
  expect(fs.readFileSync(h.target, "utf8")).toBe("the person's own login (placeholder)");
  if (restored.ok) {
    expect(restored.note).toContain(h.target);
    expect(restored.note).toContain(LATER_KEPT);
  }
  // Switching away again keeps the link again, under a new name.
  expect(authSwitch(h.paths, "work", { now: () => new Date("2026-12-30T01:00:00.000Z") }))
    .toMatchObject({ ok: true, keptLink: "before-switch-20261230T010000.000Z" });
});

it("a kept link's name already taken by a saved login changes nothing", () => {
  const h = homes(true);
  fs.writeFileSync(path.join(h.paths.profileDir, "before-x.json"), "another saved login (placeholder)", { mode: 0o600 });
  expect(authSwitch(h.paths, "work", { keepLinkAs: "before-x" })).toEqual({ ok: false, reason: "io_error" });
  expect(fs.readlinkSync(h.active)).toBe(h.target);
  expect(isOpenRigAuthLink(h.active)).toBe(true);
  expect(fs.existsSync(path.join(h.paths.profileDir, "before-x.openrig-link"))).toBe(false);
});

it("putting the link back over a link OpenRig didn't make is refused, and nothing changes", () => {
  const h = homes(true);
  expect(authSwitch(h.paths, "work", { now: () => AT })).toMatchObject({ ok: true });
  fs.rmSync(h.active);
  fs.symlinkSync("/somewhere/else/auth.json", h.active);
  expect(authSwitch(h.paths, KEPT)).toEqual({ ok: false, reason: "unsafe_path" });
  expect(fs.readlinkSync(h.active)).toBe("/somewhere/else/auth.json");
  expect(fs.existsSync(path.join(h.managed, ".openrig-auth-link"))).toBe(false);
});

it("a link without OpenRig's marker is still refused, and nothing changes", () => {
  const h = homes(false);
  expect(authSwitch(h.paths, "work")).toEqual({ ok: false, reason: "unsafe_path" });
  expect(fs.readlinkSync(h.active)).toBe(h.target);
  expect(fs.readdirSync(h.paths.profileDir)).toEqual(["work.json"]);
});

it("a marker that names another file doesn't make the link OpenRig's", () => {
  const h = homes(true);
  fs.writeFileSync(path.join(h.managed, ".openrig-auth-link"), "/somewhere/else/auth.json\n");
  expect(authSwitch(h.paths, "work")).toEqual({ ok: false, reason: "unsafe_path" });
  expect(fs.readdirSync(h.paths.profileDir)).toEqual(["work.json"]);
});
