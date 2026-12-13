import { describe, expect, it } from "vitest";
import type { NetworkInterfaceInfo } from "node:os";
import { DAEMON_EXPOSURE_FIX, daemonExposure, interfacesWhenLocal } from "../src/daemon-listener-diagnostics.js";

const nic = (address: string, family: "IPv4" | "IPv6", internal = false) =>
  ({ address, family, internal, netmask: "", mac: "00:00:00:00:00:00", cidr: null }) as NetworkInterfaceInfo;
const lo = [nic("127.0.0.1", "IPv4", true), nic("::1", "IPv6", true)];
const withPublic = { lo0: lo, en0: [nic("192.168.1.20", "IPv4")], tailscale0: [nic("100.101.102.103", "IPv4")], eth1: [nic("203.0.113.7", "IPv4")] };
const noPublic = { lo0: lo, en0: [nic("192.168.1.20", "IPv4")], tailscale0: [nic("100.101.102.103", "IPv4")] };
const bound = (...addresses: string[]) => ({ bound: addresses.map(address => ({ address, port: 7433 })) });
const FORWARDING = "This doesn't show whether a tunnel, reverse proxy or port forward";

describe("daemonExposure: whether the daemon's bound listeners include a public address", () => {
  it("is skipped, never a pass, when /healthz reported no bound addresses", () => {
    for (const evidence of [undefined, { plan: { mode: "default" as const, hosts: ["127.0.0.1"], tailscaleDetected: false } }]) {
      expect(daemonExposure(evidence, noPublic)).toEqual({ status: "skipped", message: expect.stringContaining("Exposure unknown") });
    }
  });

  it("passes for loopback and tailnet, and the pass still says forwarding is unknown", () => {
    const result = daemonExposure(bound("127.0.0.1", "100.101.102.103"), noPublic);
    expect(result.status).toBe("pass");
    expect(result.message).toContain("No public listener: 127.0.0.1:7433, 100.101.102.103:7433.");
    expect(result.message).toContain(FORWARDING);
    expect(result.fix).toBeUndefined();
  });

  it("passes for a local network listener and says other machines on that network can reach it", () => {
    const result = daemonExposure(bound("192.168.1.20", "fe80::1"), noPublic);
    expect(result.status).toBe("pass");
    expect(result.message).toContain("192.168.1.20:7433 is a local network address, which other machines on that network can reach.");
    expect(result.message).toContain("[fe80::1]:7433 is a link-local address");
  });

  it("warns for a public listener, naming it, what the token doesn't cover, what's unknown and the fix", () => {
    const result = daemonExposure(bound("127.0.0.1", "203.0.113.7"), noPublic);
    expect(result.status).toBe("warn");
    expect(result.message).toContain("The daemon is listening on 203.0.113.7:7433, a public address.");
    expect(result.message).toContain("OPENRIG_AUTH_BEARER_TOKEN covers only the routes that check it");
    expect(result.message).toContain("depends on firewalls, NAT and port forwarding, which this check can't see");
    expect(result.fix).toBe(DAEMON_EXPOSURE_FIX);
    expect(result.fix).toContain("rig config reset daemon.host");
    expect(result.fix).toContain("clear the OPENRIG_BIND_HOST environment variable");
    expect(result.fix).toContain("Tailscale ACLs");
  });

  it("warns for a wildcard that opens a public interface, listing what it opens", () => {
    const result = daemonExposure(bound("0.0.0.0"), withPublic);
    expect(result.status).toBe("warn");
    expect(result.message).toContain("0.0.0.0:7433, every interface; on this machine that includes 192.168.1.20 (local network), 100.101.102.103 (tailnet), 203.0.113.7 (public)");
  });

  it("passes a wildcard that opens no public interface, saying what it does open", () => {
    const result = daemonExposure(bound("0.0.0.0"), noPublic);
    expect(result.status).toBe("pass");
    expect(result.message).toContain("0.0.0.0:7433 listens on every interface; on this machine that's 192.168.1.20 (local network), 100.101.102.103 (tailnet).");
    expect(daemonExposure(bound("0.0.0.0"), { lo0: lo }).message).toContain("on this machine that's no address beyond loopback.");
  });

  it("warns for a wildcard on another machine, whose interfaces can't be read from here", () => {
    const result = daemonExposure(bound("::"), undefined);
    expect(result.status).toBe("warn");
    expect(result.message).toContain("[::]:7433, every interface of the daemon's machine (which addresses that opens can't be read from here: run rig doctor there)");
  });
});

describe("interfacesWhenLocal: this machine's interfaces count only for a daemon that runs here", () => {
  it("uses them for a loopback or wildcard host, or one of this machine's addresses", () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]", "0.0.0.0", "100.101.102.103", "192.168.1.20"]) {
      expect(interfacesWhenLocal(host, noPublic)).toBe(noPublic);
    }
    const v6 = { en0: [nic("2001:db8::7", "IPv6")] };
    expect(interfacesWhenLocal("[2001:db8::7]", v6)).toBe(v6);
  });

  it("drops them for another machine's address or name", () => {
    for (const host of ["198.51.100.9", "100.101.102.104", "rig.example"]) expect(interfacesWhenLocal(host, noPublic)).toBeUndefined();
  });
});
