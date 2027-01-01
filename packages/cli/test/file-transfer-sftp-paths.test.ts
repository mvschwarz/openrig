import { expect, it } from "vitest";
import { buildRsyncArgv, checkRemoteSftpPath, planFileCopy } from "../src/lib/file-transfer.js";
import { buildSftpArgv } from "../src/lib/native-sftp-copy.js";

it("requires SSH host key verification in both SFTP and rsync argv builders", () => {
  const sftpArgv = buildSftpArgv({
    src: { kind: "local", path: "/tmp/a" },
    dst: { kind: "remote", path: "/srv/b", host: { id: "owned", target: "owned-host", user: "openrig", transport: "ssh" } },
    dryRun: false,
  } as never);
  expect(sftpArgv).toContain("StrictHostKeyChecking=yes");
  const rsyncArgv = buildRsyncArgv({
    src: { kind: "local", path: "/tmp/a" },
    dst: { kind: "remote", path: "/srv/b", host: { id: "owned", target: "owned-host", user: "openrig", transport: "ssh" } },
    dryRun: false,
  } as never);
  expect(rsyncArgv.join(" ")).toContain("StrictHostKeyChecking=yes");
});

it.each(["/C:/Users/acceptance/space 中文/file.txt", "/srv/space 中文/report.txt", "/srv/literal;$()'[]*.txt"])("retains binary SFTP path bytes: %s", raw => {
  expect(checkRemoteSftpPath(raw, "owned")).toEqual({ ok: true, normalizedPath: raw });
});
it.each(["/C:/fixture/report~draft.txt", "/srv/notes.txt~", "/srv/~$report.docx", "/srv/SSH~1/key"])("plans a literal tilde name for the server to qualify: %s", raw => {
  expect(checkRemoteSftpPath(raw, "owned")).toEqual({ ok: true, normalizedPath: raw });
});
it.each(["C:/relative", "/srv/../secret", "/C:/x:stream", "/srv/line\nname", "/srv/back\\slash", "/srv/.SSH/key", "/C:/Users/x/.codex./auth.json", "/srv/.openrig /db"])("refuses unsafe or protected SFTP path: %s", raw => {
  expect(checkRemoteSftpPath(raw, "owned").ok).toBe(false);
});
it.runIf(process.platform === "win32")("plans the ordinary Windows command with Unicode and a remote drive, without permitting rsync fallback", () => {
  const result = planFileCopy("./owned source.txt", "owned:/C:/Users/acceptance/space 中文/report.txt", {
    registryLoader: () => ({ ok: true, registry: { hosts: [{ id: "owned", target: "owned-host", transport: "ssh" }] } }),
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error);
  expect(result.plan.dst.path).toBe("/C:/Users/acceptance/space 中文/report.txt");
  expect(() => buildRsyncArgv(result.plan)).toThrow();
});
