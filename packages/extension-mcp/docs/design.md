# KiteTab MCP design

Developer-only Chrome operations for AI coding agents: a stdio MCP server, a persistent loopback Host, an unpacked Bridge extension and a narrow developer helper.

## 1. Function diagram

```mermaid
flowchart LR
  A[AI harness] --> T["MCP server: 30 tools"]
  T --> F1["Tabs: list, activate, open, close"]
  T --> F2["Pages: navigate, snapshot, interact, screenshot, reload"]
  T --> F3["DevTools: attach, console, network, evaluate"]
  T --> F4["Extensions: list, get, enable, uninstall"]
  T --> F5["Content settings: get, set"]
  T --> F6["Developer ops: load, reload, errors, remove"]
  T --> F7[Status]
  S[setup CLI] --> G1["setup / uninstall"]
  S --> G2[doctor]
  S --> G3["register / unregister harness"]
```

## 2. Data-flow diagram

```mermaid
flowchart LR
  H[Harness] <-->|stdio MCP| M["mcp: index + bridge client"]
  M <-->|"ws 127.0.0.1:32246, no Origin, mutual proof"| Host["mcp: Host"]
  Host <-->|"ws 127.0.0.1:32245, chrome-extension Origin, mutual proof"| B[bridge-extension]
  Host -->|"creates (0600 in 0700)"| KEY[("extension/private/host-key.json")]
  KEY --> M
  KEY -->|"runtime.getURL"| B
  B <-->|chrome.* APIs, CDP 1.3| C[(Chrome tabs and extensions)]
  M -->|"spawn: op, value, page token"| HP["dev-helper: OS helper"]
  HP -->|"macOS Accessibility / Windows UI Automation"| C
  HP <-->|"Unix socket 0600: {operation, value}"| SV["dev-helper: Linux supervisor"]
  SV <-->|"CDP pipe fd 3/4"| DC[(Linux development Chrome)]
  SV -->|"loadUnpacked extension/"| DC
  Setup[setup] -->|service definitions| OS[("launchd / systemd / Task Scheduler")]
  Setup -->|host.status, capabilities, reloadSelf| Host
  Setup -->|"read extension/ hashes and version"| B
  Setup -->|add entry, backup| CFG[(harness config)]
```

Redaction stays inside `bridge-extension`: network cookie/authorization/value fields and password input values never leave Chrome through `network_read`, `network_requests`, `websocket_messages`, `eventsource_messages`, `page_snapshot`. `network_response_body`, `console_read` and `runtime_evaluate` are not redacted.

## 3. Ports

