#!/usr/bin/env node
// The Chrome Web Store upload: only the listed files, the manifest without its development "key".
// usage: node scripts/pack-extension.mjs [OUT.zip]
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

export const FILES = [
  'manifest.json', 'service-worker.js', 'connection.machine.json', 'debugger.machine.json', 'tab.machine.json', 'bridge.js', 'chunk.js', 'indicator.js', 'popup.html', 'popup.js', 'popup-guard.js',
  'icons/icon-16.png', 'icons/icon-32.png', 'icons/icon-48.png', 'icons/icon-128.png',
];
const source = fileURLToPath(new URL('../extension', import.meta.url));

function contents(name) {
  const data = readFileSync(resolve(source, name));
  if (name !== 'manifest.json') return data;
  const { key, ...manifest } = JSON.parse(data);
  return Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
}

// A plain ZIP with a fixed date, so the same sources give the same hash.
export function pack() {
  const unlisted = readdirSync(source, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    .map((e) => relative(source, resolve(e.parentPath, e.name)).split(sep).join('/')).filter((name) => !FILES.includes(name));
  if (unlisted.length) throw new Error(`not in the pack allowlist: ${unlisted.join(', ')}`);
  const locals = [], central = [];
  let offset = 0;
  for (const name of FILES) {
    const raw = contents(name);
    const data = deflateRawSync(raw, { level: 9 });
    const head = Buffer.alloc(26); // version, flags, method, time, date, crc, sizes, name length, extra length
    head.writeUInt16LE(20, 0);
    head.writeUInt16LE(8, 4);
    head.writeUInt16LE(0x21, 8); // 1980-01-01
    head.writeUInt32LE(crc32(raw), 10);
    head.writeUInt32LE(data.length, 14);
    head.writeUInt32LE(raw.length, 18);
    head.writeUInt16LE(Buffer.byteLength(name), 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), head, Buffer.from(name), data]);
    const entry = Buffer.alloc(46);
    entry.write('PK\x01\x02');
    entry.writeUInt16LE(20, 4);
    head.copy(entry, 6);
    entry.writeUInt32LE(offset, 42);
    locals.push(local);
    central.push(entry, Buffer.from(name));
    offset += local.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06');
  end.writeUInt16LE(FILES.length, 8);
  end.writeUInt16LE(FILES.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { version } = JSON.parse(readFileSync(resolve(source, 'manifest.json')));
  const out = resolve(process.argv[2] ?? fileURLToPath(new URL(`../dist/kitetab-${version}.zip`, import.meta.url)));
  const zip = pack();
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, zip);
  console.log(`${out}\nsha256 ${createHash('sha256').update(zip).digest('hex')}`);
}
