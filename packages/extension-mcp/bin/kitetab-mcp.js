#!/usr/bin/env node
// The stdio MCP server. Run by hand it explains itself instead of waiting silently on stdin.
import { createRequire } from "node:module";

const usage = `kitetab-mcp is a stdio MCP server: an AI harness starts it, you do not run it by hand.
Set up the Host and register your harness from a clone:
  git clone https://github.com/kitepon/kitetab.git
  cd kitetab/packages/extension-mcp
  npm run setup && npm run register
Remove the harness entry again with: npm run unregister
Options: --help, --version`;
const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  console.log(createRequire(import.meta.url)("../package.json").version);
} else if (args.includes("--help") || args.includes("-h")) {
  console.log(usage);
} else if (args.length || process.stdin.isTTY) {
  console.error(usage);
  process.exitCode = 64;
} else {
  await import("../dist/index.js");
}
