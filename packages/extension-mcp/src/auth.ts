// The Host key and the mutual proof both Host ports require (docs/design.md 4.1). The Bridge does the same in WebCrypto.
import { execFileSync } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { system32 } from "../scripts/lib/windows-programs.mjs";

export const PROTOCOL = 2;
export type Role = "chrome-extension" | "mcp-client";
export type Side = "host" | "peer";
// Inside the extension directory, so that only the loaded Bridge can read it through runtime.getURL.
export const keyPath = fileURLToPath(new URL("../extension/private/host-key.json", import.meta.url));

export const newNonce = () => randomBytes(16).toString("hex");
export const isNonce = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
export const proof = (key: string, side: Side, role: Role, peerNonce: string, hostNonce: string) =>
  createHmac("sha256", Buffer.from(key, "hex")).update([side, role, peerNonce, hostNonce].join("\n")).digest("hex");
export function sameProof(given: unknown, expected: string) {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given), b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
// Peers send anything: only a JSON object is a message.
export function parseMessage(raw: string): Record<string, any> | null {
  try {
    const value = JSON.parse(raw);
    return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch { return null; }
}

export function readKey(path = keyPath): string {
  try {
    const { key } = JSON.parse(readFileSync(path, "utf8"));
    if (typeof key === "string" && /^[0-9a-f]{64}$/.test(key)) return key;
  } catch { /* reported below */ }
  throw new Error("KiteTab MCP Host key is missing or broken: run setup (the Host creates it)");
}

// Host only. The directory is closed to other accounts before the key is written into it.
export function ensureKey(path = keyPath): string {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    const sid = execFileSync(system32("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8" }).match(/S-1-[\d-]+/)![0];
    execFileSync(system32("icacls.exe"), [dir, "/inheritance:r", "/grant:r", `*${sid}:(OI)(CI)F`], { stdio: "ignore" });
  } else chmodSync(dir, 0o700);
  const existing = () => {
    const key = readKey(path);
    if (process.platform !== "win32" && (statSync(path).mode & 0o777) !== 0o600) chmodSync(path, 0o600);
    return key;
  };
  try { return existing(); } catch { /* absent or broken: make one */ }
  const key = randomBytes(32).toString("hex");
  const temporary = `${path}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  writeFileSync(temporary, JSON.stringify({ key }) + "\n", { mode: 0o600, flag: "wx" });
  try {
    // A link never replaces an existing name, so a key another caller published stays.
    try { linkSync(temporary, path); return key; } catch { /* taken, or no hard links */ }
    try { return existing(); } catch { /* damaged, or still absent */ }
    // shortcut: concurrent repairs of a damaged file may each rename; every handshake reads from disk, upgrade only if a caller pins the key in memory
    try { renameSync(temporary, path); return key; } catch (error) {
      try { return existing(); } catch { throw error; }
    }
  } finally {
    try { unlinkSync(temporary); } catch { /* renamed away */ }
  }
}