| Port (entry) | Input -> output | State owner | Failure |
|---|---|---|---|
| stdio MCP (`bin/kitetab-mcp.js`) | 30 tools, zod-validated -> one `text` block of compact JSON. `page_screenshot` instead returns `[{type:"image",data,mimeType}, {type:"text",text:'{"tabId":n}'}]` (the image bytes Chrome captured, unchanged; no base64 in text; an empty capture is a tool error). A tool result over 8 MiB (see 4.2) becomes a tool error; the connection stays | none (mcp is stateless apart from its Host socket) | tool error |
| Host client `ws://127.0.0.1:32246` | handshake (4.1) with role `mcp-client`, then `{id,type:"request",method,params}` -> `{id,type:"response",ok,result\|error}` | Host: `pending` | non-loopback or any Origin: upgrade refused; anything but the handshake before it is complete: close 1008, nothing forwarded; client timeout 15 s (setup 17 s); connect timeout 5 s; socket closed with a request pending: fails at once with "KiteTab MCP Host connection lost; action completion unknown", never retried |
| Host Bridge `ws://127.0.0.1:32245` | handshake (4.1) with role `chrome-extension`, heartbeat 20 s, responses | Host: `bridges`, `bridgeSessions`, `lastSeenAt` | Origin not `chrome-extension://<32 a-p>`: refused; handshake not complete in 2 s, bad hello or bad proof: close 1008; reply timeout 15 s |
| `host.status` | -> `{host,connected,bridgeCount,ambiguousProfiles,bridgeSession,lastSeenAt}` | Host | answered in every Bridge count |
| Bridge RPC | `tabs.{list,activate,open,close}`, `page.{navigate,snapshot,interact,screenshot}`, `devtools.{attach,detach,consoleRead,networkRead,evaluate,reload}` (`consoleRead`, `network.requests`, `network.webSocket` and `network.eventSource` take the optional `after`, `limit`, see 4.2), `network.{requests,responseBody,webSocket,eventSource}`, `extensions.{list,get,capabilities,reloadSelf,preparePage,setEnabled,uninstall}`, `settings.{contentGet,contentSet}` | bridge-extension: `attached`, buffers | `ok:false` with message. `page.navigate` waits at most 5 s for the load (`waitUntilComplete` default true) and returns `loadState`: `complete`, `timeout` (not an error; the page may be partial) or `not-waited`. `page.interact press` takes Backspace, Tab, Enter, Escape, Space, PageUp, PageDown, End, Home, the four arrows, Insert, Delete, F1-F12 or one printable character, without modifiers; any other name fails before input. `page.snapshot` selectors are CSS that resolve to exactly one element. Page operations refuse incognito and non-http(s) tabs (`about:blank` allowed for open/close/navigate/snapshot). `devtools.*`, `network.*`, `tabs.activate` have no such check |
| OS helper (argv -> one JSON line) | `load <dir>` \| `reload\|errors\|remove <id>`, plus the page token (macOS, Windows) -> `{ok,operation,data\|error}` | none | non-zero exit or unparsable output: error. `helper.ts` sets no process timeout |
| Linux supervisor socket | one line `{operation,value}` -> one line result | supervisor: request queue (serial) | socket absent: helper starts the service, retries 150 x 200 ms. Each CDP call 15 s; no reply timeout after connect |
| setup CLI | `setup\|uninstall\|doctor\|register\|unregister [claude\|codex\|cursor\|grok]` -> one JSON | OS service definition; harness entry `kitetab-mcp` | `{ok:false,error}`, exit 1; never replaces or removes a foreign service, port owner or harness entry; `unregister` needs no build and backs up before removing; after a change is read back, only the newest 5 backups per harness in `stateDir/backups` are kept; on Windows, launchers of other versions (`stateDir/bin/host-launcher-<hash>.exe`) are deleted once the new task serves the ports, and all of them by `uninstall` (one still locked stays for the next run); restores the previous definition if service start fails |

## 4. State tables

### 4.1 Host <-> Bridge

