# Security

KiteTab MCP is intentionally powerful developer tooling. The Chrome extension can attach the Chrome DevTools Protocol to tabs, inspect network activity, evaluate JavaScript, and manage supported browser settings. The Windows and macOS helpers can operate a narrow subset of `chrome://extensions` developer controls.

## Local boundaries

- Host WebSockets bind only to `127.0.0.1`.
- The Chrome endpoint accepts WebSocket handshakes only from a Chrome extension origin; the MCP client endpoint rejects browser Origin headers. This prevents a web page from using the localhost Host as an MCP client.
- Both endpoints, the Bridge and the MCP server prove to each other that they hold a key only your OS account can read (`extension/private/host-key.json`, mode `0600`; on Windows restricted to your account). Another OS account or another extension cannot use the Host or pose as it. Processes running as your OS account can read the key and are within the trust boundary. Delete the file and restart the Host to rotate it.
- Neither helper exposes an arbitrary shell, click, keypress, URL, or filesystem API.
- Developer extension operations are scoped by exact extension id where applicable and destructive removal is verified after confirmation.
- Network event output redacts Cookie, Set-Cookie, Authorization, Proxy-Authorization and cookie value fields before crossing the extension boundary.
- Page-operation tools (`tab_open`, `tab_close`, `page_navigate`, `page_snapshot`, `page_interact`, `page_screenshot`) accept only `http:` and `https:` pages (plus `about:blank` for initial tab creation), evaluate DOM snapshots in an isolated world with `<input type="password">` values redacted, and refuse `chrome://`, `chrome-extension://`, `devtools://`, `file://`.
- The macOS helper uses Accessibility authorization for Chrome developer controls. It does not use Screen Recording APIs. Its permission-only doctor check does not inspect Chrome windows.

## Important limitation

`network_response_body` intentionally returns captured response bodies. Application payloads can themselves contain API keys, tokens, personal data, or other secrets. KiteTab MCP does **not** attempt to guess and redact arbitrary secrets inside response bodies. Use the tool only on applications and sessions whose data you are authorized to inspect.

## Reporting

Do not publish suspected vulnerabilities as a public issue until the maintainer has had a reasonable opportunity to assess them. Report privately through [GitHub Private Vulnerability Reporting](https://github.com/kitepon/kitetab/security/advisories/new) or by e-mail to contact@kitepon.dev.
