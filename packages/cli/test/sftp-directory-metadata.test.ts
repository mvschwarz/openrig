import { expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdtemp, mkdir, readFile, readdir, realpath, rm, rmdir, utimes, writeFile } from "node:fs/promises";
import { sftpTempRoot } from "./helpers/sftp-temp.js";
import path from "node:path";
import { runNativeSftpCopy } from "../src/lib/native-sftp-copy.js";
import { SftpClient, SftpStatusError } from "../src/lib/sftp-protocol.js";

const server=process.env.OPENRIG_TEST_SFTP_SERVER??(process.platform==="win32"?path.join(process.env.SystemRoot??"C:/Windows","System32/OpenSSH/sftp-server.exe"):"/usr/lib/openssh/sftp-server");
const remote=(file:string)=>process.platform==="win32"?"/"+file.replaceAll("\\","/"):file;
async function cleanup(root:string){
  const canonical=await realpath(root),temporary=await realpath(sftpTempRoot);
  if(path.dirname(canonical)!==temporary||!path.basename(canonical).startsWith("openrig-dir-"))throw new Error("Unexpected directory-metadata fixture root");
  await rm(canonical,{recursive:true,force:true});
}

it.skipIf(!existsSync(server)).each([false, true])("qualifies actual receiver names before publication (normalization collision=%s)", async collision => {
  const root = await mkdtemp(path.join(sftpTempRoot, "openrig-dir-names-"));
  const source = path.join(root, "source"), destination = path.join(root, "destination");
  const names = ["\u00e9.txt", "e\u0301.txt"];
  const original = SftpClient.prototype.lstat;
  const lookup = vi.spyOn(SftpClient.prototype, "lstat").mockImplementation(async function(file) {
    const attrs = await original.call(this, file);
    if (attrs || !collision || !file.includes("/.openrig-probe-")) return attrs;
    const index = names.indexOf(path.posix.basename(file));
    return index < 0 ? undefined : original.call(this, path.posix.join(path.posix.dirname(file), names[1 - index]!));
  });
  try {
    await mkdir(source);
    await mkdir(destination);
    for (const [index, name] of names.entries()) await writeFile(path.join(source, name), String(index));
    await utimes(source, 1400000000, 1400000000);
    expect(await readdir(source)).toHaveLength(2);
    if (process.platform !== "win32") {
      await chmod(source, 0o500);
      await chmod(destination, 0o500);
    }
    const plan = {
      src: { kind: "local" as const, path: source + path.sep },
      dst: { kind: "remote" as const, path: remote(destination), host: { id: "owned", target: "owned", transport: "ssh" as const } },
      dryRun: false,
    };
    const run = () => runNativeSftpCopy(plan, () => spawn(server, [], { stdio: "pipe", windowsHide: true }));
    const first = await run();
    if (process.platform !== "win32") expect((await lstat(destination)).mode & 0o7777).toBe(0o500);
    if (collision) {
      expect(first.ok).toBe(false);
      expect(first.stderr).toContain("Source names collide on the SFTP destination");
      expect(await readdir(destination)).toEqual([]);
    } else {
      expect(first.ok, first.stderr).toBe(true);
      for (const [index, name] of names.entries()) expect(await readFile(path.join(destination, name), "utf8")).toBe(String(index));
      const repeat = await run();
      expect(repeat.ok, repeat.stderr).toBe(true);
      expect(repeat.stdout).not.toMatch(/^\.d\.\.t/m);
      expect(repeat.filesTransferred).toBe(0);
    }
  } finally {
    lookup.mockRestore();
    if (process.platform !== "win32") {
      await chmod(source, 0o700);
      await chmod(destination, 0o700);
    }
    await cleanup(root);
  }
});

it.skipIf(!existsSync(server)).each(["outer", "inner"])("reports an unavailable %s name probe and continues the requested copy", async scope => {
  const root = await mkdtemp(path.join(sftpTempRoot, "openrig-dir-probe-"));
  const source = path.join(root, "source"), destination = path.join(root, "destination");
  const original = SftpClient.prototype.mkdir;
  const refuse = vi.spyOn(SftpClient.prototype, "mkdir").mockImplementation(async function(file) {
    if (file.includes("/.openrig-probe-") && (scope === "outer" || file.endsWith(".txt"))) throw new SftpStatusError(3, "Injected probe refusal");
    return original.call(this, file);
  });
  try {
    await mkdir(source);
    await mkdir(destination);
    for (const name of ["first.txt", "second.txt"]) await writeFile(path.join(source, name), name);
    const result = await runNativeSftpCopy({
      src: { kind: "local", path: source + path.sep },
      dst: { kind: "remote", path: remote(destination), host: { id: "owned", target: "owned", transport: "ssh" } },
      dryRun: false,
    }, () => spawn(server, [], { stdio: "pipe", windowsHide: true }));
    expect(result.ok, result.stderr).toBe(true);
    expect(result.warnings).toContain(`SFTP could not check whether all source names are distinct in ${remote(destination)}.`);
    for (const name of ["first.txt", "second.txt"]) expect(await readFile(path.join(destination, name), "utf8")).toBe(name);
  } finally {
    refuse.mockRestore();
    await cleanup(root);
  }
});

