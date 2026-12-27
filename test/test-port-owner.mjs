// Self-check of port-owner.mjs with synthetic tables and programs, then live sockets: node test/test-port-owner.mjs
import assert from 'node:assert/strict';
import { createServer, connect } from 'node:net';
import { verifyListener, verifyPeer } from '../port-owner.mjs';

const ME = 1000, OTHER = 1001, PORT = 9222, FROM = 50000; // 9222 = 2406, 50000 = C350
const ANY6 = '0'.repeat(32), ONE6 = '00000000000000000000000001000000', MAPPED = '0000000000000000FFFF00000100007F';
const row = (local, uid, remote = '00000000:0000', state = '0A') =>
  `   0: ${local} ${remote} ${state} 00000000:00000000 00:00000000 00000000 ${uid} 0 1 1`;
const linux = (tcp, tcp6 = []) => ({
  platform: 'linux', getuid: () => ME,
  readFileSync: (path) => ['  sl  local_address', ...(path.endsWith('6') ? tcp6 : tcp)].join('\n'),
});
const listener = (tcp, tcp6) => verifyListener(PORT, linux(tcp, tcp6));

assert.equal(await listener([row('0100007F:2406', ME)]), 'ok');
assert.equal(await listener([row('7F000001:2406', ME)]), 'ok', 'big-endian');
assert.equal(await listener([row('00000000:2406', ME)]), 'ok');
assert.equal(await listener([], [row(MAPPED + ':2406', ME)]), 'ok');
assert.equal(await listener([], [row(ANY6 + ':2406', ME)]), 'ok');
assert.equal(await listener([row('0100007F:2406', OTHER)]), 'foreign');
assert.equal(await listener([row('00000000:2406', ME), row('0100007F:2406', OTHER)]), 'foreign', 'wildcard and specific');
// The most specific tier that has a listener decides.
assert.equal(await listener([row('0100007F:2406', ME)], [row(ANY6 + ':2406', OTHER)]), 'ok');
assert.equal(await listener([row('00000000:2406', ME)], [row(ANY6 + ':2406', OTHER)]), 'ok');
assert.equal(await listener([row('0100007F:2406', ME), row('00000000:2406', OTHER)]), 'ok');
assert.equal(await listener([row('0100007F:2406', ME)], [row(MAPPED + ':2406', OTHER)]), 'foreign', 'same tier');
assert.equal(await listener([], [row(ANY6 + ':2406', OTHER)]), 'foreign');
assert.equal(await listener([], [row(ANY6 + ':2406', ME), row(ANY6 + ':2406', OTHER)]), 'foreign');
assert.equal(await listener([], [row(ONE6 + ':2406', ME)]), 'not_listening', '::1 is never used');
assert.equal(await listener([row('0100007F:2406', ME)], [row(ONE6 + ':2406', OTHER)]), 'ok', '::1 cannot receive the connection');
assert.equal(await listener([row('0101A8C0:2406', ME), row('0100007F:2407', ME)]), 'not_listening');
assert.equal(await verifyListener(PORT, { platform: 'linux', getuid: () => ME, readFileSync: () => { throw new Error('denied'); } }), 'error');
assert.equal(await verifyListener(PORT, { platform: 'freebsd' }), 'error');

const accepted = (uid, remote = '0100007F:C350') => [row('0100007F:2406', uid, remote, '01')];
const ours = row('0100007F:C350', ME, '0100007F:2406', '01'); // the connecting end must not count
assert.equal(await verifyPeer(PORT, FROM, linux(accepted(ME))), 'ok');
assert.equal(await verifyPeer(PORT, FROM, linux([], [row(MAPPED + ':2406', ME, MAPPED + ':C350', '01')])), 'ok');
assert.equal(await verifyPeer(PORT, FROM, linux([ours, ...accepted(OTHER)])), 'foreign');
assert.equal(await verifyPeer(PORT, FROM, linux([ours, ...accepted(ME, '0100007F:C351')])), 'not_listening', 'another connection');
assert.equal(await verifyPeer(PORT, PORT, linux(accepted(ME))), 'foreign', 'connected to itself');
assert.equal(await verifyPeer(PORT, undefined, linux(accepted(ME))), 'foreign');

