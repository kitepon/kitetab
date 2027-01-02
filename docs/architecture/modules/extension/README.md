# extension

`extension/` (Manifest V3 add-on) and `native-host.mjs` (Native Messaging host). Together they replace Chrome's remote debugging port: the host serves the same WebSocket ports and endpoint file as the relay, and the extension drives tabs with `chrome.debugger`. Contract: [design.md](../../../design.md), section "Extension bridge".

See [module.c4](module.c4) for ports, parts, stores, connections, and flows, `extension/connection.machine.json` (`diagrams show extension-connection`) for the service worker consent and Native Messaging connection state machine, and `extension/debugger.machine.json` (`diagrams show extension-debugger`) for the per-tab debugger attachment state machine, and `extension/tab.machine.json` (`diagrams show extension-tab`) for the per-tab ownership state machine.

`scripts/pack-extension.mjs` builds the store ZIP from `extension/`: an allowlist of files, `manifest.json` without the development `key`, fixed timestamps (same input, same SHA-256). A file that is neither listed nor absent stops it.
