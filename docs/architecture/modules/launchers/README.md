# launchers

`bin/`: the `kitetab` command (`relay`, `mcp`, `ab`) and the SSH helper. They reach the relay only through its WebSocket ports and the endpoint file (`state.mjs`); `mcp` puts its own loopback forwarder (`forwarder.mjs`) in between. Contract: [design.md](../../../design.md).
