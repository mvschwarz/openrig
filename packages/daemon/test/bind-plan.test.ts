import { describe, it, expect } from "vitest";
import net from "node:net";
import type { NetworkInterfaceInfo } from "node:os";
import { classifyListenAddress, exposureLogLine, publicExposure, resolveBindPlan, wildcardExposure } from "../src/domain/bind-plan.js";

// OPR.0.5.5.20 — bind intent has unambiguous provenance. The incident shape (operator
// baton qitem-20260827070400): a maintenance command in a managed environment carried
// OPENRIG_HOST=127.0.0.1; the daemon took single-bind and silently dropped Tailscale.

describe("S20 — resolveBindPlan: routing env is never bind intent", () => {
  it("INCIDENT SHAPE: injected routing env + no dedicated intent → DEFAULT multi-bind, both listeners, ignore is VISIBLE", () => {
    const plan = resolveBindPlan({ bindHostEnv: undefined, routingHostEnv: "127.0.0.1", tailscaleIp: "100.95.124.60" });
    expect(plan.mode).toBe("default");
    expect(plan.hosts).toEqual(["127.0.0.1", "100.95.124.60"]); // the Tailscale listener SURVIVES
    expect(plan.tailscaleDetected).toBe(true);
    expect(plan.ignoredRoutingHost).toBe("127.0.0.1"); // never silent — the provenance line's input
  });

  it("dedicated intent takes the explicit single-bind branch (the operator's channel, byte-uninjectable by managed env)", () => {
    const plan = resolveBindPlan({ bindHostEnv: "100.88.0.20", routingHostEnv: "127.0.0.1", tailscaleIp: "100.88.0.20" });
    expect(plan.mode).toBe("explicit");
    expect(plan.hosts).toEqual(["100.88.0.20"]);
    expect(plan.ignoredRoutingHost).toBeUndefined(); // intent declared — nothing ignored
  });

  it("no env at all: default loopback-only without tailscale; loopback+tailscale when present", () => {
    expect(resolveBindPlan({ bindHostEnv: undefined, routingHostEnv: undefined, tailscaleIp: null }))
      .toEqual({ mode: "default", hosts: ["127.0.0.1"], tailscaleDetected: false });
    expect(resolveBindPlan({ bindHostEnv: undefined, routingHostEnv: undefined, tailscaleIp: "100.64.0.9" }).hosts)
      .toEqual(["127.0.0.1", "100.64.0.9"]);
  });

  it("whitespace-only dedicated env is ABSENT (never an accidental single-bind on an empty string)", () => {
    const plan = resolveBindPlan({ bindHostEnv: "   ", routingHostEnv: undefined, tailscaleIp: "100.64.0.9" });
    expect(plan.mode).toBe("default");
    expect(plan.hosts).toEqual(["127.0.0.1", "100.64.0.9"]);
  });
});

const nic = (address: string, family: "IPv4" | "IPv6", internal = false) =>
  ({ address, family, internal, netmask: "", mac: "00:00:00:00:00:00", cidr: null, ...(family === "IPv6" ? { scopeid: 0 } : {}) }) as NetworkInterfaceInfo;

// Synthetic interfaces: loopback, a home network with IPv6, a tailnet address and one public address.
const interfaces = {
  lo0: [nic("127.0.0.1", "IPv4", true), nic("::1", "IPv6", true)],
  en0: [nic("192.168.1.20", "IPv4"), nic("fe80::1", "IPv6"), nic("2001:db8::7", "IPv6")],
  tailscale0: [nic("100.101.102.103", "IPv4")],
  eth1: [nic("203.0.113.7", "IPv4")],
};
const noPublic = { lo0: interfaces.lo0, en0: [nic("192.168.1.20", "IPv4")], tailscale0: interfaces.tailscale0 };

describe("classifyListenAddress: the range a listen address is in", () => {
  it.each([
    ["127.0.0.1", "loopback"], ["127.255.255.254", "loopback"], ["::1", "loopback"], ["[::1]", "loopback"],
    ["::ffff:127.0.0.1", "loopback"], ["localhost", "loopback"], ["LOCALHOST.", "loopback"],
    ["100.63.255.255", "public"], ["100.64.0.0", "tailnet"], ["100.127.255.255", "tailnet"], ["100.128.0.0", "public"],
    ["fd7a:115c:a1e0::1", "tailnet"], ["fd7a:115c:a1e1::1", "private"],
    ["10.0.0.1", "private"], ["172.15.255.255", "public"], ["172.16.0.0", "private"], ["172.31.255.255", "private"],
    ["172.32.0.0", "public"], ["192.168.1.20", "private"], ["::ffff:10.1.2.3", "private"],
    ["fbff::1", "public"], ["fc00::1", "private"], ["fdff::1", "private"],
    ["169.254.1.1", "link-local"], ["fe80::1", "link-local"], ["fe80::1%en0", "link-local"],
    ["0.0.0.0", "wildcard"], ["::", "wildcard"], ["[::]", "wildcard"],
    ["203.0.113.7", "public"], ["192.0.2.12", "public"], ["::ffff:203.0.113.7", "public"], ["2001:db8::12", "public"],
  ])("%s is %s", (address, kind) => {
    expect(classifyListenAddress(address)).toBe(kind);
  });

  it("counts a name or anything it can't read as public, never as safe", () => {
    for (const address of ["rig.example", "", "not an address", "300.1.2.3"]) expect(classifyListenAddress(address)).toBe("public");
  });
});

