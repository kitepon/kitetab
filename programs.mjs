// Full paths for Windows programs: a bare name is looked up in the current directory first.
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

const rooted = (path) => /^([A-Za-z]:[\\/]|\\\\)/.test(path ?? '');
export const system32 = (name, env = process.env) => win32.join(rooted(env.SystemRoot) ? env.SystemRoot : 'C:\\Windows', 'System32', name);

// The first absolute PATH directory, other than the current one, that holds the file.
export function findOnPath(name, { env = process.env, cwd = process.cwd(), exists = existsSync } = {}) {
  const here = win32.resolve(cwd).toLowerCase();
  for (const raw of (env.Path ?? env.PATH ?? '').split(';')) {
    const dir = raw.replace(/^"(.*)"$/, '$1');
    if (!rooted(dir) || win32.resolve(dir).toLowerCase() === here) continue;
    const file = win32.join(dir, name);
    if (exists(file)) return file;
  }
  return null;
}

export function sshProgram(options = {}) {
  const exists = options.exists ?? existsSync;
  const usual = system32('OpenSSH\\ssh.exe', options.env);
  return exists(usual) ? usual : findOnPath('ssh.exe', options);
}
