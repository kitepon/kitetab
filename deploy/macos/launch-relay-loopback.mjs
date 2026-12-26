// LaunchAgent entry: holds an ssh session to this Mac open. Closing its stdin stops the relay.
import { spawn } from 'node:child_process';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';

const ssh = spawn('/usr/bin/ssh', [
  '-F', 'none', // the user's ssh config must not redirect or multiplex this connection
  '-T', '-l', userInfo().username,
  '-i', join(homedir(), '.ssh', 'kitetab-loopback'),
  '-o', 'IdentitiesOnly=yes',
  '-o', 'BatchMode=yes',
  '-o', 'ClearAllForwardings=yes',
  '-o', 'StrictHostKeyChecking=accept-new',
  '-o', `UserKnownHostsFile="${join(homedir(), '.config', 'kitetab', 'known_hosts')}"`,
  '-o', 'ServerAliveInterval=30',
  '-o', 'ServerAliveCountMax=3',
  '127.0.0.1',
], { stdio: ['pipe', 'inherit', 'inherit'] });

const stop = () => { ssh.stdin.end(); ssh.kill('SIGTERM'); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
ssh.on('exit', (code) => process.exit(code ?? 1));
