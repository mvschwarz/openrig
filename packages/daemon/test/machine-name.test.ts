import { describe, expect, it } from "vitest";
import { machineName, osDisplayName, studioMachineName, thisMachineDisplayName, thisMachineName, type RunNameCommand } from "../src/domain/hosts/machine-name.js";

const configured = (value: string) => ({ value, source: "file" as const });

describe("the name a person can tell a machine by", () => {
  it("uses the configured display name first", () => {
    expect(machineName({ setting: configured("Build box"), hostname: "lab-box-1", rigNames: ["lab"] })).toBe("Build box");
  });

  it("falls back to the hostname when no name is configured", () => {
    expect(machineName({ setting: { value: "localhost", source: "default" }, hostname: "lab-box-1" })).toBe("lab-box-1");
    expect(machineName({ setting: configured("   "), hostname: " lab-box-1 " })).toBe("lab-box-1");
  });

  it("falls back to the machine's one rig when the hostname says nothing", () => {
    expect(machineName({ hostname: "localhost", rigNames: ["kernel", "lab"] })).toBe("lab");
    expect(machineName({ hostname: "LOCALHOST", rigNames: ["lab", "lab"] })).toBe("lab");
    expect(machineName({ hostname: "", rigNames: ["lab"] })).toBe("lab");
  });

  it("knows no name rather than inventing one", () => {
    expect(machineName({ hostname: "localhost", rigNames: ["kernel"] })).toBeNull();
    expect(machineName({ hostname: null, rigNames: ["lab", "ops"] })).toBeNull();
    expect(machineName({})).toBeNull();
  });

  it("skips a step whose read fails", () => {
    expect(thisMachineName({ setting: () => { throw new Error("settings unreadable"); }, rigNames: () => [], hostname: () => "lab-box-1" }))
      .toBe("lab-box-1");
    expect(thisMachineName({ setting: () => null, rigNames: () => { throw new Error("no db"); }, hostname: () => "localhost" })).toBeNull();
  });
});

// The name this machine's own Studio shows in its header: the same source and order, with the hostname's short form.
describe("the name this machine's Studio shows", () => {
  const configured = (value: string) => () => ({ value, source: "file" as const });
  it("is the configured host.name when someone set it", () => {
    expect(studioMachineName({ setting: configured("Build box"), rigNames: () => ["lab"], hostname: () => "lab-box-1.example.lan" })).toBe("Build box");
  });
  it("is the hostname's short form when host.name isn't set", () => {
    const unset = () => ({ value: "localhost", source: "default" as const });
    expect(studioMachineName({ setting: unset, rigNames: () => ["lab"], hostname: () => "lab-box-1.example.lan" })).toBe("lab-box-1");
    expect(studioMachineName({ setting: unset, rigNames: () => [], hostname: () => "lab-box-1" })).toBe("lab-box-1");
    expect(studioMachineName({ setting: () => { throw new Error("settings unreadable"); }, rigNames: () => [], hostname: () => "lab-box-1.local" })).toBe("lab-box-1");
  });
  it("falls back to the one rig, then the full hostname, as before", () => {
    const unset = () => null;
    expect(studioMachineName({ setting: unset, rigNames: () => ["kernel", "lab"], hostname: () => "localhost.localdomain" })).toBe("lab");
    expect(studioMachineName({ setting: unset, rigNames: () => ["kernel"], hostname: () => "localhost.localdomain" })).toBe("localhost.localdomain");
    expect(studioMachineName({ setting: unset, rigNames: () => [], hostname: () => { throw new Error("no hostname"); } })).toBe("");
  });
});

