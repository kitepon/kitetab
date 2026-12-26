#!/usr/bin/env node
// chrome-devtools-mcp through the relay. The token is added inside this process, so ps never shows it.
import { randomBytes } from 'node:crypto';
import { readState } from '../state.mjs';
import { binUrl } from './dependency.mjs';

const state = readState();
if (!state) throw new Error('no endpoint file: is the relay running on this host?');
process.env.CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS = '1';
// A user config with idleTimeout would disconnect mid-session, and the relay closes a disconnected mcp scope's tabs.
process.env.CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY = '1';
process.argv.push(
  '--wsEndpoint', `${state.url}/mcp-${randomBytes(8).toString('hex')}`,
  '--wsHeaders', JSON.stringify({ Authorization: `Bearer ${state.token}` }),
  '--no-usage-statistics', '--no-performance-crux',
);
await import(binUrl('chrome-devtools-mcp').href);
