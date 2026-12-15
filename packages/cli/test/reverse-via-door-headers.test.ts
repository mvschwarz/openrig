// The CLI's first hop to this machine's own daemon relay (reverseViaLocalDaemon) carries OPENRIG_HEADERS_FILE when OPENRIG_URL names this
// daemon's sign-in door, as every other local call does (headersFileFor: same origin only). Without it the door refused `rig ps --host
// <a machine that dials in>`.
import { afterEach, describe, expect, it } from "vitest";
import { reverseViaLocalDaemon } from "../src/host-registry.js";

const keep = { url: process.env.OPENRIG_URL, file: process.env.OPENRIG_HEADERS_FILE, bearer: process.env.OPENRIG_AUTH_BEARER_TOKEN };
afterEach(() => {
  for (const [k, v] of [["OPENRIG_URL", keep.url], ["OPENRIG_HEADERS_FILE", keep.file], ["OPENRIG_AUTH_BEARER_TOKEN", keep.bearer]] as const)
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
});

describe("reverseViaLocalDaemon behind this daemon's sign-in door", () => {
  it("names OPENRIG_HEADERS_FILE on the projected entry when OPENRIG_URL is that same origin", () => {
    process.env.OPENRIG_URL = "https://home.example.ts.net:8443"; process.env.OPENRIG_HEADERS_FILE = "/h/door.headers"; delete process.env.OPENRIG_AUTH_BEARER_TOKEN;
    expect(reverseViaLocalDaemon({ id: "mini", transport: "reverse", bearer_file: "/f" }, "https://home.example.ts.net:8443")).toMatchObject({
      id: "mini", transport: "http", url: "https://home.example.ts.net:8443/api/hosts/mini/via", headers_file: "/h/door.headers" });
  });
  it("never for another origin, and not without the file", () => {
    process.env.OPENRIG_URL = "https://home.example.ts.net:8443"; process.env.OPENRIG_HEADERS_FILE = "/h/door.headers";
    expect(reverseViaLocalDaemon({ id: "mini", transport: "reverse", bearer_file: "/f" }, "http://127.0.0.1:7433")).not.toHaveProperty("headers_file");
    delete process.env.OPENRIG_HEADERS_FILE;
    expect(reverseViaLocalDaemon({ id: "mini", transport: "reverse", bearer_file: "/f" }, "https://home.example.ts.net:8443")).not.toHaveProperty("headers_file");
  });
});
