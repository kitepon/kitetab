# KiteTab

Let an AI agent drive **its own tabs** in your logged-in Chrome without taking focus, your mouse or your current tab.

A Chrome extension and a small local host speak the Chrome DevTools Protocol to `agent-browser` and `chrome-devtools-mcp`. Tabs they create open in the background with your logins; your own tabs stay invisible to them unless you share one.

```mermaid
graph LR
  AB[agent-browser] -->|"CDP + token"| R
  MCP[chrome-devtools-mcp] -->|"CDP + token"| R
  R["local host on 127.0.0.1"] <-->|Native Messaging| C["KiteTab extension in your Chrome"]
```

## Quick start

Requires Node.js 22+ and Google Chrome 125+.

1. Register the KiteTab host once, as your desktop user: `npx kitetab@latest setup`
2. Add the [KiteTab extension](https://chromewebstore.google.com/detail/kitetab/ondgfinoneeljdegepkelifjkkhloleg) to Chrome (from a clone: load `extension/` unpacked and run `node bin/kitetab.mjs setup --extension-id <the ID chrome://extensions shows>`). Open its popup and agree to what it hands to your AI tool; then it connects, with no remote debugging switch and no "Allow" prompt. You can withdraw in the same popup.
3. Use it:

```sh
npx kitetab ab --scope demo open https://example.com
npx kitetab ab --scope demo snapshot
npx kitetab ab --scope demo close     # removes the tabs of scope "demo"
```

For `chrome-devtools-mcp`, register this command as the MCP server:

```json
{ "command": "npx", "args": ["-y", "kitetab", "mcp"] }
```

Upgrading from 0.2: `setup` removes the relay service you had installed. If you installed 0.2 globally, also run `npm install -g kitetab@latest`, because a command without a version runs the copy already on the machine. Run `npx kitetab@latest setup` again after changing how Node is installed, or when the extension asks. `npx kitetab uninstall` removes the registration.

## The extension

- AI tabs sit in a blue **KiteTab** tab group. **Share** one of your own tabs from the toolbar button or the right-click menu, or by dragging it into the group KiteTab made (a group you name "KiteTab" yourself is not it, and is ungrouped); drag it out to take it back. KiteTab never closes a tab you shared.
- After an extension update or reload, or a Chrome restart, KiteTab no longer knows whose tabs were in its group: it ungroups them and leaves them open as yours, where no agent can see them. Share again what you had shared.
- Tabs being driven show a thin blue frame and a "KiteTab" label; the AI's screenshots do not include them.
- Chrome shows a "started debugging this browser" bar while an agent is connected. **Cancel** there stops everything. To hide the bar, start Chrome with `--silent-debugger-extension-api`.
- With several Chrome profiles, one is active at a time; the others offer **Use this profile**.
- An agent reaches cookies and site data only of the sites in tabs it may use; open or share a tab on a site to give it that site.
- To let agents upload local files, turn on "Allow access to file URLs" for KiteTab in `chrome://extensions`.
- In tabs the AI opened, other extensions' files are not loaded into the page, so 1Password's in-page suggestions are missing there (its frame would disconnect KiteTab). To sign in, use a tab of your own and share it, or drag the AI tab out of the group and reload.
- Not available through the extension: heap snapshots and profilers, and the page URL in performance trace summaries.

## Legacy relay and remote endpoints

The relay needs no extension. Use it for a remote CDP endpoint (`KITETAB_UPSTREAM_URL`), or as before on Chrome's remote debugging port: turn it on at `chrome://inspect/#remote-debugging`, run `npx kitetab relay --legacy-cdp`, and click **Allow** when Chrome asks. To keep it running as a service, clone the repository:

```sh
git clone https://github.com/kitepon/kitetab.git
cd kitetab
npm ci
npm test            # fake Chrome, prints ALL PASS
```

pnpm may report the `agent-browser` install script as blocked; KiteTab does not need it.

## Run the relay

Try it in a terminal first (use your platform's Chrome user data directory):

```sh
node relay.mjs --user-data-dir "$HOME/.config/google-chrome"                      # Linux
node relay.mjs --user-data-dir "$HOME/Library/Application Support/Google/Chrome"  # macOS
node relay.mjs --user-data-dir "$env:LOCALAPPDATA\Google\Chrome\User Data"          # Windows PowerShell
```

To keep it running:

- **Linux** (systemd user service): `sh deploy/linux/install.sh`
- **Windows** (logon scheduled task, no console window): `powershell -ExecutionPolicy Bypass -File deploy\windows\register-task.ps1`
- Another Chrome directory: set `KITETAB_CHROME_DIR` (Windows also accepts `-UserDataDir`).
- Another port: set `KITETAB_PORT` (default 9223; `0` picks a free one at each start) before `kitetab relay` or the installer (Windows also accepts `-Port`).
- A remote CDP endpoint instead of local Chrome: set `KITETAB_UPSTREAM_URL` (`ws:` / `wss:`), and if it needs them `KITETAB_UPSTREAM_HEADERS` (a JSON object). `KITETAB_IDLE_EXIT_MS` makes the relay exit after that long with no client. All three are read by the relay process only; see [SECURITY.md](SECURITY.md) before using a URL.
- **Uninstall**: `sh deploy/linux/uninstall.sh` / `powershell -ExecutionPolicy Bypass -File deploy\windows\unregister-task.ps1`
- **macOS**: `sh deploy/macos/install.sh` (read the next section first); `sh deploy/macos/uninstall.sh` removes it.

### macOS

A normal LaunchAgent is refused access to Chrome's data (`EPERM reading DevToolsActivePort`). The installer works around this by having the LaunchAgent start the relay through SSH to `127.0.0.1`. Before installing, in System Settings > General > Sharing:

1. Turn **Remote Login** on.
2. In its details, turn on **Allow full disk access for remote users**.

**Understand what step 2 does:** every SSH session into this Mac can then read protected data, not only this relay. Do it only if you accept that.

The installer creates a key used for this purpose only (`~/.ssh/kitetab-loopback`, no passphrase) and adds one line to `~/.ssh/authorized_keys` that lets it do nothing but start the relay, from this machine. It needs `node` on your PATH; run it again after moving the repository or changing how Node is installed. Log: `~/Library/Logs/kitetab.log`.

## Use it from another machine

`kitetab-ssh <ssh-host> mcp` or `kitetab-ssh <ssh-host> ab open https://example.com` (from a clone: `node bin/kitetab-ssh.mjs`) runs the launcher on `<ssh-host>` over SSH; the token stays there. Files such as screenshots are written on that host.

- `KITETAB_REMOTE_NODE` (default `node`): set it if non-interactive SSH sessions there cannot find Node (for example `/opt/homebrew/bin/node`).
- `KITETAB_REMOTE_DIR` (default `kitetab`): the repository, relative to the remote home.
- `KITETAB_SCOPE` (default: current folder name).
- The two `REMOTE` values are read by the remote login shell, so quote values that contain spaces, such as `'"C:\Program Files\nodejs\node.exe"'`.
- `ab` mode needs `node` on the local machine too.

## Behaviour and limits

- Legacy relay only: one "Allow remote debugging?" click per relay start (and per Chrome restart). **That prompt brings Chrome to the front.** If you press Block, a retrying client raises it again.
- To let an MCP client and `ab` work on the same tabs, give both the same name: `kitetab mcp --scope demo` and `kitetab ab --scope demo ...`. `mcp` without a scope uses a throwaway one and closes its tabs when it ends.
- A client sees only the tabs its own scope created, and the tabs you shared. Logins are shared (same Chrome profile).
- `agent-browser close` (also quit/exit) removes all tabs of that scope; `tab close` closes one. An `ab` session stays on its own tab (or the one you picked with `tab tN`, the only way onto a tab you shared): once that tab is gone, including after `tab close`, `open` makes a new tab and other commands stop with `tab_gone` until `tab new` or `tab tN`. A session that shares a scope with an MCP client starts on its own blank tab. The first `open` after `close` can leave one extra blank tab, removed by the next `close`. An MCP client started with `--no-page-id-routing` or `--slim` has a default page again, which can be a tab you shared. When an MCP process without a scope ends, its tabs are removed, including a tab you were asked to use. After a relay restart old AI tabs stay open and belong to no client.
- Links and `window.open` that would open a new tab load in the same tab instead, so your tab is never switched. Popup sign-in that needs `window.opener` does not work in AI tabs.
- Not covered: your already open tabs, extension reload/errors and site settings (see the optional add-on in [packages/extension-mcp](packages/extension-mcp)).

## Optional add-on

[`packages/extension-mcp`](packages/extension-mcp) is a separate MCP server with a Chrome extension for developers: unpacked extension load/reload/errors, extension inventory, per-site content settings and a Linux development Chrome. It has its own `package.json`; the core does not install or need it.

## Security model

- The extension asks for no host permissions; it acts through `chrome.debugger` on AI tabs and tabs you shared.
- The host (or relay) listens on 127.0.0.1 only and requires a bearer token in a request header. Requests with an `Origin` header or a non-loopback `Host` are refused, and there is no HTTP API.
- URL and token are written to `~/.config/kitetab/endpoint` (owner only). The launchers in `bin/` read it; the token never appears on a command line. The relay makes a new token at every start; `kitetab mcp` and `kitetab ab` pick it up by themselves, and a CDP client of your own has to read the file again after a relay restart.
- **Any process running as your user can read that file**, and with it can create and drive AI tabs that carry your logins. Scopes separate cooperating agents; they are not a security boundary between them.
- Turning on Chrome remote debugging exposes your profile to whatever you allow in the prompt. Turn it off when you do not use the relay.
- The popup handling inside pages is a best-effort mitigation, not a security boundary.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Design and contributing

The design is in [docs/design.md](docs/design.md). See [CONTRIBUTING.md](CONTRIBUTING.md) before a pull request.

## Live check (optional, Linux)

`CHROME=/path/to/chrome-for-testing node test/verify-extension.mjs`, under a private display, compares the extension with the relay through both real clients.

`test/run-linux.sh` runs the full flow against a real Chrome on a private Xvfb display (needs Xvfb; set `WM=/path/to/openbox` for focus checks), with a throwaway profile.

## Store package

`node scripts/pack-extension.mjs` writes `dist/kitetab-<version>.zip` for the Chrome Web Store and prints its SHA-256.

## License

[MIT](LICENSE). Made by [kitepon.dev](https://kitepon.dev/).
