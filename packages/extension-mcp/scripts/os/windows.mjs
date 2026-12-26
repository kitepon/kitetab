// Windows: the Host runs as a logon Scheduled Task and the PowerShell 7 helper drives chrome://extensions.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { root, waitFor } from "../lib/host-client.mjs";
import { check, spawn } from "../lib/process.mjs";
import { findOnPath, pwshProgram } from "../lib/windows-programs.mjs";

const taskName = "KiteTab MCP Host";
const taskDescription = "Persistent local host for KiteTab MCP";
const host = resolve(root, "dist/host.js");
const launcher = resolve(root, "scripts/os/windows-host-launcher.cs");
const helper = resolve(root, "helper/windows/kitetab-mcp-helper.ps1");

// Values travel as environment variables so PowerShell never has to parse them as code.
function powershell(script, env = {}) {
  const prologue = "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false);";
  const output = check(spawn(pwshProgram(), ["-NoProfile", "-NonInteractive", "-Command", prologue + script],
    { env: { ...process.env, ...env } }), "pwsh");
  return output.trim() ? JSON.parse(output) : null;
}

function listeningPids(port) {
  const rows = powershell("@(Get-NetTCPConnection -State Listen -LocalPort $env:KT_PORT -ErrorAction SilentlyContinue|ForEach-Object{$_.OwningProcess})|ConvertTo-Json -Compress -AsArray",
    { KT_PORT: String(port) });
  return [...new Set(rows ?? [])];
}

function readTask() {
  return powershell("$t=Get-ScheduledTask -TaskName $env:KT_TASK -ErrorAction SilentlyContinue;if(-not $t){'null'}else{$i=Get-ScheduledTaskInfo -TaskName $env:KT_TASK;[pscustomobject]@{state=[string]$t.State;lastTaskResult=$i.LastTaskResult;description=$t.Description;execute=$t.Actions[0].Execute;arguments=$t.Actions[0].Arguments;workingDirectory=$t.Actions[0].WorkingDirectory}|ConvertTo-Json -Compress}",
    { KT_TASK: taskName });
}

