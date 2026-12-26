# KiteTab MCP

An optional add-on for [KiteTab](../../README.md): an MCP server, a small local Host and a Chrome extension (the Bridge) for the developer side of Chrome that ordinary browser automation does not reach.

With it an AI coding agent can load, reload and remove unpacked extensions, read extension errors, list and enable/disable installed extensions, change per-site content settings, and read the Console and Network of a tab. It suits an edit, reload, inspect, fix loop, including Chrome extension development.

KiteTab and KiteTab MCP are independent: neither needs or installs the other. To let an agent browse in background tabs of your logged-in Chrome without taking focus, use KiteTab.

**This is powerful developer tooling.** The Bridge can attach the DevTools Protocol to your tabs and evaluate JavaScript with your logins. Read [SECURITY.md](SECURITY.md) first.

## Support

| | Host service | Unpacked-extension operations |
| --- | --- | --- |
| macOS | LaunchAgent | Swift helper (Accessibility) |
| Windows 11 | logon Scheduled Task, no console window | PowerShell 7 helper (UI Automation) |
| Linux (systemd) | systemd user service | its own development Chrome (DevTools pipe) |

On Linux, KiteTab MCP runs a separate **development Chrome** with its own profile instead of driving your everyday Chrome, because Wayland does not let other programs press Chrome's buttons. The Bridge lives in that Chrome, so every tool works on its tabs, not on your everyday ones.

## Quick start

Requirements: Google Chrome, Node.js 22+ and Git. macOS also needs the Swift toolchain (`swift`) and Accessibility permission for the app that runs KiteTab MCP. Windows needs PowerShell 7+ (`pwsh`). Linux needs a graphical systemd user session and Google Chrome or Chromium.

```sh
git clone https://github.com/kitepon/kitetab.git
cd kitetab/packages/extension-mcp
npm run setup
```

`npm run setup` installs dependencies, builds and starts the Host as a per-user service. It is safe to repeat, and it also updates an already connected Bridge from this checkout.

- **macOS and Windows:** open `chrome://extensions`, enable Developer mode, choose **Load unpacked** and select the `extension/` directory of this package. Load it in one Chrome profile only; with several connected, KiteTab MCP reports the ambiguity instead of guessing.
- **Linux:** setup starts the development Chrome and loads the Bridge into it. Do not load the Bridge into another Chrome. Close that Chrome whenever you like and reopen it from **KiteTab MCP Chrome** in the application menu, or let a developer operation start it. Its profile is `${XDG_DATA_HOME:-~/.local/share}/kitetab-mcp/chrome-profile`.

Then register the harnesses you use (Claude Code, Codex, Cursor, Grok Build; see [docs/CLIENTS.md](docs/CLIENTS.md)):

```sh
npm run register          # every installed harness
npm run register:claude   # or one of: claude, codex, cursor, grok
npm run doctor
```

Registration backs up the harness configuration and refuses to replace a different `kitetab-mcp` entry. It records the absolute paths of Node and of `dist/index.js`, so register again after moving the checkout or changing Node.

`npm run uninstall` removes the Host service (on Linux also the development Chrome service and launcher). It leaves the Bridge extension, the Linux development profile and harness registrations in place. `npm run unregister` (or `unregister:claude`, `:codex`, `:cursor`, `:grok`) removes the `kitetab-mcp` entry that points at this checkout, after backing up the configuration; a different `kitetab-mcp` entry is left alone.

## Tools

- Tabs: `tabs_list`, `tab_activate`, `tab_open`, `tab_close`
- Pages (`http:` / `https:`): `page_navigate`, `page_snapshot`, `page_interact`, `page_screenshot`, `page_reload`
- DevTools: `devtools_attach`, `devtools_detach`, `console_read`, `runtime_evaluate`
- Network: `network_read`, `network_requests`, `network_failures`, `network_response_body`, `websocket_messages`, `eventsource_messages`
- Extensions: `extensions_list`, `extension_get`, `extension_set_enabled`, `extension_uninstall`
- Unpacked extension development: `extension_dev_load`, `extension_dev_reload`, `extension_dev_errors`, `extension_dev_remove`
- Content settings: `content_setting_get`, `content_setting_set`
- Status: `chrome_status`

## Ports and logs

The Host listens on 127.0.0.1 only: port 32245 for the Bridge and 32246 for MCP clients.

| | Host log | Harness configuration backups |
| --- | --- | --- |
| macOS | `~/Library/Logs/KiteTabMCP/` | `~/Library/Application Support/KiteTabMCP/backups` |
| Windows | `%LOCALAPPDATA%\KiteTabMCP\host-launcher.log` (launch failures) | `%LOCALAPPDATA%\KiteTabMCP\backups` |
| Linux | `journalctl --user -u kitetab-mcp-host` (development Chrome: `-u kitetab-mcp-chrome`) | `${XDG_STATE_HOME:-~/.local/state}/kitetab-mcp/backups` |

## Limitations

- On macOS and Windows, load the Bridge by hand once, and Developer mode must be on for unpacked-extension operations.
- The macOS and Windows UI automation is checked against Japanese and English Chrome only.
- On Windows, developer operations need the MCP server to run in your desktop session (a harness started over SSH cannot see Chrome's windows).
- On macOS and Windows each developer operation opens its own `chrome://extensions` tab and leaves it open. Reload reports that the button was pressed; check a version or behaviour change.
- A click that opens a JavaScript dialog times out; close that tab with `tab_close`. No tool answers dialogs.
- `network_response_body`, `console_read` and `runtime_evaluate` output is not redacted.

## Development

```sh
npm ci
npm test            # build
npm run test:unit
```

The design is in [docs/design.md](docs/design.md). The one live check is `test/shared-e2e.mjs`: run `node test/e2e-server.mjs`, open the printed URL in the Chrome that has the Bridge, then run `node test/shared-e2e.mjs` with the Host running.

## License

[MIT](LICENSE). Made by [kitepon.dev](https://kitepon.dev/).
