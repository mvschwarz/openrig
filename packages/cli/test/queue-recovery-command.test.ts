import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { queueCommandWord, queueRecoveryCommand, quoteQueueRecoveryValue, withLocalEnv } from "../src/queue-recovery-command.js";

describe("queue recovery command on Windows PowerShell", () => {
  it.runIf(process.platform === "win32")("passes the original id and endpoint to rig in PowerShell", () => {
    const id = "team’s ‘task‚‛ 1";
    const url = "http://localhost:7433/team’s";
    const script = [
      "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
      "function rig { ConvertTo-Json -Compress -InputObject (@($env:OPENRIG_URL) + $args) }",
      queueRecoveryCommand(id, url),
    ].join("\n");
    const output = execFileSync("powershell.exe", [
      "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
    ], { encoding: "utf8", timeout: 15000 });
    expect(JSON.parse(output)).toEqual([url, "queue", "show", id, "--full", "--json"]);
  });

  it("doubles ASCII and curly single quotes so the value stays one single-quoted PowerShell string", () => {
    expect(quoteQueueRecoveryValue("it's", "win32")).toBe("'it''s'");
    expect(quoteQueueRecoveryValue("qitem’001", "win32")).toBe("'qitem’’001'");
    expect(quoteQueueRecoveryValue("qitem‘001", "win32")).toBe("'qitem‘‘001'");
    expect(quoteQueueRecoveryValue("a‚b‛c", "win32")).toBe("'a‚‚b‛‛c'");
  });

  it("keeps spaces inside the quoted value", () => {
    expect(quoteQueueRecoveryValue("qitem 001", "win32")).toBe("'qitem 001'");
    expect(queueRecoveryCommand("qitem 001", undefined, "win32")).toBe("rig queue show 'qitem 001' --full --json");
  });

  it("quotes a curly-quoted id in the show command", () => {
    expect(queueRecoveryCommand("qitem’001", undefined, "win32"))
      .toBe("rig queue show 'qitem’’001' --full --json");
  });

  it("quotes a curly-quoted daemon URL in the endpoint assignment", () => {
    const command = queueRecoveryCommand("qitem-002", "http://127.0.0.1:7433/x’y z", "win32");
    expect(command).toContain("$env:OPENRIG_URL = 'http://127.0.0.1:7433/x’’y z';");
    expect(command).toContain("rig queue show 'qitem-002' --full --json");
  });

  it("leaves POSIX quoting unchanged", () => {
    expect(quoteQueueRecoveryValue("it's", "linux")).toBe("'it'\\''s'");
  });

  it("leaves a plain seat bare and quotes what PowerShell would read differently", () => {
    expect(queueCommandWord("review@team", "win32")).toBe("review@team");
    expect(queueCommandWord("@team", "win32")).toBe("'@team'");
    expect(queueCommandWord("a,b", "win32")).toBe("'a,b'");
    expect(queueCommandWord("o'neil@team", "win32")).toBe("'o''neil@team'");
    expect(queueCommandWord("review@team", "linux")).toBe("review@team");
  });

  it("keeps a POSIX environment prefix and scopes the PowerShell assignment to the command", () => {
    expect(withLocalEnv("OPENRIG_SESSION_NAME", "review@team", "rig queue claim q", "linux"))
      .toBe("OPENRIG_SESSION_NAME=review@team rig queue claim q");
    expect(withLocalEnv("OPENRIG_SESSION_NAME", "o'neil@team", "rig queue claim q", "win32"))
      .toContain("$env:OPENRIG_SESSION_NAME = 'o''neil@team'; rig queue claim q }");
  });
});
