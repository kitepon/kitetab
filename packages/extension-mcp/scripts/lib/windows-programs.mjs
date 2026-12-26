// Full paths for Windows programs: a bare name is looked up in the current directory first.
import { existsSync } from "node:fs";
import { win32 } from "node:path";

const rooted = path => /^([A-Za-z]:[\\/]|\\\\)/.test(path ?? "");
export const system32 = (name, env = process.env) => win32.join(rooted(env.SystemRoot) ? env.SystemRoot : "C:\\Windows", "System32", name);

// Every match in absolute PATH directories, never in the excluded ones (the current directory by default).
export function findOnPath(names, { env = process.env, excluded = [process.cwd()], exists = existsSync } = {}) {
  const skip = new Set(excluded.map(path => win32.resolve(path).toLowerCase()));
  const found = [];
  for (const raw of (env.Path ?? env.PATH ?? "").split(";")) {
    const dir = raw.replace(/^"(.*)"$/, "$1");
    if (!rooted(dir) || skip.has(win32.resolve(dir).toLowerCase())) continue;
    for (const name of names) if (exists(win32.join(dir, name))) found.push(win32.join(dir, name));
  }
  return found;
}

export function pwshProgram(options = {}) {
  const { env = process.env, exists = existsSync } = options;
  const usual = rooted(env.ProgramFiles) ? win32.join(env.ProgramFiles, "PowerShell", "7", "pwsh.exe") : null;
  if (usual && exists(usual)) return usual;
  const found = findOnPath(["pwsh.exe"], options)[0];
  if (!found) throw new Error("PowerShell 7+ (pwsh.exe) was not found in Program Files or on PATH");
  return found;
}