// Compile a GUI-subsystem supervisor with the Windows .NET Framework compiler.
// Each source version has its own path so a running executable is never overwritten.
function backgroundLauncher() {
  const sourceHash = createHash("sha256").update(readFileSync(launcher)).digest("hex");
  const directory = resolve(windows.stateDir, "bin");
  const execute = resolve(directory, `host-launcher-${sourceHash}.exe`);
  if (existsSync(execute)) return execute;
  const compiler = resolve(process.env.SystemRoot ?? "C:\\Windows", "Microsoft.NET/Framework64/v4.0.30319/csc.exe");
  if (!existsSync(compiler)) throw new Error("The Windows .NET Framework C# compiler is required for the background Host launcher");
  mkdirSync(directory, { recursive: true });
  const temporary = mkdtempSync(resolve(directory, "build-"));
  try {
    const output = resolve(temporary, "host-launcher.exe");
    check(spawn(compiler, ["/nologo", "/target:winexe", `/out:${output}`, launcher]), "Host launcher compilation");
    // A concurrent setup may have compiled the identical source first.
    if (!existsSync(execute)) {
      try { renameSync(output, execute); }
      catch (error) {
        // Windows cannot replace an executable that the other setup already started.
        if (!["EEXIST", "EPERM"].includes(error.code) || !existsSync(execute)) throw error;
      }
    }
    return execute;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

// Remove launchers of other source versions. recursive makes rmSync retry while a stopping process holds the file;
// one still locked after that is left for the next run.
function pruneLaunchers(keep) {
  const directory = resolve(windows.stateDir, "bin");
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    if (!entry.isFile() || !/^host-launcher-[0-9a-f]{64}\.exe$/.test(entry.name) || path === keep) continue;
    try { rmSync(path, { recursive: true, maxRetries: 10, retryDelay: 100 }); }
    catch (error) { if (!["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error; }
  }
}

// Either a Host or launcher update must replace the task and restart its process tree.
function desiredTask() {
  const hostBuild = createHash("sha256").update(readFileSync(host)).digest("hex");
  return { execute: backgroundLauncher(), arguments: `"${process.execPath}" "${host}" --build=${hostBuild}`, workingDirectory: root };
}

function registerTask(task) {
  powershell(`$a=New-ScheduledTaskAction -Execute $env:KT_EXE -Argument $env:KT_ARGS -WorkingDirectory $env:KT_DIR
$tr=New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$s=New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $env:KT_TASK -Action $a -Trigger $tr -Settings $s -Description $env:KT_DESC -Force|Out-Null`,
  { KT_EXE: task.execute, KT_ARGS: task.arguments, KT_DIR: task.workingDirectory, KT_TASK: taskName, KT_DESC: taskDescription });
}

const taskCommand = verb => powershell(`${verb}-ScheduledTask -TaskName $env:KT_TASK -ErrorAction SilentlyContinue`, { KT_TASK: taskName });
const portsFree = () => listeningPids(32245).length === 0 && listeningPids(32246).length === 0;
const portsServed = () => listeningPids(32245).length === 1 && listeningPids(32246).length === 1;

// Harness CLIs are often npm shims (.cmd/.ps1). Run what the shim runs so no shell re-parses the arguments.
function resolveCommand(name) {
  const paths = findOnPath([`${name}.exe`, `${name}.cmd`, `${name}.ps1`], { excluded: [process.cwd(), root] });
  const exe = paths.find(path => /\.exe$/i.test(path));
  if (exe) return { command: exe, prefix: [] };
  const cmd = paths.find(path => /\.cmd$/i.test(path));
  // npm shims name the real program relative to themselves, after an optional bundled node.exe.
  const targets = cmd ? [...readFileSync(cmd, "utf8").matchAll(/"%dp0%\\([^"%]+)"/g)].map(match => resolve(dirname(cmd), match[1])) : [];
  const script = targets.find(path => /\.[cm]?js$/i.test(path) && existsSync(path));
  if (script) return { command: process.execPath, prefix: [script] };
  const program = targets.find(path => /\.exe$/i.test(path) && existsSync(path));
  if (program) return { command: program, prefix: [] };
  const ps1 = paths.find(path => /\.ps1$/i.test(path)) ?? (cmd && existsSync(cmd.replace(/\.cmd$/i, ".ps1")) ? cmd.replace(/\.cmd$/i, ".ps1") : null);
  if (ps1) return { command: pwshProgram(), prefix: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1] };
  return null;
}

export const windows = {
  name: "windows",
  stateDir: resolve(process.env.LOCALAPPDATA ?? resolve(process.env.USERPROFILE ?? ".", "AppData/Local"), "KiteTabMCP"),

  exec(program, args) {
    const resolved = resolveCommand(program);
    if (!resolved) return { error: Object.assign(new Error(`${program} is not on PATH`), { code: "ENOENT" }), status: null, stdout: "", stderr: "" };
    return spawn(resolved.command, [...resolved.prefix, ...args]);
  },

  prepare() {
    const version = spawn(pwshProgram(), ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"]);
    if (version.error || Number(version.stdout.trim()) < 7) throw new Error("PowerShell 7+ (pwsh) is required");
  },

  async installService() {
    const desired = desiredTask();
    const previous = readTask();
    if (previous && previous.description !== taskDescription) throw new Error(`Scheduled task ${taskName} is not a KiteTab MCP task; no changes were made`);
    const same = previous && previous.execute === desired.execute && previous.arguments === desired.arguments &&
      previous.workingDirectory === desired.workingDirectory;
    if (same && previous.state === "Running" && portsServed()) {
      pruneLaunchers(desired.execute);
      return { changed: false, service: taskName };
    }
    registerTask(desired);
    try {
      taskCommand("Stop");
      await waitFor(portsFree, "KiteTab MCP ports 32245/32246 to be released after stopping the Host task", 15000);
      taskCommand("Start");
      await waitFor(portsServed, "Scheduled Task Host to listen on localhost", 15000);
    } catch (error) {
      if (previous) { registerTask(previous); taskCommand("Start"); }
      else powershell("Unregister-ScheduledTask -TaskName $env:KT_TASK -Confirm:$false -ErrorAction SilentlyContinue", { KT_TASK: taskName });
      throw error;
    }
    pruneLaunchers(desired.execute);
    return { changed: true, service: taskName };
  },

  uninstallService() {
    const previous = readTask();
    if (previous && previous.description !== taskDescription) throw new Error(`Scheduled task ${taskName} is not a KiteTab MCP task; no changes were made`);
    if (previous) {
      taskCommand("Stop");
      powershell("Unregister-ScheduledTask -TaskName $env:KT_TASK -Confirm:$false", { KT_TASK: taskName });
    }
    pruneLaunchers();
    return { removed: previous !== null, service: taskName };
  },

  serviceStatus() {
    const task = readTask();
    const ports = { chrome: listeningPids(32245), clients: listeningPids(32246) };
    return { ok: task?.state === "Running" && ports.chrome.length === 1 && ports.clients.length === 1,
      kind: "scheduled-task", name: taskName, exists: task !== null, state: task?.state ?? null,
      lastTaskResult: task?.lastTaskResult ?? null, ports };
  },

  developerOperations() {
    let version;
    try { version = spawn(pwshProgram(), ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.ToString()"]); }
    catch (error) { version = { error }; }
    const ok = !version.error && Number(version.stdout.trim().split(".")[0]) >= 7;
    return { supported: true, ok, powershell: ok ? version.stdout.trim() : null, helper };
  },
};