describe("wildcardExposure and publicExposure: what a listener opens on this machine", () => {
  it("0.0.0.0 opens every non-internal IPv4 address, each classified", () => {
    expect(wildcardExposure("0.0.0.0", interfaces)).toEqual([
      { address: "192.168.1.20", class: "private" },
      { address: "100.101.102.103", class: "tailnet" },
      { address: "203.0.113.7", class: "public" },
    ]);
  });

  it(":: opens IPv6 and, dual-stack, IPv4 too", () => {
    expect(wildcardExposure("::", interfaces)).toEqual([
      { address: "192.168.1.20", class: "private" },
      { address: "fe80::1", class: "link-local" },
      { address: "2001:db8::7", class: "public" },
      { address: "100.101.102.103", class: "tailnet" },
      { address: "203.0.113.7", class: "public" },
    ]);
  });

  it("opens nothing beyond loopback on a loopback-only machine, and reads a numeric family", () => {
    expect(wildcardExposure("0.0.0.0", { lo0: interfaces.lo0 })).toEqual([]);
    const numeric = { en0: [{ ...nic("2001:db8::9", "IPv6"), family: 6 } as unknown as NetworkInterfaceInfo] };
    expect(wildcardExposure("::", numeric)).toEqual([{ address: "2001:db8::9", class: "public" }]);
    expect(wildcardExposure("0.0.0.0", numeric)).toEqual([]);
  });

  it("names the public addresses only: the listener itself, or a wildcard's public interfaces", () => {
    expect(publicExposure("203.0.113.7", interfaces)).toEqual(["203.0.113.7"]);
    expect(publicExposure("::ffff:203.0.113.7", interfaces)).toEqual(["203.0.113.7"]);
    expect(publicExposure("0.0.0.0", interfaces)).toEqual(["203.0.113.7"]);
    expect(publicExposure("::", interfaces)).toEqual(["2001:db8::7", "203.0.113.7"]);
    for (const address of ["127.0.0.1", "100.101.102.103", "192.168.1.20", "fe80::1"]) expect(publicExposure(address, interfaces)).toEqual([]);
    expect(publicExposure("0.0.0.0", noPublic)).toEqual([]);
  });

  // wildcardExposure counts IPv4 interfaces for "::" because Node binds it dual-stack by default. Checked on loopback only.
  it("Node's :: listener accepts IPv4 on this platform", async (ctx) => {
    const server = net.createServer(socket => socket.end());
    const listening = await new Promise<boolean>(resolve => {
      server.once("error", () => resolve(false));
      server.listen(0, "::", () => resolve(true));
    });
    if (!listening) { ctx.skip(); return; }
    try {
      const { port } = server.address() as net.AddressInfo;
      const connected = await new Promise<boolean>(resolve => {
        const socket = net.connect(port, "127.0.0.1", () => { socket.destroy(); resolve(true); });
        socket.once("error", () => resolve(false));
      });
      expect(connected).toBe(true);
    } finally {
      await new Promise(resolve => server.close(resolve));
    }
  });
});

describe("exposureLogLine: the daemon's line at bind", () => {
  const settings = "OPENRIG_BIND_HOST where the daemon starts";

  it("says a public listener's address, that the token covers only some routes, what's unknown, and the remedy", () => {
    const line = exposureLogLine("The daemon", "203.0.113.7", 7433, interfaces, settings);
    expect(line).toMatch(/^\[exposure\] WARNING: The daemon is listening on 203\.0\.113\.7:7433, a public address\. /);
    expect(line).toContain("a bearer token covers only the routes that check one");
    expect(line).toContain("depends on firewalls, NAT and forwarding, which aren't visible here");
    expect(line).toContain("unset OPENRIG_BIND_HOST where the daemon starts, then restart");
    expect(line).toContain("Guide: docs/reference/daemon-http-clients.md");
  });

  it("names the public addresses a wildcard opens, bracketing IPv6", () => {
    expect(exposureLogLine("The daemon", "0.0.0.0", 7433, interfaces, settings))
      .toContain("listening on 0.0.0.0:7433, which on this machine includes the public address 203.0.113.7.");
    expect(exposureLogLine("The guest activity listener", "::", 7442, interfaces, "OPENRIG_GUEST_ACTIVITY_HOST"))
      .toContain("The guest activity listener is listening on [::]:7442, which on this machine includes the public addresses 2001:db8::7, 203.0.113.7.");
  });

  it("says nothing for loopback, tailnet, local network, link-local, or a wildcard with no public interface", () => {
    for (const address of ["127.0.0.1", "::1", "100.101.102.103", "fd7a:115c:a1e0::5", "192.168.1.20", "169.254.3.4"]) {
      expect(exposureLogLine("The daemon", address, 7433, interfaces, settings)).toBeUndefined();
    }
    expect(exposureLogLine("The daemon", "0.0.0.0", 7433, noPublic, settings)).toBeUndefined();
  });
});