// The display name an enroll sends (`display_name`): the name the person gave this computer. These run the lookup with a stand-in
// command (MOCKED); the last case runs the real one on whatever platform runs the test (NATIVE).
describe("the operating system's name for this computer", () => {
  const asked = (answer: string | Error) => {
    const calls: Array<{ file: string; args: string[]; timeoutMs: number }> = [];
    const run: RunNameCommand = async (file, args, timeoutMs) => { calls.push({ file, args, timeoutMs }); if (answer instanceof Error) throw answer; return answer; };
    return { calls, run };
  };

  it("reads macOS's ComputerName with scutil, bounded", async () => {
    const { calls, run } = asked("Sam's Mac mini\n");
    expect(await osDisplayName({ platform: "darwin", run })).toBe("Sam's Mac mini");
    expect(calls).toEqual([{ file: "/usr/sbin/scutil", args: ["--get", "ComputerName"], timeoutMs: 2_000 }]);
  });

  it("reads Linux's pretty hostname with hostnamectl, bounded", async () => {
    const { calls, run } = asked("Bakery box\n");
    expect(await osDisplayName({ platform: "linux", run })).toBe("Bakery box");
    expect(calls).toEqual([{ file: "hostnamectl", args: ["--pretty"], timeoutMs: 2_000 }]);
  });

  it.each([
    ["Linux with no pretty hostname set (hostnamectl prints nothing)", "linux", "\n"],
    ["a name of only spaces", "linux", "   \n"],
    ["a Mac whose ComputerName isn't set (scutil exits 1)", "darwin", Object.assign(new Error("Command failed: scutil --get ComputerName\nComputerName: not set"), { code: 1 })],
    ["a command that isn't installed", "linux", Object.assign(new Error("spawn hostnamectl ENOENT"), { code: "ENOENT" })],
    ["a command killed at its bound", "linux", Object.assign(new Error("Command failed: hostnamectl --pretty"), { killed: true, signal: "SIGKILL" })],
  ] as const)("knows no name for %s", async (_case, platform, answer) => {
    expect(await osDisplayName({ platform, run: asked(answer).run })).toBeNull();
  });

  it("takes only the first line of the answer", async () => {
    expect(await osDisplayName({ platform: "darwin", run: asked("Studio Mac\nsomething else\n").run })).toBe("Studio Mac");
  });

  it("runs nothing on another platform", async () => {
    const { calls, run } = asked("unused");
    expect(await osDisplayName({ platform: "win32", run })).toBeNull();
    expect(calls).toEqual([]);
  });

  it("runs the real command on this platform (NATIVE): a name or null, never an error, within its bound", async () => {
    const started = Date.now();
    const name = await osDisplayName();
    expect(name === null || (typeof name === "string" && name.trim() === name && name.length > 0)).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_500);
  });
});

describe("the display name an enroll sends", () => {
  it("uses the configured host.name first, without asking the operating system", async () => {
    let asked = 0;
    expect(await thisMachineDisplayName({ setting: () => configured(" Build box "), osName: async () => { asked++; return "Mac"; } })).toBe("Build box");
    expect(asked).toBe(0);
  });

  it("uses the operating system's name when host.name isn't set, is only spaces, or can't be read", async () => {
    const osName = async () => " Sam's Mac mini ";
    expect(await thisMachineDisplayName({ setting: () => ({ value: "localhost", source: "default" }), osName })).toBe("Sam's Mac mini");
    expect(await thisMachineDisplayName({ setting: () => configured("   "), osName })).toBe("Sam's Mac mini");
    expect(await thisMachineDisplayName({ setting: () => undefined, osName })).toBe("Sam's Mac mini");
    expect(await thisMachineDisplayName({ setting: () => { throw new Error("settings unreadable"); }, osName })).toBe("Sam's Mac mini");
  });

  it("is null when neither gives a name, and when the lookup fails", async () => {
    expect(await thisMachineDisplayName({ setting: () => null, osName: async () => null })).toBeNull();
    expect(await thisMachineDisplayName({ setting: () => null, osName: async () => "  " })).toBeNull();
    expect(await thisMachineDisplayName({ setting: () => null, osName: async () => { throw new Error("no"); } })).toBeNull();
  });
});
