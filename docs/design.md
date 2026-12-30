# Design

Two ways to reach Chrome serve the same WebSocket ports and endpoint file to the same clients: the **extension bridge** (default on a desktop, see the next section) and the **relay** (`relay.mjs`: `KITETAB_UPSTREAM_URL`, or Chrome's debugging port as the legacy mode). Sections after "Extension bridge" describe the relay unless they say otherwise.

## Extension bridge

```mermaid
graph LR
  CL[CDP client] -->|"ws /devtools/browser/SCOPE + Bearer"| H[native-host.mjs]
  H -->|"url + token + proofKey + version + mode (0600)"| F[("endpoint file")]
  F --> CL
  H <-->|"Native Messaging dev.kitepon.kitetab"| SW[extension/service-worker.js]
  SW --> B[extension/bridge.js]
  B -->|"chrome.debugger, one attach per tab"| T[tabs]
  B --> I["extension/indicator.js (isolated world)"]
  B --> G[extension/popup-guard.js, AI tabs only]
  P[popup.html, context menu, tab group drag] --> SW
  S["kitetab setup / uninstall"] -->|"copies host + ws, launcher, host manifest"| H
```

Permissions: `debugger`, `tabs`, `tabGroups`, `nativeMessaging`, `storage`, `alarms`, `contextMenus`. No `scripting`, no host permissions.

### Ports
| Entry | Input -> output | State owner | Failure |
|---|---|---|---|
| ws `/devtools/browser/<scope>[/close\|/shutdown]` (host) | as the relay's: same token, header and proof checks. `/shutdown` here yields the endpoint to another profile; the process stays | host (sockets), bridge (sessions, tabs) | 403 as the relay; plain HTTP 404; no host listening: connection refused |
| endpoint file | `{url, token, proofKey, version, mode:"extension"}`; new token at every take-over; removed on host exit only while it holds this host's token | the one host that owns it (`<file>.lock` serializes probe-and-write) | a stale file (host killed) is probed, found dead and overwritten |
| Native Messaging | host -> extension: `hello{protocolVersion}`, `state`, `open`, `cdp`, `gone`, `closeScope`; extension -> host: `claim`, `cdp`, `close`, `done`. A message of 1,000,000 UTF-8 bytes or more to the extension (32 MiB from it) goes as `{p:[id,seq,last],d}` parts (`extension/chunk.js`) | both ends | pipe closed: the host exits; the extension detaches everything and reconnects (1, 2, 5, 15, 30 s, and a 1-minute alarm) |
| `kitetab setup [--extension-id ID] [--port N] [--state-file P]` | copies `native-host.mjs`, `state.mjs`, `programs.mjs`, `extension/chunk.js` and `ws` to `${XDG_DATA_HOME:-~/.local/share}/kitetab/host` (macOS `~/Library/Application Support/KiteTab/host`, Windows `%LOCALAPPDATA%\KiteTab\host`), writes a launcher with this Node's absolute path and the host manifest (Windows: `HKCU` registry value), then retires a 0.2 relay service (systemd user unit; LaunchAgent and loopback key; scheduled task). `KITETAB_CHROME_DIR` also gets the manifest (non-default profile root) | files | bad value: exit 64, nothing written; a service that cannot be stopped: exit 1 |
| `kitetab uninstall` | removes manifest (registry value), host directory, and the endpoint file of an extension host | files | idempotent |
| `kitetab relay` without `KITETAB_UPSTREAM_URL` and without `--legacy-cdp` | live extension endpoint: says so, exit 0; else tells how to set up, exit 1. Never writes the file | - | - |

### Connection states (service worker)

Consent is the record `{version: 1, consentedAt}` under `consent` in `chrome.storage.local`, written and deleted by the service worker only. It is read before the first connection; missing or another version is `unconsented`.

| State | Event | Next |
|---|---|---|
| unconsented | worker start | first finishes any interrupted withdrawal (the four steps below); no group is adopted; badge on the toolbar icon |
| unconsented | start, alarm, retry timer, popup opened | unconsented: no native host is started |
| unconsented | popup button, context menu, tab dragged into a "KiteTab" group | nothing is shared; the popup with the consent screen is opened (else its page in a tab) |
| unconsented | "Agree and connect" (popup) | record written, "KiteTab" groups that are not ours ungrouped (tab states), connecting |
| unconsented | "Not now", popup closed | unconsented |
| any consented | "Withdraw consent" (popup) | unconsented, in this order: (1) record deleted and state set, (2) retry timer cancelled, port dropped and disconnected, (3) bridge reset, (4) every tab detached, ungrouped and forgotten, AI-made ones included; none is closed |
| disconnected | start, alarm, retry timer, popup opened | connecting |
| connecting | host `state:ready` | ready (`serving` while clients are connected) |
| connecting | host `state:standby_other_profile` | standby |
| connecting | host not registered | needs_setup (retried) |
| any | `hello` with another `protocolVersion` | needs_update (port closed, retried) |
| standby | popup "Use this profile" (`claim`) | the other host yields, ready |
| ready | `/shutdown` from another host | standby, everything detached |
| any | port disconnected | disconnected, everything detached |

### Tab states
| State | Event | Next |
|---|---|---|
| - | `Target.createTarget`; new tab opened by an AI tab (inherits scope; the person's active tab is restored) | ai(scope), grouped |
| - | dragged into the "KiteTab" group, popup, context menu | human-shared, visible to every scope |
| - | no record, in one of our groups (dragged in, also while the worker slept) | human-shared, visible to every scope |
| - | no record, in a "KiteTab" group that is not ours: left from before an extension reload or update, a Chrome restart or the consent, or restored later | personal: the whole group is ungrouped, tabs stay open, no record, visible to no scope (without consent: left as it is, the consent screen opens) |
| ai | `closeTarget`, `Page.close`, `Browser.close`, `/close`, last `mcp-*` client of the scope gone | tab closed |
| human-shared | the same events | that scope releases it (hidden from it until shared again); ungrouped when no scope uses it. Never closed |
| any | dragged out of the group, popup | unshared: `Target.targetDestroyed`, detached |
| any | tab closed by the person | forgotten |

**Our group:** its id is in the saved groups (session storage), or it is titled "KiteTab" and holds a tab that has a record (a group moved to another window can lose its saved id). The title alone never makes it ours: after a restart nobody can tell whose page a leftover tab is, and a shared tab is driven by any scope (named protection: overwriting a page in use, reading another scope's page). Nothing is refused or closed: an agent opens a new tab; the person shares a tab again with the popup, the right-click menu or a drag into our group.

### Shared tabs: a scope's default page (proposed, not coded)
Named protection: overwriting a page in use. A shared tab is listed to every scope; a client that acts on its default page (agent-browser) must not land on it by itself.

Observed with agent-browser 0.45.1 and chrome-devtools-mcp 1.17.0 against this bridge (Chrome for Testing 161): agent-browser makes the first listed page active and `open` sends `Page.navigate` to it; after `tab close` it moves to a neighbouring tab, sending nothing; only an explicit `tab tN` sends `Page.bringToFront`; after its daemon restarts it re-attaches to its saved tab, sending nothing. chrome-devtools-mcp requires `pageId` on every page tool, so it has no default page to overwrite.

| State (scope `ab-*`, tab `human-shared`) | Event | Next |
|---|---|---|
| no AI tab of its own | listing (`setDiscoverTargets`, `setAutoAttach`, `getTargets`) while a shared tab is visible | a blank AI tab of the scope is made first; own tabs are listed before shared ones. One at a time per scope |
| not picked | `Page.navigate`, `Page.reload`, `Page.navigateToHistoryEntry` | refused, naming both ways on: `tab new <url>`, or pick the tab first (`tab tN`; MCP: `select_page` with `bringToFront`) |
| not picked | `Page.bringToFront`, `Target.activateTarget` (still swallowed: the tab is not raised) | picked, stored with the tab record (survives a daemon or worker restart) |
| not picked, picked | reading, input, script | as today |
| picked | navigation | forwarded |
| picked | the scope releases the tab (close, `tab close`), the person unshares it | pick forgotten |

`mcp-*` scopes are unchanged. Self-exit: nothing stays refused; either command clears it. Cost: a blank tab appears for an `ab` scope that connects while something is shared, and reading the shared tab then takes one `tab tN`. Not covered: a click or script on an unpicked shared tab (reached only after the scope closed its own tab) can still change that page.

One "KiteTab" group per window; a tab is never moved to another window. A group move is judged after it settles. Popup and app windows take no groups; an AI tab there stays usable. `chrome:`, `chrome-extension:` and `devtools:` pages are refused with a message.

### Debugger attachment (per tab)
| State | Event | Next |
|---|---|---|
| detached | a client attaches a page, lists tabs, a tab is announced, or `createTarget` with a URL | attached: `Page.enable`, focus emulation; on ai tabs only the block on other extensions' files and `popup-guard.js`; 16 px keepalive screencast, indicator. The setup commands are sent back to back and waited for 2 s at most; unanswered ones stay queued in this order and land when the page answers |
| detached | Chrome refuses the attach | stays detached; the command that asked fails with the reason |
| attached | further sessions | same attachment |
| attached | last client gone, unshare, tab closed, host lost, consent withdrawn | detached (indicator removal waited for 1 s at most; it also removes itself); an attach still in flight finishes first, so within 2 s |
| attached | Chrome's Cancel / x (`canceled_by_user`) | detached, not re-attached until a client asks; human-shared ungrouped, ai kept |
| attached | other detach (`target_closed`) with the tab still open | sessions dropped, tab record kept |
| - | worker start with its own leftover attachment | detached first |

The indicator is in an isolated world and a closed shadow root (`aria-hidden`, no pointer events, nothing on the page's `window` or title); it is hidden around `Page.captureScreenshot` and removes itself 5 s after the beats stop.

### Tabs that cannot be driven

A page whose script never yields answers no renderer command (`chrome.debugger.attach` and `detach` still work), and Chrome refuses the attach to some tabs (another extension's frame, `chrome:` pages). agent-browser attaches to every listed tab and gives up on the whole connection at the first failure, and Puppeteer waits for every tab it was told about. One such tab must not stop the others, so one rule holds everywhere: **a tab is told to a client when it answers**.

The question is `Page.enable` with 2 s to answer: on a detached tab the setup's own, on an attached one a new one, at most one outstanding per tab. A client has been *told* a tab once its id went to it through discovery, auto-attach, `Target.getTargets`, `createTarget` or `attachToTarget`.

| Event | Each visible tab | Result |
|---|---|---|
| `Target.getTargets`, `Target.setDiscoverTargets`, `Target.setAutoAttach` | all asked at once; asking counts as using the tab, also when it is left out (a scope close releases it) | answers: listed. No answer within 2 s: listed only if this client was told. Attach refused: left out in every case. The call returns after 2 s at most, and every listing takes that long while a stuck tab is there |
| a tab shared or opened while a client is connected | same question | same rule: announced as soon as it answers |
| left out | its pending `Page.enable` answers, or its address changes (or its load completes) and it then attaches and answers | announced to every connected client that asked for discovery or auto-attach and was not told yet |

The last reason per tab is kept in memory until the tab answers, and the popup shows it in its error line for that tab (the refusal message, or "This page is not responding, so the AI cannot see it."). A tab left out is untouched: it stays in the group, can be unshared in the popup, is closed or released with the scope, and a command naming its target id is handled as for any tab. A tab that stops answering after a client was told about it fails that client's commands to it only.

### Other extensions' files in AI tabs

Chrome detaches `chrome.debugger` from a tab that holds a frame of another extension and refuses to attach again. 1Password adds such a frame after its content script injects a page script from `chrome-extension://`. In tabs of origin `ai` the bridge therefore blocks `chrome-extension://*` (`Network.enable`, `Network.setBlockedURLs`). The block stops resources the page loads, not frame navigations: an extension that inserts a frame without first loading a blocked file still detaches the tab.

```mermaid
graph LR
  CT[another extension's content script] -->|"script, style, image from chrome-extension://"| X{AI tab block}
  X -->|blocked| N[its page UI never starts, so no frame]
  CT -.->|"frame inserted directly: not blockable"| D[Chrome detaches]
```

| Target of an `ai` tab | Event | Action |
|---|---|---|
| page | attach | block, then `Target.setAutoAttach{autoAttach, flatten, waitForDebuggerOnStart: true}`. `Network.enable` is sent with zero buffers; a client's own `Network.enable` brings response bodies back |
| page | `Target.createTarget` with a URL other than `about:blank` | created on `about:blank`, attached (block sent), then `Page.navigate`, sent before the tab is announced or the call answered and not awaited. A `data:` URL: created directly on it with `chrome.tabs.create`, then attached. Any other URL whose attach fails: `chrome.tabs.update`. Until the commit the address is read from `pendingUrl` |
| child, any depth | `Target.attachedToTarget`, with or without a client | frames: block and the same auto-attach; every child: `Runtime.runIfWaitingForDebugger`, sent without waiting for the earlier answers. Detaching also frees a paused child |
| page, child | client `Target.setAutoAttach` | never forwarded. It sets that session's auto flag and filter; existing and later children passing the filter are announced (no filter: all but `browser` and `tab`). `autoAttach: false` ends the session's child sessions (`detachedFromTarget`) and clears its seen list |
| any | client `Network.setBlockedURLs` | only `urls`: ours is appended. `urlPatterns` present: `{urlPattern: "chrome-extension://*:*/*", block: true}` is put first, so a client's allow entry cannot win |
| any | the last session with Network enabled disables it or leaves | `Network.disable` (clears the client's offline mode and extra headers), `Network.enable`, `Network.setBlockedURLs` back to back |

`human-shared` tabs are untouched: the page works as the person sees it and can still be detached.

Effects and limits: in AI tabs 1Password's in-page suggestions, and any other extension's files loaded into the page, do not work. Way out: sign in in a tab of your own and share it, or drag the AI tab out of the group and reload. Back in an AI tab created with a URL reaches `about:blank` (one more history entry). Not covered: a tab a page opened by itself, such as a "Sign in with" window (it is already loading when the bridge sees it); a tab that received such a frame while no client was attached; a file requested in the instant between the three messages above.

### Sessions and commands
- Cookie and storage scope. Named protection: an agent never reads or destroys the sign-ins of sites it was not given (secret exposure, data loss). Scope = the hosts of every `http:` / `https:` tab the client sees. For `Storage.clearDataForOrigin`, `clearDataForStorageKey` and `getUsageAndQuota` (byte counts) only, never for cookies, a tab parked on `about:blank` also counts with the site it just showed (held in memory only: Lighthouse measures and clears a site from there). Applied to page, frame and worker sessions before anything is forwarded; the legacy relay is not scoped. Way out, named in the refusal: open or share a tab on that site.

| Command | Handling |
|---|---|
| `Network.getAllCookies`, `Storage.getCookies` | answered with `Network.getCookies` for the URLs of the scoped tabs |
| `Network.clearBrowserCookies`, `Storage.clearCookies` | that same list is read, and only those cookies are deleted (name, domain, path, partitionKey) |
| `Network.getCookies` | without `urls`: forwarded; with them: every host in scope, else refused |
| `Storage.clearDataForOrigin`, `clearDataForStorageKey`, `getUsageAndQuota`, `trackCacheStorageForOrigin`, `trackCacheStorageForStorageKey`, `trackIndexedDBForOrigin`, `trackIndexedDBForStorageKey`, `setStorageBucketTracking`, `deleteStorageBucket`, `clearTrustTokens`, `Network.deleteDeviceBoundSession` | the host of the origin it names (of a storage key, before `^`; `bucket.storageKey`, `issuerOrigin`, `key.site`) in scope, else refused |
| `Network.enableDeviceBoundSessions`, `Storage.getTrustTokens` | refused: they name no site and reach every one |
| `Network.setCookie(s)`, `Network.deleteCookies`, `Storage.setCookies` | `url`: its host in scope; `domain`: a scoped host is it or below it; both given: both; neither: refused. A batch is checked whole before any of it is sent |
| `Network.loadNetworkResource` | out of scope: forwarded with `includeCredentials: false` |
- Every client session has its own id; child (frame, worker) sessions are mapped per parent. `Runtime` contexts and child targets are replayed to a later session. `<Domain>.disable` is sent only when no session still has it enabled (`Page` stays on).
- Every `Target.*` and `Browser.*` command is answered by the bridge, in any session, except a page session's `Target.setAutoAttach` (forwarded on `human-shared` tabs; see above for `ai`). Target ids are Chrome's. `Browser.getVersion`, `getWindowForTarget`, `getWindowBounds`; `Target.getBrowserContexts`, `setDiscoverTargets`, `setAutoAttach`, `getTargets`, `getTargetInfo`, `createTarget`, `attachToTarget`, `detachFromTarget`, `closeTarget`. Others: `-32601`. The relay's swallowed and blocked commands behave the same here.
- "tab" targets are supplied (id `T<targetId>`) to clients whose filter asks for them, as Puppeteer's does.
- A client's screencast or screen recording pauses the keepalive; it resumes on stop or disconnect.

### Known limits (1.0)
- A page showing `alert()` / `confirm()` does not answer either, and a dialog that opened before the attach cannot be closed over CDP ("No dialog is showing"). The person closes it; the tab then comes back.
- After a reconnect, a scope's own busy tab can be missing for a moment, so the first listed tab may be another one, for example a shared tab. Check the address before typing.
- `Page.navigate` to a `data:` URL fails with `net::ERR_ABORTED` (Chrome refuses it to `chrome.debugger`), so `ab open data:...` fails, and so do chrome-devtools-mcp's `navigate_page` and `new_page` with such a URL. `ab tab new data:...` works.
- Performance traces carry no browser-process events (`chrome.debugger` records the renderer side only), so the trace summary of `performance_start_trace` shows an empty page URL.
- `HeapProfiler` and `Profiler` are not available: `take_heapsnapshot` fails.
- Uploading a local file (`DOM.setFileInputFiles`) needs "Allow access to file URLs" for the extension.
- Chrome shows its "started debugging this browser" bar while attached; Cancel there stops everything. Starting Chrome with `--silent-debugger-extension-api` hides it.

## Relay function diagram
```mermaid
graph LR
  subgraph host[one desktop session]
    KT["bin/kitetab.mjs: relay, mcp, ab"] --> R
    KT --> MCPB
    KT --> ABB
    MCPB["bin/mcp.mjs"] --> R[relay.mjs]
    ABB["bin/agent-browser.mjs"] --> R
    ST["state.mjs: endpoint file"] --- R
    ST --- MCPB
    ST --- ABB
    R --> PG[extension/popup-guard.js in AI pages]
    R --> PO["port-owner.mjs: whose socket is on Chrome's port"]
    R --> C["Chrome or KITETAB_UPSTREAM_URL"]
    INS["deploy/{linux,macos,windows}: install, uninstall"] -->|service definition| R
  end
  SSH["bin/kitetab-ssh.mjs"] -->|ssh, stdio| MCPB
  SSH --> ABB
```

## Relay data flow
```mermaid
graph LR
  CL[CDP client] -->|"ws /devtools/browser/SCOPE + Bearer"| R[relay]
  R -->|"Chrome only: port, before connecting and once open"| PO[port-owner.mjs]
  PO -->|"/proc/net, lsof, PowerShell"| OS[(OS socket owners)]
  R -->|"one ws, one private browser session per client"| C["Chrome or KITETAB_UPSTREAM_URL"]
  C -->|events| R -->|own-scope events only| CL
  R -->|"url + token + proofKey (new at every start) + version (0600)"| F[("~/.config/kitetab/endpoint")]
  F --> CL
  MCPC[chrome-devtools-mcp] -->|"ws + per-process token"| FW["mcp.mjs forwarder"]
  FW -->|"ws + the token now in the file"| R
  F --> FW
  ABX[agent-browser close] -->|"ws .../SCOPE/close"| R
```

## Relay and launcher ports
| Entry | Input -> output | State owner | Failure |
|---|---|---|---|
| `bin/kitetab.mjs setup\|uninstall\|relay\|mcp\|ab [args]` (the `kitetab` command) | dispatches to setup.mjs, relay.mjs, mcp.mjs, agent-browser.mjs; `relay` without `KITETAB_UPSTREAM_URL` needs `--legacy-cdp`; then `relay` without `--user-data-dir`, unless `KITETAB_UPSTREAM_URL` is set, adds `KITETAB_CHROME_DIR`, else the OS default Chrome directory (Linux `${XDG_CONFIG_HOME:-~/.config}/google-chrome`, macOS `~/Library/Application Support/Google/Chrome`, Windows `%LOCALAPPDATA%\Google\Chrome\User Data`); `relay` without `--port` adds a non-empty `KITETAB_PORT` | none | unknown command: usage, exit 64; other OS without a directory: exit 64 |
| `relay.mjs [--user-data-dir DIR] [--port 9223] [--state-file P]` | CDP clients -> Chrome, or `KITETAB_UPSTREAM_URL` (then `--user-data-dir` is not needed and is ignored) | relay process (tabs, sessions, upstream) | listen failure: exit 1, endpoint file untouched; bad `KITETAB_UPSTREAM_URL`, `KITETAB_UPSTREAM_HEADERS` or `KITETAB_IDLE_EXIT_MS`: one line naming the variable, never its value (at most a header name), exit 64. After an idle exit the endpoint file stays and named-scope tabs stay open, unowned |
| ws `/devtools/browser/<scope>` | CDP frames | relay | 403 without the current token / loopback Host / with Origin (the refused socket carries an error listener, so a peer reset cannot stop the relay); upstream failure closes 1011 with reason |
| ws `/devtools/browser/<scope>/close` | none -> closes the scope's tabs, socket 1000 | relay | never opens upstream |
| ws `/devtools/browser/<scope>/shutdown` | none -> socket 1000, relay exits 0; no tab is closed | relay | same token and header checks; never opens upstream |
| plain HTTP | - | - | 404 |
| relay ownership proof (any accepted upgrade above) | request header `X-KiteTab-Nonce` (16-128 hex chars) -> response header `X-KiteTab-Proof`: lowercase hex of HMAC-SHA256(key = the 32 bytes of `proofKey`, message = the nonce as sent, ASCII) | relay process (`proofKey`) | no nonce, or a malformed one: no proof header, the connection is unchanged; verifying the proof is the client's job |
| `verifyListener(port)`, `verifyPeer(port, localPort)` (`port-owner.mjs`) | is the listener that receives `127.0.0.1:port`, or the socket that accepted this connection, owned by the current OS user -> `ok`, `not_listening`, `foreign`, `error`. On Linux and Windows `verifyListener` judges every row of the most specific tier that has one (`127.0.0.1` / `::ffff:127.0.0.1`, else `0.0.0.0`, else `::`); macOS checks this user's IPv4 listeners (`-i4TCP`, which already excludes IPv6-only `::`) and `verifyPeer` after connecting. `::1` and LAN addresses never count | none | unreadable tables, a failed or timed-out program (`lsof` 2 s, PowerShell 5 s), another OS: `error`. On Windows an owner that cannot be read is `foreign`. On macOS `lsof` lists this user's sockets only, so the check after connecting is what rejects another user's listener beside Chrome's |
| endpoint file | `{url, token, proofKey, version}`; a new random token and `proofKey` (32 bytes, 64 lowercase hex; never sent on the wire) at every relay start, written only after the port is owned; never read back by the relay. Readers also accept a file without `proofKey`; a present one must be even-length lowercase hex of 32 chars or more. `version` is the relay's package version; files before 0.1.3 have none, a present one must be `x.y.z` with an optional pre-release | written by relay only | broken file: launchers stop with the path to delete and the next relay start overwrites it; a running forwarder fails only that connection |
| forwarder (`bin/forwarder.mjs`, inside `mcp.mjs`) | loopback ws, this process's scope only -> relay | process | 403 without its own token / loopback Host / its exact path, or with an Origin; plain HTTP 404; endpoint file missing or broken: 502; relay down: the socket is closed; the next connection reads the file again |
| `bin/mcp.mjs [--scope N]` | stdio MCP; chrome-devtools-mcp connects to an in-process forwarder (random loopback port, per-process token) that reads the endpoint file for every connection and replaces the token and Host header, so a running registration survives a relay restart | process; scope `ab-N` (`--scope`, tabs kept), else `mcp-<16 hex>` (tabs closed at exit) | no endpoint file: exit with message |
| `bin/agent-browser.mjs [--scope N] args` | CLI; scope `ab-N`. The relay URL goes to agent-browser both as `--cdp <url>` and in `AGENT_BROWSER_CDP`, so a running session follows a new port without `close`; the token goes only in `AGENT_BROWSER_CDP_HEADERS`, never on argv | agent-browser session `kitetab-N` | exit code of agent-browser |
| `bin/kitetab-ssh.mjs <host> mcp [--scope N]\|ab` | stdio / args over SSH | none | ssh exit code |
| deploy/*/install | -> service definition | OS service manager | non-zero exit with reason; idempotent |
| deploy/*/uninstall | removes service definition (macOS: marked key line, key pair, known_hosts) | OS | idempotent; endpoint file is left |

## CDP command handling (client -> relay)

Checked in this order; anything not listed is forwarded to Chrome unchanged.

| Command | Handling |
|---|---|
| any with a `sessionId` the client does not hold | refused (`unknown session`) |
| `Browser.close` | closes this scope's tabs, replies, closes the socket; Chrome stays |
| `Browser.crash*`, `Target.disposeBrowserContext` | replies and closes the socket; nothing is sent to Chrome, tabs stay |
| any with a `targetId` this scope does not own | refused (`not an AI-owned tab`) |
| `Page.bringToFront`, `Target.activateTarget`, `Browser.setDownloadBehavior` | answered with success, not sent |
| `Browser.setWindowBounds`, `Browser.setContentsSize`, `Target.createBrowserContext`, `Target.sendMessageToTarget`, `Target.exposeDevToolsProtocol`, `Target.attachToBrowserTarget` | refused (`<method> is blocked`) |
| any whose parameter `sessionId` the client does not hold | refused (`unknown session`) |
| `Target.createTarget` | always `background: true`, `newWindow: false`; window position, size, state and `focus` are dropped |
| browser-level `Target.setAutoAttach` | `waitForDebuggerOnStart` forced to `false` |
| `Target.getTargets` reply | only this scope's tabs |

## Environment variables

| Variable | Read by | Meaning |
|---|---|---|
| `KITETAB_STATE_FILE` | relay, launchers | endpoint file path (default `~/.config/kitetab/endpoint`) |
| `KITETAB_CHROME_DIR` | `kitetab relay`, deploy installers | Chrome user data directory; installers persist it in the service definition |
| `KITETAB_PORT` | `kitetab relay`, `kitetab setup` (default there: `0`), deploy installers | relay or host port, `0..65535`, default `9223`; `0` picks a free port at each start. `--port` wins; `node relay.mjs` takes `--port` only. Installers persist it in the service definition and reject a bad value before stopping anything |
| `KITETAB_UPSTREAM_URL` | relay only | `ws:` or `wss:` CDP endpoint without `#fragment`, used instead of Chrome's `DevToolsActivePort`; the operator vouches for it (no listener-owner check). Set but empty is an error, never a fall back to local Chrome |
| `KITETAB_UPSTREAM_HEADERS` | relay only | JSON object of strings sent on the upstream upgrade; needs `KITETAB_UPSTREAM_URL` |
| `KITETAB_IDLE_EXIT_MS` | relay only | `1`..`2147483647`: exit 0 after this long with no client connected; unset: never |
| `KITETAB_SCOPE` | `ab` only (and `kitetab-ssh ... ab`) | tab scope name; MCP registrations use `--scope` |
| `KITETAB_REMOTE_NODE`, `KITETAB_REMOTE_DIR` | `kitetab-ssh` | Node command and repository directory on the remote host |

The three `KITETAB_UPSTREAM_*` / `KITETAB_IDLE_EXIT_MS` variables are read by the relay process only and are never taken from argv. `kitetab mcp` and `ab` pass their environment on as usual. A user-level service environment that holds `KITETAB_UPSTREAM_URL` redirects an installed relay service.

The `/shutdown` entry has an external consumer: KiteRecall. It shares a 0.1.3 or newer relay without stopping it, and calls `/shutdown` only to retire an older relay or the private relay of an earlier KiteRecall preview.

## State tables
### Relay lifecycle

The idle timer exists only with `KITETAB_IDLE_EXIT_MS`.

| Event | starting | idle (timer armed) | serving (a client connected) | shutting down |
|---|---|---|---|---|
| listen ok | idle; endpoint file written | - | - | - |
| listen failure | exit 1, file untouched | - | - | - |
| client connects (any accepted upgrade) | - | a client: serving; `/close` or a probe: idle, full window again | serving | refused 403 |
| last client gone | - | - | idle, full window | ignored |
| timer fires | - | shutting down | - (timer cleared) | - |
| `/shutdown` | - | shutting down | shutting down | refused 403 |
| upstream lost | - | idle | clients closed 1011, then idle | exit continues |
| restart | - | new token, file rewritten | clients reconnect with the new file | - |

Shutting down closes clients (1001) and the upstream and exits 0 within 1 s; tabs stay.

### Upstream connection
| State | Event | Next |
|---|---|---|
| none | client upgrade, DevToolsActivePort readable, port 1-65535 | verifying the listener |
| none | client upgrade, file missing/unreadable/incomplete | none, client closed 1011 |
| verifying the listener | `ok` | connecting (Chrome shows Allow) |
| verifying the listener or the peer | `not_listening` or `foreign` | none; clients closed 1011 `upstream error: connect ECONNREFUSED 127.0.0.1:port` |
| verifying the listener or the peer | `error` | none; clients closed 1011 `upstream error: cannot verify listener owner on 127.0.0.1:port` |
| none | client upgrade, `KITETAB_UPSTREAM_URL` set | connecting directly (no file, no owner check; 60 s handshake timeout) |
| connecting (URL) | ws open | open |
| connecting (URL) | upgrade refused | none; clients closed 1011 with the body (first 4 KiB, whitespace collapsed, clipped to 120 bytes), else `upstream refused: HTTP <status>` |
| connecting (URL) | no answer, or a stalled refusal body, for 60 s | none; clients closed 1011 `upstream error: Opening handshake has timed out` |
| connecting or open (URL) | ws closed with a reason | none; clients closed 1011 with that reason (else `upstream closed`) |
| verifying or connecting | further client, same port file or URL | same attempt (same prompt) |
| verifying or connecting | further client, changed port file | old attempt dropped (a running check is killed), new attempt |
| connecting | ws open | verifying the peer; nothing is sent or read yet |
| verifying the peer | `ok` | open |
| verifying/connecting/open | error, close, Block | none; clients closed; ownership maps cleared; no retry |
| any | relay restart | none; new token (every earlier token is refused); old tabs stay open, unowned |
| any | shutdown request | relay exits 0; clients closed 1001; tabs stay open, unowned |

Nothing about a failed check is remembered: the next client upgrade reads the file and checks again. With `KITETAB_UPSTREAM_URL` every failed or lost connection also prints its reason, one line, to stderr (never the URL or headers).

### Client
| State | Event | Next |
|---|---|---|
| waiting upstream | ws close | gone; buffered commands discarded |
| waiting upstream | upstream open | attaching browser session |
| ready | Browser.close | scope closed, reply, ws 1000 |
| ready | Browser.crash*, disposeBrowserContext | reply, ws 1000, tabs kept |
| ready | ws close | session detached; scope closed if `mcp-*` and no other client of it |

### Tab ownership (per scope)
| State | Event | Next |
|---|---|---|
| - | createTarget reply / opener or session inheritance | owned |
| createTarget in flight | scope closed | late tab closed on reply |
| owned | Target.closeTarget by owner / targetDestroyed | - |
| owned | command from another scope | refused |
| owned | Browser.close, /close, last mcp client gone | closed |
| owned | upstream lost | unowned (tab stays) |

### Keepalive (per owned page)
| State | Event | Next |
|---|---|---|
| none | owned page while any client connected | attaching |
| attaching | attach reply | screencasting (detached at once if dropped meanwhile) |
| any | page destroyed, detached, last client gone, upstream lost | none |

### macOS launcher chain (LaunchAgent -> ssh 127.0.0.1 -> run-relay.sh -> relay)
| State | Event | Next |
|---|---|---|
| not installed | install | loaded, running |
| running | relay exits | wrapper, ssh, launcher exit; launchd restarts after 10 s |
| running | bootout / SIGTERM | ssh stdin closes; wrapper stops relay |
| loaded | Remote Login off or key refused | ssh fails, restart loop with reason in log; self-exit: enable it |
| any | uninstall | not installed |

Linux: systemd --user (Restart=on-failure, 30 s). Windows: logon scheduled task, restarts 3 times at 1 min.

## Programs started by name (Windows)

A bare program name is looked up in the current directory first, so `port-owner.mjs` starts `powershell.exe` from `%SystemRoot%\System32\WindowsPowerShell\v1.0` (and on macOS `/usr/sbin/lsof`), `state.mjs` starts `whoami.exe` and `icacls.exe` from `%SystemRoot%\System32`, and `kitetab-ssh` starts `ssh.exe` from `%SystemRoot%\System32\OpenSSH`, else from the first absolute `PATH` directory that is not the current one and holds it. Not found: exit with the reason. The Windows logon task starts `conhost.exe` from `System32`.

Relay input: only JSON objects are messages, a command needs a string `method` and an object or absent `params`; anything else is ignored.

## Modules
| Module | Source | Provides | Uses |
|---|---|---|---|
| extension | extension/, native-host.mjs, bin/setup.mjs | CDP ws ports, endpoint file, popup-guard.js | chrome.debugger; state.mjs |
| relay | relay.mjs, state.mjs, port-owner.mjs | CDP ws ports, endpoint file format | Chrome DevToolsActivePort or `KITETAB_UPSTREAM_URL` |
| launchers | bin/ | mcp, agent-browser, ssh commands | relay: ws port, endpoint file (state.mjs) |
| service | deploy/ | install/uninstall per OS | relay: command line |

