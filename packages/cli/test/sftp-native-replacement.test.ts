import { expect, it } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runNativeSftpCopy } from "../src/lib/native-sftp-copy.js";

// The peer reports the actual stage metadata and checks which requests ran.
const peer = String.raw`
const u=n=>{const b=Buffer.alloc(4);b.writeUInt32BE(n);return b},s=t=>Buffer.concat([u(Buffer.byteLength(t)),Buffer.from(t)]);
const [type, outcome] = process.argv.slice(1);
const directory=type==='directory', different=type==='different group';
const fresh=type==='new file', quick=type==='quick check', denied=outcome==='deny metadata', lost=outcome==='lost backup reply';
const oldMode=quick?0o644:0o640, expectedMode=fresh||directory?0o600:oldMode;
let input=Buffer.alloc(0),ownershipWrites=0,renames=0,removals=0,opens=0,permissions=0o600,
  atime=1200000000,mtime=1200000000,bytes=0,uid=1,gid=2;
const send=(t,b)=>process.stdout.write(Buffer.concat([u(b.length+1),Buffer.from([t]),b]));
const status=(id,c)=>send(101,Buffer.concat([id,u(c),s(c?'permission denied':''),s('')]));
function attrs(id,old) {
  const known=type!==(old?'missing old IDs':'missing staged IDs');
  const size=old?(quick?39:19):bytes;
  const mode=old?(directory?0o040700:0o100000|oldMode):0o100000|permissions;
  send(105,Buffer.concat([id,u(known?15:13),Buffer.from(size.toString(16).padStart(16,'0'),'hex'),
    ...(known?[u(uid),u(old&&different?42:gid)]:[]),u(mode),u(old?1200000000:atime),u(old?1200000000:mtime)]));
}
process.stdin.on('data',chunk=>{input=Buffer.concat([input,chunk]);while(input.length>=4&&input.length>=4+input.readUInt32BE()){
 const n=input.readUInt32BE(),p=input.subarray(4,4+n);input=input.subarray(4+n);
 if(p[0]===1){send(2,Buffer.concat([u(3),s('posix-rename@openssh.com'),s('1')]));continue}
 const id=p.subarray(1,5);
 if(p[0]===16){send(104,Buffer.concat([id,u(1),s('/owned'),s(''),u(0)]));continue}
 if(p[0]===7){if(fresh)status(id,2);else attrs(id,true);continue}
 if(p[0]===11){send(102,Buffer.concat([id,s('directory')]));continue}
 if(p[0]===12){status(id,1);continue}
 if(p[0]===15){removals++;status(id,0);continue}
 if(p[0]===3){opens++;send(102,Buffer.concat([id,s('stage')]));continue}
 if(p[0]===6){const at=9+p.readUInt32BE(5)+8;bytes+=p.readUInt32BE(at);status(id,0);continue}
 if(p[0]===4){status(id,0);continue}
 if(p[0]===8){attrs(id,false);continue}
 if(p[0]===10){let at=9+p.readUInt32BE(5);const flags=p.readUInt32BE(at);at+=4;
  if(flags&2){
   ownershipWrites++;
   if(p.readUInt32BE(at)!==1||p.readUInt32BE(at+4)!==(different?42:2))process.exit(8);
   if(outcome==='allow ownership'){gid=42;status(id,0)}else status(id,3);
   continue
  }
  if(denied){status(id,3);continue}
  if(flags&4){permissions=p.readUInt32BE(at);at+=4}
  if(flags&8){atime=p.readUInt32BE(at);mtime=p.readUInt32BE(at+4)}status(id,0);continue}
 if(p[0]===200||p[0]===18){renames++;if(lost)process.exit(0);status(id,0);continue}
 process.exit(9);
}});
process.stdin.on('end',()=>process.exit(
  ownershipWrites===(different||type==='missing staged IDs'?1:0)
  && renames===(denied||quick?0:directory?2:1)
  && removals===(directory&&!denied?1:0)
  && opens===(quick?0:1)
  && (denied||quick||permissions===expectedMode)?0:7));
`;

it.skipIf(process.platform !== "win32").each([
  ["file", "accepted"], ["directory", "accepted"], ["new file", "accepted"], ["quick check", "accepted"],
  ["file", "deny metadata"], ["directory", "deny metadata"], ["directory", "lost backup reply"],
  ["different group", "deny ownership"], ["different group", "allow ownership"],
  ["missing old IDs", "accepted"], ["missing staged IDs", "accepted"],
])("uploads a Windows file to POSIX (%s, %s)", async (type, metadata) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "openrig-sftp-replacement-")), source = path.join(root, "source");
  let child: ChildProcessWithoutNullStreams | undefined;
  try {
    await writeFile(source, "new upload payload with different bytes");
    await utimes(source, 1200000000, 1200000000);
    // A drive-looking operand can still be a POSIX server path.
    const remotePath = type === "new file" ? "/C:/owned/destination" : "/owned/destination";
    const result = await runNativeSftpCopy({ src: { kind: "local", path: source }, dst: { kind: "remote", path: remotePath, host: { id: "owned", target: "owned", transport: "ssh" } }, dryRun: false }, () => {
      child = spawn(process.execPath, ["-e", peer, type!, metadata!], { stdio: "pipe", windowsHide: true });return child;
    });
    expect(result.ok, result.stderr).toBe(metadata !== "deny metadata" && metadata !== "lost backup reply");
    if (metadata === "deny metadata") {
      expect(result.stderr).toContain("permission denied");
      expect(result.hint).toContain("existing destination was not removed");
    }
    if (type === "quick check") expect(result).toMatchObject({ filesTransferred: 0, stdout: "" });
    if (metadata === "deny ownership") expect(result.warnings).toEqual(["Destination ownership for /owned/destination: GID 42 → 2."]);
    if (metadata === "allow ownership") expect(result.warnings).toBeUndefined();
    if (type === "missing old IDs") expect(result.warnings?.[0]).toContain("UID unknown → 1, GID unknown → 2");
    if (type === "missing staged IDs") expect(result.warnings?.[0]).toContain("UID 1 → unknown, GID 2 → unknown");
    if (metadata === "lost backup reply") {
      expect(result.hint).toMatch(/Original recovery path \(existence unconfirmed\): .*\.openrig-replaced-/);
    }
    expect(child?.exitCode).toBe(0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