**Host key.** 32 random bytes (hex) in `extension/private/host-key.json`: directory `0700`, file `0600` (Windows: inheritance removed, the user's SID only). The Host creates it at start when it is absent or unreadable as a key, and restricts the directory at every start. Node peers read the file, the Bridge reads it with `runtime.getURL`; no web page or other extension can (it is not web accessible). It is never sent, never on a command line, and is excluded from git and the npm package. Rotate: delete it and restart the Host.

Creating the key is safe against concurrent callers (Host starts, parallel tests): the key is written to a unique temporary file and published with a hard link, which never replaces an existing name. The temporary file is removed on every path.

| State of `host-key.json` | Event (`ensureKey`) | Next |
|---|---|---|
| absent | temporary file linked to the name | VALID; this caller's key |
| absent | link refused because another caller published first | VALID; return the winner's key, write nothing |
| VALID | any call | VALID; return it, never replaced |
| present but not a key | link refused | rename the temporary file over it: VALID. shortcut: two callers repairing a damaged file at once may each rename; the file stays one valid key and every peer reads it from disk at each handshake |
| any | rename refused (Windows, a concurrent repair) | the key now in the file if valid, else the error |
| absent, filesystem without hard links | link refused | rename, as for a damaged file |
| any | killed | a temporary file may remain in the private directory; the name holds a whole key or is unchanged |

**Handshake** (both ports; `proof` = hex HMAC-SHA256 with the key over `<side>\n<role>\n<peer nonce>\n<host nonce>`, compared in constant time):

Frames: at most 4096 bytes before the proof (else close 1009), 64 MiB after it (a full-page screenshot). The key is published as in the table above (never written in place), and the Bridge reads it with `cache: "no-store"`.

Upgrade from a Bridge older than this handshake: it is never accepted, so it cannot reload itself. `setup` then succeeds with a `note` asking to reload it once at `chrome://extensions` (or restart Chrome). On Linux the development Chrome's unit carries the Bridge's hash, so `setup` restarts it and no step is needed.

| Step | Message | Receiver check |
|---|---|---|
| 1 peer -> Host | `{type:"hello",role,protocol:2,nonce}` | `role` is the port's role, `nonce` is 32 hex |
| 2 Host -> peer | `{type:"challenge",nonce,proof}` (side `host`) | peer verifies before it sends anything else; wrong or missing: close. The Bridge dispatches no request, and the MCP side sends no method or argument, on a socket without this |
| 3 peer -> Host | `{type:"auth",proof}` (side `peer`) | Host verifies; only then does the socket count (Bridge) or may send requests (client) |

Side and role are inside the MAC, so a proof cannot be reflected or reused on the other port. The Host runs only while it holds both ports. A message that is not a JSON object is ignored at every receiver.

State = number of authenticated open Bridge sockets. Each authenticated socket gets a fresh random `bridgeSession`.

| State | Event | Next / effect |
|---|---|---|
| any | socket with bad Origin or non-loopback | unchanged; upgrade refused |
| any | unauthenticated socket: handshake not complete in 2 s, wrong hello, wrong proof, or another message | unchanged; close 1008 |
| any | invalid JSON or a non-object value, before or after the handshake | unchanged; ignored (timer still runs); pending requests untouched |
| None | valid proof | One; new session |
| One | valid proof from another socket | Several |
| Several | valid proof | Several |
| Several | close leaving exactly one | One; the survivor keeps its session |
| One | close | None |
| None | client request (not status) | None; error "extension is not connected" |
| One | client request | One; forwarded with new id, 15 s timer |
| Several | client request | Several; error "multiple Bridge profiles", nothing sent |
| any | `host.status` | unchanged; reply (`connected` only in One) |
| any | response from the socket that got the request | pending removed; reply to client |
| any | response from another socket or unknown id | ignored |
| any | owning Bridge closes with requests pending | each of its pending requests is removed and answered `ok:false` "Bridge connection lost; action completion unknown"; nothing is resent |
| any | client closes with requests pending | timer still fires; reply is dropped |
| any | Host exit | all sessions and pending lost (clients see their socket close); service manager restarts it (launchd KeepAlive; systemd `Restart=always` 2 s; Task: 3 retries, 1 min); restart -> None |
| start | port busy | process exits with error (then as above) |

Bridge side (the reconnect and self-exit half):

| State | Event | Next |
|---|---|---|
| Idle | worker start, `onStartup`, `onInstalled`, action click, 30 s alarm | Connecting |
| Connecting / Open | any of the above | unchanged (one socket only) |
| Connecting | open | Verifying; send hello |
| Verifying | valid Host challenge | Open; send auth; heartbeat 20 s |
| Verifying | wrong proof, any other message, or the key file cannot be read | close -> Idle (the 1.5 s retry reads the key again) |
| Connecting / Verifying / Open | close or error | Idle; retry in 1.5 s; the 30 s alarm covers a dead worker |
| Open | request | dispatch; respond on the same socket if still open |
| Open | `extensions.reloadSelf` | replies, then `runtime.reload()` after 200 ms -> worker start |
| any | worker restart | `attached` and all buffers empty; new socket; new `bridgeSession` |

MCP client socket:

| State | Event | Next / effect |
|---|---|---|
| None | call | Connecting (one shared attempt, 5 s) |
| Connecting | further call | waits for the same attempt |
| Connecting | open | Connecting; send hello |
| Connecting | valid Host challenge | Open; send auth, then the waiting calls |
| Connecting | error, close, wrong proof, or no key file | None; all waiting calls fail; the next call tries again |
| Connecting | 5 s pass | socket terminated -> None; all waiting calls fail |
| Open | close | None; calls pending at close fail at once with "KiteTab MCP Host connection lost; action completion unknown"; no automatic retry, the next call connects again |
| any | client close | None; pending calls fail |

### 4.2 Debugger attach per tab (`bridge-extension`, memory only)

"Attach triggers": `devtools.attach|evaluate|reload`, `page.navigate|snapshot|interact|screenshot`, `network.responseBody`.

| State | Event | Next / effect |
|---|---|---|
| Detached | attach trigger, attach succeeds | Attached; enable Runtime, Log, Network |
| Detached | attach trigger, tab `discarded` or `status` `unloaded` | Attaching: `tabs.reload` (the tab is not activated), wait up to 5 s for the load (a timeout is not fatal), then attach. A tab without a renderer never answers a domain enable. Concurrent triggers share it |
| Attached | a `Page.captureScreenshot` fails because the debugger was detached (Google Chrome detaches when the frame it draws loads a PDF viewer) | attach again, capture once more; a second failure is returned. Only captures; `Input.*` is never re-sent. A concurrent capture reuses the new attach |
| Detached | attach trigger, attach fails | Detached; error |
| Attached | a domain enable fails | stays Attached, error returned, enable not retried. Exit: `devtools.detach` |
| Attaching | further trigger | waits for the same attach; both get its result |
| Attached | attach trigger | Attached; no re-attach |
| Attached | debugger event | console: buffer (2000); Network: buffer (2000) and request index |
| Detached | debugger event | ignored |
| Attached | Chrome `tabs.onUpdated` `discarded: true` (some Chromium builds keep the attach across a discard) | Detached: the entry is dropped, then `debugger.detach` (error swallowed); buffers kept. The next attach trigger waits for that detach, then loads the tab |
| Attached | `devtools.detach` succeeds | Detached; buffers kept and still readable |
| Attached | `devtools.detach` throws | Attached; error |
| Detached | `devtools.detach` | Detached; success |
| Attached | Chrome `onDetach` (user cancels, etc.) | Detached; buffers kept |
| any | Chrome `tabs.onRemoved` (tab or window closed by anyone, `tabs.close` included) | removed from the attached set; console buffer, network buffer and request index deleted |
| any | `tabs.close` on an operable tab | detach (error swallowed), delete buffers, close tab |
| any | worker restart or extension reload | set and buffers empty; no reconciliation with Chrome's attach list |

Records live exactly as long as their tab (and the worker): `devtools.detach` keeps them, closing the tab deletes them.

Request index entries shorten a `data:` URL to its media type and length (`data:image/png;base64,... (1048576 chars)`, header capped at 128 characters), on the request and the response URL; other URLs are kept whole. The raw events returned by `network_read` are unchanged.

Retention: each tab keeps the latest 2,000 console entries and the latest 2,000 network events (HTTP, WebSocket and EventSource events share that buffer); older ones are evicted. The tool descriptions say so.

Reading in pieces (`console_read`, `network_requests`, `network_failures`, `websocket_messages`, `eventsource_messages`): without `after`/`limit` the reply is the whole array as long as it fits the reply budget (below) and its `gap` would be false. Otherwise, and whenever `after` and/or `limit` (1-2000) is passed, the reply is `{entries, next, gap}`: the records after the cursor, oldest first, at most `limit` and at most the budget. A cursor is `<workerEpoch>:<seq>`: the epoch is new each worker boot, `seq` increases over all records; a string of another form is rejected. `next` is passed back as `after`.

| `after` | Reply |
|---|---|
| none | from the oldest retained record; `gap` only if this stream of this tab lost a record newer than every record a lossless clear has removed (records returned by a clear are delivered, not lost) |
| this epoch | records with a larger `seq`; `gap` if this stream of this tab removed a record beyond `after` (2,000-ring, or a clear) |
| another epoch (worker restarted) | `gap: true` with the oldest records of the new worker |

The request index is not a ring: its only gap is the worker restart. A request gets a new `seq` (and moves to the end) when sent, answered and failed, so one read while in flight is returned again with its outcome. `console_read` rejects `clear: true` together with `after`/`limit`; when a `clear: true` reply had to be split, only the returned entries are removed, and calling it again returns the rest. For each tab, each of the console, WebSocket and EventSource streams keeps two marks that go with the tab: `lost` and `cleared`, each a highest `seq`. Without `after`, `gap` is `lost > cleared`; with `after`, `max(lost, cleared) > after`.

| Event | Mark for the stream (highest `seq` of its records named) |
|---|---|
| 2,000-ring eviction | `lost`: the evicted records |
| `console_read` `clear: true` | `cleared`: the returned records, which are the only ones removed |
| `network_read` `clear: true` that loses nothing of the stream: no record of it discarded unreturned and, with `limit`, no unreported eviction (`lost > cleared`) | `cleared`: all removed records (at least `lost`) |
| `network_read` `limit` + `clear: true` with a record of the stream older than the returned ones discarded, or with an unreported eviction (`lost > cleared`) | `lost`: all removed records, returned ones too, so that `gap` is true without `after` and for older cursors (never lowered; `cleared` unchanged) |

A later lossless clear moves `cleared` past `lost`. So a split `console_read` `clear: true` drain reports an eviction once, on the first page after it. The `network_read` reply is a raw array without `gap`, so only a full `network_read` `clear: true` (no `limit`) ends the report of an earlier WebSocket/EventSource eviction for reads without `after`: it brings `cleared` at least to `lost`, even when the ring has left no record of the stream (a reader holding an older cursor still sees it). A `clear: true` with `limit` never ends an unreported eviction, however many records it returns. Redaction applies to both reply forms.

Reply budget (protects the MCP connection: the official SDK closes it when one message passes 10 MiB). Sizes are UTF-8 bytes of the reply as it travels inside the JSON-RPC message, that is the compact JSON escaped once more as a string.

| Reply | Limit | Over the limit |
|---|---|---|
| `console_read`, `network_requests`, `network_failures`, `websocket_messages`, `eventsource_messages` (bridge-extension) | 4 MiB of entries | the page ends before the entry that does not fit; `next` continues from there, no entry is skipped. A page holds at least one entry |
| one entry alone over 4 MiB | 4 MiB | returned with `truncated: true` and its long strings cut to a head and `... (<n> chars)` (cut at 65536 characters), after redaction, on a copy; if still over, only the fields it has among `ts`, `startedAt`, `method`, `requestId`, `type`, `status`, `failed`, `canceled`, with `truncated: true`. A reply with a cut entry is never a bare array |
| `network_read` (bridge-extension) | 4 MiB | error naming the size and the way out (smaller `limit`, or the paged tools); nothing is cleared |
| `network_response_body` (bridge-extension) | 4 MiB | error naming the size; no partial body |
| every MCP tool result (mcp, last line of defence: `page_screenshot`, `runtime_evaluate`, others) | 8 MiB | tool error naming the size; the connection stays |

In Google Chrome 159 a discarded tab that was loaded again has no view (`tabs.get` width 0) until it is shown once: a capture is never answered, also after a navigation. `page.screenshot` and `page.interact` check the width after attaching and fail at once as below; the Bridge does not activate the tab. Other Chrome builds may keep the view, and then both work.

A background tab draws no frames on its own, and Chrome then holds wheel input until one comes and, in a headed Chrome, answers and drops clicks and keys sent to a document never painted. A screenshot (discarded) paints it, but on Chrome 161 one of an unchanged background tab takes about 0.5 s. `page.interact` therefore takes one before the input only when it cannot tell that the input will arrive without it, and takes up to five more while the input is unanswered. Chrome answers a wheel before the page has scrolled, so `scroll` takes one more screenshot after the answer and returns once the page has moved. The active tab does not change.

The Bridge keeps no painted state: it asks Chrome at every call, after the selector is resolved, so navigation, reload, discard, a worker restart and a reconnect have nothing to reset. The answer is "painted" only when all of these hold; anything else, a failed check included, is "not painted".

| Check | Applies to | Painted only when |
|---|---|---|
| frames of another process | `click`, `scroll` | `Target.setAutoAttach` (off, then on, flat, `waitForDebuggerOnStart:false` so a new frame is not paused) announces no `iframe` target; it is turned off again in a `finally`. Each call listens before its own "off", so two calls on one tab may interleave: an "on" by either is heard by both. A screenshot also refreshes the frame Chrome routes pointer input by: with such a frame, a click where the layout changed since the last screenshot can go to the frame that was there before. Keys follow focus, not a point |
| frame tree | all actions | every frame in `Page.getFrameTree` has `mimeType` `text/html`. An embedded PDF (in an `iframe`, `embed` or `object`, also in a shadow root or a same-origin frame) announces no target but is listed here, and a click on an element over it is lost without a screenshot |
| current top document (isolated world, asked last) | all actions | Paint Timing has its `first-paint` entry. A background screenshot creates the entry; a new document starts without it; a page restored from the back/forward cache keeps it |

A navigation of the top document that commits between the last check and the input sends the input to the new, unpainted document, which drops it. A frame of another process that appears or commits after the frame check has the same gap: a click into it is dropped. The screenshot-first order had the same gap between the screenshot's answer and the input, so no further guard is added.

| State (`page.interact`) | Event | Next / effect |
|---|---|---|
| Checking | tab width is 0, asked after attach and before the selector | error at once: "Chrome discarded this tab and it has not been shown since, so it cannot draw or take input: call tab_activate on it first"; page untouched. Exit: `tab_activate` |
| Checking | painted | Sending |
| Checking | not painted, or a check fails | Painting; request a frame |
| Checking | no answer comes (open JavaScript dialog, busy or hung page) | client timeout after 15 s. Exit: close the tab (`tab_close`) |
| Painting | first frame arrives | Sending |
| Painting | first frame fails or never comes | error or client timeout; no input sent. Exit: close the tab (`tab_close`) |
| Sending | input answered (`click`, `type`, `press`) | Done |
| Sending | input answered (`scroll`) | Settling; request a frame |
| Sending | 50 ms without an answer (at most 5 times) | request a frame |
| Sending | the input opens a JavaScript dialog | Chrome answers only when the dialog closes: client timeout after 15 s. Exit: close the tab (`tab_close`) |
| Settling | frame arrives, fails, or 1 s passes | Done; the input is not sent again |

### 4.3 Developer operation (`mcp`, one call)

Invariant: the Bridge session captured first (S) must equal the session at the end. Nothing is persisted; no retry.

| State | Event | Next |
|---|---|---|
| Start | `load`: path not a directory with `manifest.json` | Failed; nothing touched |
| Start | Linux and `bridgeCount == 0` | StartingChrome: start service, poll status 150 x 200 ms |
| Start / StartingChrome | exactly one Bridge | Captured(S) |
| Start / StartingChrome | None or Several | Failed |
| Captured | `load` | record extension inventory, then Prepare or Run |
| Captured | macOS/Windows | Prepare: `extensions.preparePage` (new focused `chrome://extensions/?kitetab=<token>` tab) |
| Captured | Linux | Run |
| Prepare | error, or no unique window | Failed |
| Prepare | session != S | Failed; helper not run |
| Prepare | session == S | Run |
| Run | helper error | Failed |
| Run | helper ok | Verify |
| Run | macOS: after the picker closed | the new card is looked for at most 1 s (a Chrome dialog or two new cards still fail); Verify, with the id if seen. The accessibility tree can lag behind the install, so `chrome.management` decides |
| Verify `reload`/`errors` | session == S / != S | Done / Failed |
| Verify `load` | an OS that always reports the id (`reportsLoadedId`: Linux, CDP) returned none; or any OS returned an already-present id | Failed |
| Verify `load` | within 20 x 100 ms: one new (or the reported) id, session == S, `installType=development` | Done (`verifiedLoaded`) |
| Verify `load` | several new ids (unreported), session changed, not development, or none in time | Failed |
| Verify `remove` | within 20 x 100 ms: session == S before and after list, id absent | Done (`verifiedRemoved`) |
| Verify `remove` | session changed, list invalid, or id still present | Failed |

- macOS/Windows `errors` treat the card's Errors or Warnings (エラー/警告) button as one entry to the view; `errors[]` carries errors and warnings (the view's entry buttons, whose names begin with `Error `, `Warning `, `エラー ` or `警告 `). A card with neither button returns `hasErrorsView:false`; a failed click, or a view with no entry text within the wait, is an error, never an empty list. `remove` takes the extension name from the card heading; without one nothing is clicked. The confirmation is searched only in Chrome's own dialog window, never in the extensions page.
- Failed after Run does not roll back: the extension may already be loaded, reloaded or removed; the message is the only signal.
- Exit: every path returns to the caller; the next call starts fresh. The helper with no process timeout is the one unbounded step.
- The prepared management tab is left open (success and failure). macOS/Windows calls are not serialized against each other; Linux is (supervisor queue).
- macOS helper restores the accessibility attribute it set and cancels a picker it opened.

