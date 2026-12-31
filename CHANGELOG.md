# Changelog

## 1.0.2

- Fixed: `kitetab mcp` starts while Chrome is closed. Its tools work once Chrome is open with the extension; before, the MCP server exited at once.
- The popup, README and messages now say `npx kitetab@latest setup`. Without `@latest`, npx runs an older copy already on the machine, and 0.2 has no `setup`.

## 1.0.1

- Fixed: `kitetab ab` no longer drives a tab you shared unless the agent picks it with `tab tN`. It stays on its own tab; after that tab is closed, `open` makes a new one and other commands report `tab_gone` (after `tab close`, pick the next tab with `tab tN`).
- Fixed: after an extension reload or update, or a Chrome restart, tabs the AI had opened are yours again (not visible to any agent) until you share them.
- Fixed: one tab that KiteTab cannot drive (a page whose script never yields, or one Chrome refuses to attach to) no longer stops every command on that host. Such a tab is left out of the AI's tab list until it answers, and the popup says why. Opening a new tab on a `data:` URL now works; navigating to one is a documented limit.
- Fixed: 1Password (and other extensions that load a script into the page before adding a frame) no longer disconnects KiteTab from the AI's tabs. In those tabs other extensions' files are not loaded, so 1Password's in-page suggestions are missing there.

## 1.0.0

- New: the KiteTab Chrome extension and its Native Messaging host replace Chrome's remote debugging port on a desktop. No "Allow" prompt; agents work in a "KiteTab" tab group, and you can share your own tabs with them (never closed by KiteTab).
- The extension connects and shares only after you agree in its popup, and you can withdraw there.
- Through the extension, cookie and site-data commands reach only the sites of the tabs the agent may use.
- `kitetab setup` registers the host on Linux, macOS and Windows and removes a 0.2 relay service; `kitetab uninstall` undoes it.
- **Breaking:** `kitetab relay` without `KITETAB_UPSTREAM_URL` now needs `--legacy-cdp`.
- Known limits: no heap snapshots or profilers; performance trace summaries show no page URL; local file upload needs "Allow access to file URLs". Power users can hide Chrome's debugging bar with `--silent-debugger-extension-api`.

## 0.2.1

- `KITETAB_PORT` sets the port of `kitetab relay` and of the service installed on Linux, macOS and Windows (`register-task.ps1` also takes `-Port`). The installers reject a bad value before stopping a running relay.

## 0.2.0

- `KITETAB_UPSTREAM_URL` connects the relay to a `ws:` / `wss:` CDP endpoint instead of local Chrome, with optional `KITETAB_UPSTREAM_HEADERS`. A refusal or close reason from the endpoint reaches clients and is printed by the relay.
- `KITETAB_IDLE_EXIT_MS` makes the relay exit after that long with no client.
- With none of the three set, nothing changes.

## 0.1.4

- Another account listening on a wider address (`0.0.0.0` or `::`) with the same port number no longer makes the relay refuse your own Chrome on Linux and Windows: only the most specific listener, the one that receives the connection, is judged.

## 0.1.3

- Security: the relay now connects to Chrome's debugging port only when the listener, and the socket that accepted the connection, belong to the current OS user. Otherwise clients are closed with `connect ECONNREFUSED`, or `cannot verify listener owner` when the check itself fails (it uses `/proc/net` on Linux, `lsof` on macOS and PowerShell on Windows).
- The endpoint file carries the relay's `version`.

## 0.1.2

- A client can check that it reached the real relay: send `X-KiteTab-Nonce` on the upgrade and compare `X-KiteTab-Proof` with an HMAC under the new `proofKey` in the endpoint file. Clients that send no nonce work as before.
- KiteTab MCP (`packages/extension-mcp`): input on a painted background tab no longer takes a screenshot first, which took about half a second on Chrome 161.

## 0.1.1

- `kitetab ab` passes the relay URL to agent-browser as `--cdp`, so it reconnects when the relay restarts on a new port, without `close`.
- KiteTab MCP (`packages/extension-mcp`): concurrent Host starts no longer fail with `EPERM` on Windows or overwrite each other's Host key.

## 0.1.0

- First release.
