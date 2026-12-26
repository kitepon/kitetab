// Harness configuration backups are capped at 5 per harness; other files in the folder are left alone.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { register, server } from "../scripts/lib/registration.mjs";

test("register keeps the newest 5 backups of its own harness", t => {
  const stateDir = mkdtempSync(join(tmpdir(), "kitetab-mcp-backups-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const configFile = join(stateDir, "config.json");
  writeFileSync(configFile, "{}");
  const backups = join(stateDir, "backups");
  mkdirSync(backups);
  const old = [1, 2, 3, 4, 5, 6].map(day => `cursor-2000-01-0${day}T00-00-00.000Z-1-config.json`);
  const others = ["claude-2000-01-01T00-00-00.000Z-1-config.json", "cursor-notes.txt"];
  for (const name of [...old, ...others]) writeFileSync(join(backups, name), "");
  let entry;
  const harness = { name: "cursor", configFile, detect: () => true, read: () => entry, add: (os, added) => { entry = added; } };
  const { backup } = register({ stateDir }, harness);
  assert.deepEqual(entry, server());
  assert.deepEqual(readdirSync(backups).sort(), [...old.slice(2), ...others, basename(backup)].sort());
});