### 4.4 Linux development Chrome (`kitetab-mcp-chrome.service`, supervisor)

| State | Event | Next / effect |
|---|---|---|
| Stopped | service start (setup, desktop launcher, helper on missing socket, MCP on `bridgeCount==0`) | Starting: spawn Chrome with dedicated profile and CDP pipe |
| Stopped | login | Stopped (unit is not enabled) |
| Starting | version ok, developer mode on, Bridge loaded, socket listening and chmod 0600 | Ready |
| Starting | no Chrome binary, CDP error/15 s silence, bad reply, pipe closed, Chrome exit, socket error | Failed: SIGTERM, SIGKILL after 5 s, exit 1; no socket advertised |
| Starting / Ready | SIGTERM or SIGINT | Stopping -> Stopped, exit 0 |
| Ready | request | queued; one at a time; reply on that connection; a failed request does not block the queue |
| Ready | user closes Chrome (exit 0) | Stopped; clients destroyed; no restart |
| Ready | Chrome crash or non-zero exit, or socket server error | Failed |
| Ready | CDP pipe closes while Chrome lives | stays Ready, every operation fails. Exit: close Chrome or stop the service |
| Failed | systemd `Restart=on-failure` 5 s | Starting |
| any | restart | stale socket removed before listen; Bridge reloaded from this checkout |

