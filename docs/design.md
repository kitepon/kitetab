# Design
## Function diagram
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
    R --> PG[popup-guard.js in AI pages]
    R --> PO["port-owner.mjs: whose socket is on Chrome's port"]
    R --> C[Chrome]
    INS["deploy/{linux,macos,windows}: install, uninstall"] -->|service definition| R
  end
  SSH["bin/kitetab-ssh.mjs"] -->|ssh, stdio| MCPB
  SSH --> ABB
```

## Data flow
```mermaid
graph LR
  CL[CDP client] -->|"ws /devtools/browser/SCOPE + Bearer"| R[relay]
  R -->|"port, before connecting and once open"| PO[port-owner.mjs]
  PO -->|"/proc/net, lsof, PowerShell"| OS[(OS socket owners)]
  R -->|"one ws, one private browser session per client"| C[Chrome]
  C -->|events| R -->|own-scope events only| CL
  R -->|"url + token + proofKey (new at every start) + version (0600)"| F[("~/.config/kitetab/endpoint")]
  F --> CL
  MCPC[chrome-devtools-mcp] -->|"ws + per-process token"| FW["mcp.mjs forwarder"]
  FW -->|"ws + the token now in the file"| R
  F --> FW
  ABX[agent-browser close] -->|"ws .../SCOPE/close"| R
```

## Ports
| Entry | Input -> output | State owner | Failure |
|---|---|---|---|
| `bin/kitetab.mjs relay\|mcp\|ab [args]` (the `kitetab` command) | dispatches to relay.mjs, mcp.mjs, agent-browser.mjs; `relay` without `--user-data-dir` adds `KITETAB_CHROME_DIR`, else the OS default Chrome directory (Linux `${XDG_CONFIG_HOME:-~/.config}/google-chrome`, macOS `~/Library/Application Support/Google/Chrome`, Windows `%LOCALAPPDATA%\Google\Chrome\User Data`) | none | unknown command: usage, exit 64; other OS without a directory: exit 64 |
| `relay.mjs --user-data-dir DIR [--port 9223] [--state-file P]` | CDP clients -> Chrome | relay process (tabs, sessions, upstream) | listen failure: exit 1, endpoint file untouched |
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
| `KITETAB_SCOPE` | `ab` only (and `kitetab-ssh ... ab`) | tab scope name; MCP registrations use `--scope` |
| `KITETAB_REMOTE_NODE`, `KITETAB_REMOTE_DIR` | `kitetab-ssh` | Node command and repository directory on the remote host |

The `/shutdown` entry has an external consumer: KiteRecall. It shares a 0.1.3 or newer relay without stopping it, and calls `/shutdown` only to retire an older relay or the private relay of an earlier KiteRecall preview.

## State tables
### Upstream connection
| State | Event | Next |
|---|---|---|
| none | client upgrade, DevToolsActivePort readable, port 1-65535 | verifying the listener |
| none | client upgrade, file missing/unreadable/incomplete | none, client closed 1011 |
| verifying the listener | `ok` | connecting (Chrome shows Allow) |
| verifying the listener or the peer | `not_listening` or `foreign` | none; clients closed 1011 `upstream error: connect ECONNREFUSED 127.0.0.1:port` |
| verifying the listener or the peer | `error` | none; clients closed 1011 `upstream error: cannot verify listener owner on 127.0.0.1:port` |
| verifying or connecting | further client, same port file | same attempt (same prompt) |
| verifying or connecting | further client, changed port file | old attempt dropped (a running check is killed), new attempt |
| connecting | ws open | verifying the peer; nothing is sent or read yet |
| verifying the peer | `ok` | open |
| verifying/connecting/open | error, close, Block | none; clients closed; ownership maps cleared; no retry |
| any | relay restart | none; new token (every earlier token is refused); old tabs stay open, unowned |
| any | shutdown request | relay exits 0; clients closed 1001; tabs stay open, unowned |

Nothing about a failed check is remembered: the next client upgrade reads the file and checks again.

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
| relay | relay.mjs, state.mjs, port-owner.mjs, popup-guard.js | CDP ws ports, endpoint file format | Chrome DevToolsActivePort |
| launchers | bin/ | mcp, agent-browser, ssh commands | relay: ws port, endpoint file (state.mjs) |
| service | deploy/ | install/uninstall per OS | relay: command line |

