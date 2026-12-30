// rig host dial-home turned away by Cloudflare's own refusal in front of the home (lastLink.blocked): the command says who can let this
// computer through, with the home's address as given, never "try from another network" alone.
import { describe, expect, it } from "vitest";
import { dialBlockedWords } from "../src/commands/host.js";

describe("dial-home blocked words", () => {
  it("names the home and who acts, and keeps an address's own case", () => {
    expect(dialBlockedWords("box-d.example.test")).toBe("box-d.example.test turned this computer away before OpenRig could answer: the web protection in front of it blocked the connection, which can happen from some data-center addresses. Nothing on this computer is wrong. If box-d.example.test is a Hosted machine, ask support at https://app.openrig.ai/account#help and we'll let this computer through. If it's a server you run, allow this computer in its web protection.");
    expect(dialBlockedWords(undefined).startsWith("The home machine turned this computer away")).toBe(true);
    expect(dialBlockedWords(undefined)).toContain("If the home machine is a Hosted machine");
  });
});
