// A loopback stand-in for the relay inside one launcher process. The relay makes a new token at every start,
// so each connection reads the endpoint file again; the dependency only ever holds this process's own token.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { peekState } from '../state.mjs';

export async function forward(scope, stateFile) {
  const token = randomBytes(16).toString('hex');
  const bearer = Buffer.from(`Bearer ${token}`);
  const path = `/devtools/browser/${scope}`;
  let port;
  const server = createServer((req, res) => res.writeHead(404).end());
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const given = Buffer.from(req.headers.authorization ?? '');
    if (req.headers.origin || ![`127.0.0.1:${port}`, `localhost:${port}`].includes(req.headers.host) || req.url !== path
      || given.length !== bearer.length || !timingSafeEqual(given, bearer)) return void socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    const state = peekState(stateFile);
    if (!state) return void socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    const relay = new URL(state.url);
    const up = connect(Number(relay.port), '127.0.0.1', () => {
      const lines = [`GET ${path} HTTP/1.1`, `Host: ${relay.host}`, `Authorization: Bearer ${state.token}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (!/^(host|authorization)$/i.test(req.rawHeaders[i])) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      up.write(`${lines.join('\r\n')}\r\n\r\n`);
      up.write(head);
      socket.pipe(up).pipe(socket);
    });
    up.on('error', () => socket.destroy());
    up.on('close', () => socket.destroy());
    socket.on('close', () => up.destroy());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
  server.unref(); // stdio ending still ends the launcher
  return { url: `ws://127.0.0.1:${port}${path}`, token, server };
}
