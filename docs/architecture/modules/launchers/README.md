# launchers

`bin/`: the `kitetab` command (`relay`, `mcp`, `ab`) and the SSH helper. They reach the relay only through its WebSocket ports and the endpoint file (`state.mjs`); `mcp` puts its own loopback forwarder (`forwarder.mjs`) in between. `kitetab relay` adds the default Chrome user data directory unless `--user-data-dir` is given or `KITETAB_UPSTREAM_URL` is set, and `--port` from `KITETAB_PORT` when argv has none. Contract: [design.md](../../../design.md).
