import { mkdirSync, existsSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// Use an actual npm entry on Windows and an executable Node script on POSIX.
export function fixtureCommand(file: string, body: string): string {
  const bin = dirname(file);
  mkdirSync(bin, { recursive: true });
  if (process.platform !== "win32") {
    writeFileSync(file, `#!${process.execPath}\n${body}`, { mode: 0o755 });
    return file;
  }
  const name = basename(file);
  const root = basename(bin) === ".bin" ? dirname(bin) : join(bin, "node_modules");
  const pkg = join(root, name);
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name, bin: { [name]: "entry.cjs" } }));
  writeFileSync(join(pkg, "entry.cjs"), body);
  if (!existsSync(join(bin, "node.exe"))) symlinkSync(process.execPath, join(bin, "node.exe"), "file");
  const fromBin = basename(bin) === ".bin" ? ".." : "node_modules";
  writeFileSync(file + ".CMD", `@"node" "%dp0%\\${fromBin}\\${name}\\entry.cjs" %*\r\n`);
  return file + ".CMD";
}
