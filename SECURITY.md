# Security

KiteTab lets AI agents drive tabs in your logged-in Chrome. This page covers the core relay. The optional add-on has its own boundaries: [packages/extension-mcp/SECURITY.md](packages/extension-mcp/SECURITY.md).

## The extension bridge

- The extension has no host permissions and no content scripts. It drives only tabs an agent created and tabs you shared, through `chrome.debugger`; Chrome shows its debugging bar meanwhile.
- A CDP session on a tab can read that site's cookies and storage. Share a tab only if you accept that. The extension limits cookie and site-data commands to the sites of the tabs the agent may use; the legacy relay does not scope them.
- Nothing connects and nothing is shared until you agree in the extension's popup. Withdrawing there disconnects and releases every tab.
- Chrome starts the host for the extension IDs listed in the host manifest only. `--extension-id` adds one: add only a build you trust.
- The host listens on `127.0.0.1` with the same token, header and proof checks as the relay, and writes the same owner-only endpoint file. **Any process running as your user can read it.**
- `--silent-debugger-extension-api` hides the bar for every extension that uses the debugger, not only KiteTab.

## Local boundaries (relay)

- The relay listens on `127.0.0.1` only and requires a bearer token in a request header. Requests with an `Origin` header or a non-loopback `Host` are refused, and there is no HTTP API.
- The URL and token are written to `~/.config/kitetab/endpoint` (mode `0600`; on Windows the folder is restricted to your account). The token never appears on a command line. The relay makes a new token at every start, so restarting it rotates the token.
- Before connecting to the port named in Chrome's `DevToolsActivePort`, the relay checks that whatever listens on it belongs to your OS user, and once connected, that the socket which accepted the connection does too. Otherwise it closes the connection and sends no CDP commands. This keeps another account that takes a port Chrome left behind from receiving your browser commands. It does not protect against processes running as your user.
- Exception: with `KITETAB_UPSTREAM_URL` set, the relay connects to that URL and does not check who listens there. You vouch for it: whoever answers receives your AI tabs' CDP commands. Use `wss:` off this machine. The URL and `KITETAB_UPSTREAM_HEADERS` are read from the environment only, never from the command line, and the relay does not print them.
- **Any process running as your user can read that file**, and with it can create and drive AI tabs that carry your logins. Scopes separate cooperating agents; they are not a security boundary between them.
- Turning on Chrome remote debugging exposes your profile to whatever you allow in the prompt. Turn it off when you do not use the relay.
- The popup handling inside pages is a best-effort mitigation, not a security boundary.

## macOS service: Remote Login and Full Disk Access

The macOS installer needs **Remote Login** with **Allow full disk access for remote users**. With that setting, **every SSH session into the Mac can read protected data**, not only this relay. Turn it on only if you accept that. The key the installer adds to `~/.ssh/authorized_keys` can only start the relay, from the same machine; the setting itself is system-wide.

## Reporting

Please do not report a suspected vulnerability in a public issue. Use [GitHub Private Vulnerability Reporting](https://github.com/kitepon/kitetab/security/advisories/new) or write to contact@kitepon.dev.
