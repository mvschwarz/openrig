import { describe, expect, it } from "vitest";
import { machineName, thisMachineName } from "../src/domain/hosts/machine-name.js";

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