Persisted: unit files, desktop launcher, profile `~/.local/share/kitetab-mcp/chrome-profile` (user data; kept by uninstall). Socket `$XDG_RUNTIME_DIR/kitetab-mcp/chrome.sock` may remain as a stale file.

### 4.5 Environment variables

| Variable | Read by | Meaning |
|---|---|---|
| `KITETAB_MCP_HOST_PORT` | Host, MCP client | loopback client port (default 32246); the client never leaves 127.0.0.1. Setup and doctor use 32246, as the service definitions do |
| `KITETAB_MCP_CHROME_PORT` | Host | loopback Bridge port (default 32245; the Bridge extension connects to 32245) |
| `KITETAB_MCP_CHROME_BINARY`, `KITETAB_MCP_CHROME_PROFILE`, `KITETAB_MCP_CHROME_SOCKET`, `KITETAB_MCP_CHROME_ARGS` | Linux supervisor and helper | Chrome executable, profile directory, supervisor socket, extra Chrome flags |
| `KITETAB_MCP_LOAD_BRIDGE` | Linux supervisor | `0` skips loading the bundled Bridge (tests) |
| `KITETAB_MCP_HOST_BUILD`, `KITETAB_MCP_CHROME_BUILD` | service definitions only | build hash that makes setup restart a changed service; no code reads them |