const calls = [];
const program = (platform, error, stdout) => ({
  platform, getuid: () => ME, execFile: (file, args, options, done) => { calls.push({ file, args, options }); done(error, stdout); },
});
const lsof = (stdout, error = null) => program('darwin', error, stdout);
assert.equal(await verifyListener(PORT, lsof('p1\nu1000\nf3\nn127.0.0.1:9222\n')), 'ok');
assert.equal(await verifyListener(PORT, lsof('p1\nu1000\nf3\nn*:9222\n')), 'ok');
assert.equal(await verifyListener(PORT, lsof('p1\nu1001\nf3\nn127.0.0.1:9222\n')), 'not_listening');
assert.equal(await verifyListener(PORT, lsof('', { code: 1 })), 'not_listening');
assert.equal(await verifyListener(PORT, lsof('', { code: 2 })), 'error');
assert.equal(await verifyListener(PORT, lsof('', { code: null, killed: true })), 'error', 'timeout');
assert.deepEqual(calls[0].args, ['-nP', '-a', '-u', '1000', '-i4TCP:9222', '-sTCP:LISTEN', '-F', 'un']);
assert.equal(calls[0].file, '/usr/sbin/lsof');
assert.equal(await verifyPeer(PORT, FROM, lsof('p1\nu1000\nf3\nn127.0.0.1:9222->127.0.0.1:50000\n')), 'ok');
assert.equal(await verifyPeer(PORT, FROM, lsof('p2\nu1000\nf3\nn127.0.0.1:50000->127.0.0.1:9222\n')), 'not_listening');

calls.length = 0;
for (const word of ['ok', 'foreign', 'not_listening']) assert.equal(await verifyListener(PORT, program('win32', null, word + '\r\n')), word);
assert.equal(await verifyListener(PORT, program('win32', { code: 1 }, '')), 'error');
assert.equal(await verifyListener(PORT, program('win32', null, 'noise')), 'error');
assert.ok(calls[0].file.endsWith('\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'));
assert.ok(calls[0].options.windowsHide && calls[0].options.timeout === 5000);
// An owner that cannot be read (Access Denied: ReturnValue is not 0) is printed as foreign.
assert.match(calls[0].args.at(-1), /\$owner\.ReturnValue -ne 0 .*'foreign'/);
// Listeners are read once, then narrowed tier by tier.
const listing = calls[0].args.at(-1);
assert.equal(listing.match(/Get-NetTCPConnection/g).length, 1);
assert.match(listing, /-in '127\.0\.0\.1','::ffff:127\.0\.0\.1'.*\n.*Count -eq 0.*-eq '0\.0\.0\.0'.*\n.*Count -eq 0.*-eq '::'/);
await verifyPeer(PORT, FROM, program('win32', null, 'ok'));
assert.match(calls.at(-1).args.at(-1), /-LocalPort 9222 -RemotePort 50000 -State Established/);

// Live, on this OS, with no stand-ins: our own listener and the connection it accepted.
const server = createServer().listen(0, '127.0.0.1');
await new Promise((r) => server.once('listening', r));
const { port } = server.address();
const taken = new Promise((r) => server.once('connection', r));
assert.equal(await verifyListener(port), 'ok');
const socket = connect(port, '127.0.0.1');
await new Promise((r) => socket.once('connect', r));
const peer = await taken;
assert.equal(await verifyPeer(port, socket.localPort), 'ok');
socket.destroy(); peer.destroy();
// An IPv6-only wildcard listener on the same number does not get in the way.
const wide = createServer();
const widened = await new Promise((r) => wide.once('error', () => r(false)).listen({ port, host: '::', ipv6Only: true }, () => r(true)));
if (widened) {
  assert.equal(await verifyListener(port), 'ok');
  await new Promise((r) => wide.close(r));
} else console.log('SKIP: no IPv6 wildcard listener on this machine');
await new Promise((r) => server.close(r));
assert.equal(await verifyListener(port), 'not_listening');
console.log('ALL PASS');
