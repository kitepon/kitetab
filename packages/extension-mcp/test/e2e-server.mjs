// Disposable, localhost-only target. Never run browser tests against an arbitrary user tab.
import http from "node:http";
import { WebSocketServer } from "ws";

const port = Number(process.env.KITETAB_MCP_TEST_PORT ?? 32247);
const server = http.createServer((req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (path === "/kitetab-mcp-e2e") {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><title>KiteTab MCP E2E</title><h1>KiteTab MCP E2E</h1>
      <p>Disposable local test page. No account or personal data.</p>
      <script>console.log('kitetab-mcp-e2e-ready');</script>`);
  } else if (path === "/ok") {
    res.setHeader("Content-Type", "text/plain");
    res.end("kitetab-mcp-e2e-response");
  } else if (path === "/fail") {
    res.writeHead(503).end("expected fixture failure");
  } else if (path === "/events") {
    res.writeHead(200, {"Content-Type":"text/event-stream", "Cache-Control":"no-cache"});
    res.write("data: kitetab-mcp-e2e-sse\n\n");
    req.on("close", () => res.end());
  } else res.writeHead(404).end();
});
const websocket = new WebSocketServer({server, path:"/ws"});
websocket.on("connection", socket => socket.on("message", data => socket.send(data.toString())));
server.listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}/kitetab-mcp-e2e`));
