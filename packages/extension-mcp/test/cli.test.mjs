import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";

const { version } = createRequire(import.meta.url)("../package.json");
const run = (file, ...args) => spawnSync(process.execPath, [fileURLToPath(new URL(file, import.meta.url)), ...args], { encoding: "utf8", input: "", timeout: 10000 });

for (const file of ["../bin/kitetab-mcp.js", "../scripts/kitetab-mcp.mjs"]) {
  test(`${file} answers --help and --version and refuses unknown words without a stack trace`, () => {
    assert.equal(run(file, "--help").status, 0);
    assert.equal(run(file, "--version").stdout.trim(), version);
    const bad = run(file, "nope");
    assert.equal(bad.status, 64);
    assert.doesNotMatch(bad.stderr, /\n\s+at /);
  });
}