### 4.6 Windows: programs and target page

- `pwsh.exe` is started by full path: `%ProgramFiles%\PowerShell\7`, else from `PATH`; `whoami.exe` and `icacls.exe` from `%SystemRoot%\System32`; harness CLIs are searched in `PATH` by Node, not by `where.exe`. `PATH` search takes only absolute entries (quotes stripped) and never the current directory or the package root (`scripts/lib/windows-programs.mjs`). A bare name would run a same-named file in the working directory.
- The helper requires the page token and acts only on the one Chrome window whose page (`Document`, `^chrome://extensions/`) or address bar (`Edit`, `^(chrome://)?extensions/`) value carries `kitetab=<token>`; none within 5 s, or several: error, nothing clicked. The window is chosen once, at start. A window merely titled "Extensions" is not chosen.
- `remove` notes the confirmation dialogs that exist, presses the card's Remove, and accepts only a new dialog (told apart by its UI Automation runtime id) whose whole title is `Remove "<name>"?` (straight or curly quotes) or `「<name>」を削除しますか？`, case-sensitively. An older dialog, or one for a longer name, is left alone; with no matching new dialog the call fails.

## 5. Modules

| Module | Source | Provides | Uses | Tests |
|---|---|---|---|---|
| `mcp` | `src/index.ts`, `bridge.ts`, `host.ts`, `auth.ts` (key and proof), `bin/kitetab-mcp.js` | stdio MCP; Host ports | `bridge-extension`: Bridge RPC; `dev-helper`: helper + OS adapter (`usesManagementTab`, `reportsLoadedId`, `startBrowser`) | mcp-contract, load, remove, host-origin, host-profiles, bridge, pack-smoke |
| `bridge-extension` | `extension/` | Bridge RPC | - | page-operations, page-input (real Chrome, Linux), prepare-page, redaction |
| `dev-helper` | `src/helper.ts`, `src/os/`, `helper/` | load/reload/errors/remove; OS adapter; Linux paths and service start | `bridge-extension`: `extension/` directory (Linux supervisor loads it) | linux-chrome, linux-startup, linux-socket-ownership, windows-helper, Swift build |
| `setup` | `scripts/` | setup/uninstall/doctor/register/unregister | `mcp`: Host client port through `dist/bridge.js`, `dist/host.js`, `dist/index.js`; `bridge-extension`: files (hash, version) and `capabilities`/`reloadSelf`; `dev-helper`: `dist/os/linux-paths.js`, Swift package, PowerShell script path | adapters, node-command, windows-host-launcher, backup-retention |