it.skipIf(!existsSync(server)).each(["time-noop","type-change"])("refuses unqualified directory finalization before replacing the original file (%s)",async mode=>{
  const root=await mkdtemp(path.join(sftpTempRoot,"openrig-dir-metadata-")),source=path.join(root,"source"),destination=path.join(root,"destination");
  const original=SftpClient.prototype.setTimes;
  const spy=vi.spyOn(SftpClient.prototype,"setTimes").mockImplementation(async function(file,attrs){
    if(mode==="time-noop")return;
    await original.call(this,file,attrs);
    const native=process.platform==="win32"?file.replace(/^\/(?=[A-Za-z]:)/,""):file;
    await rmdir(native);await writeFile(native,"foreign staged entry");
  });
  try{
    await mkdir(source);await utimes(source,1400000000,1400000000);await writeFile(destination,"retain original target");
    const result=await runNativeSftpCopy({src:{kind:"local",path:source},dst:{kind:"remote",path:remote(destination),host:{id:"owned",target:"owned",transport:"ssh"}},dryRun:false},()=>spawn(server,[],{stdio:"pipe",windowsHide:true}));
    expect(result.ok).toBe(false);expect(result.stderr).toContain("SFTP directory metadata was not preserved");
    expect(await readFile(destination,"utf8")).toBe("retain original target");expect(result.hint).toContain("Staging path");
    expect((await readdir(root)).filter(name=>name.startsWith(".openrig-copy-"))).toHaveLength(1);
  }finally{spy.mockRestore();await cleanup(root);}
});

it.skipIf(process.platform==="win32"||!existsSync(server))("rejects a POSIX directory mode setter that only installs timestamps",async()=>{
  const root=await mkdtemp(path.join(sftpTempRoot,"openrig-dir-mode-")),source=path.join(root,"source"),destination=path.join(root,"destination");
  const original=SftpClient.prototype.setTimes;
  const spy=vi.spyOn(SftpClient.prototype,"setTimes").mockImplementation(async function(file,attrs){await original.call(this,file,{atime:attrs.atime,mtime:attrs.mtime});});
  try{
    await mkdir(source);await chmod(source,0o500);await writeFile(destination,"retain original target");
    const result=await runNativeSftpCopy({src:{kind:"local",path:source},dst:{kind:"remote",path:destination,host:{id:"owned",target:"owned",transport:"ssh"}},dryRun:false},()=>spawn(server,[],{stdio:"pipe"}));
    expect(result.ok).toBe(false);expect(result.stderr).toContain("SFTP directory metadata was not preserved");expect(await readFile(destination,"utf8")).toBe("retain original target");
  }finally{spy.mockRestore();await chmod(source,0o700);await cleanup(root);}
});

it.skipIf(process.platform==="win32"||!existsSync(server)).each([false,true])("restores or reports unconfirmed permissions after a failed initial access change (restore ignored=%s)",async ignored=>{
  const root=await mkdtemp(path.join(sftpTempRoot,"openrig-dir-borrow-")),source=path.join(root,"source"),destination=path.join(root,"destination");
  const original=SftpClient.prototype.setTimes;
  const spy=vi.spyOn(SftpClient.prototype,"setTimes").mockImplementation(async function(file,attrs){
    const mode=(attrs.mode??0)&0o7777;
    await original.call(this,file,{...attrs,mode:mode===0o700||ignored?0o040711:attrs.mode});
  });
  try{
    await mkdir(source);await writeFile(path.join(source,"child"),"not published");await mkdir(destination);await chmod(destination,0o500);
    const result=await runNativeSftpCopy({src:{kind:"local",path:source+path.sep},dst:{kind:"remote",path:destination,host:{id:"owned",target:"owned",transport:"ssh"}},dryRun:false},()=>spawn(server,[],{stdio:"pipe"}));
    expect(result.ok).toBe(false);expect(await readdir(destination)).toEqual([]);
    expect((await lstat(destination)).mode&0o7777).toBe(ignored?0o711:0o500);
    expect(result.stderr).toContain(ignored?"original permissions could not be restored":"SFTP directory metadata was not preserved");
  }finally{spy.mockRestore();await chmod(destination,0o700);await cleanup(root);}
});

it.skipIf(!existsSync(server))("reports the installed file when empty backup cleanup fails", async () => {
  const root = await mkdtemp(path.join(sftpTempRoot, "openrig-dir-cleanup-"));
  const source = path.join(root, "source"), destination = path.join(root, "destination");
  const entry = path.join(destination, "file");
  const original = SftpClient.prototype.rmdir;
  const refuse = vi.spyOn(SftpClient.prototype, "rmdir").mockImplementation(async function(file) {
    if (file.includes("/.openrig-replaced-")) throw new SftpStatusError(3, "Injected cleanup refusal");
    return original.call(this, file);
  });
  try {
    await mkdir(source);
    await mkdir(entry, { recursive: true });
    await writeFile(path.join(source, "file"), "new bytes");
    const result = await runNativeSftpCopy({
      src: { kind: "local", path: source + path.sep },
      dst: { kind: "remote", path: remote(destination), host: { id: "owned", target: "owned", transport: "ssh" } },
      dryRun: false,
    }, () => spawn(server, [], { stdio: "pipe", windowsHide: true }));
    expect(result.ok).toBe(false);
    expect(await readFile(entry, "utf8")).toBe("new bytes");
    const backup = (await readdir(destination)).find(name => name.startsWith(".openrig-replaced-"));
    expect(backup).toBeDefined();
    expect(result.hint).toContain("Replacement succeeded at " + remote(entry));
    expect(result.hint).toContain(backup);
  } finally {
    refuse.mockRestore();
    await cleanup(root);
  }
});