`test/shared-e2e.mjs` + `e2e-server.mjs` is the one live check across all four. `module.json` files under `docs/architecture/modules/` carry the same module table.

## 6. Adapter contracts

Shared files do not branch on the OS; OS files do not know about harnesses, and harness files do not know about OSes. `test/adapters.test.mjs` checks that every adapter fills the same contract.

| Adapter | Files | Contract |
|---|---|---|
| server OS | `src/os/{macos,windows,linux}.ts` | `name`, `reportsLoadedId`, `usesManagementTab`, `helper(operation, value, pageToken)`, `startBrowser` (`src/os/types.ts`) |
| setup OS | `scripts/os/{macos,windows,linux}.mjs` | `name`, `stateDir`, `exec`, `prepare`, `installService` (idempotent, rolls back on failure), `uninstallService`, `serviceStatus`, `developerOperations` |
| harness | `scripts/harness/{claude,codex,cursor,grok}.mjs` | `name`, `configFile`, `detect`, `read`, `add`, `remove(os)` (`docs/CLIENTS.md`) |

The helpers are not general shell or UI automation: only the four developer operations exist, and no arbitrary key, click, URL or script comes from MCP arguments. The extension permissions are `debugger`, `management`, `tabs`, `contentSettings` and `alarms`; the version is read from `package.json`.
