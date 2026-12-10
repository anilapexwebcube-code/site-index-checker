// Builds the Chrome Web Store package: store/vefogix-studio-<version>.zip
//   node store/build.mjs
//
// The store build is the same extension without what the store does not allow:
//   - code between "@store-cut" and "@store-end" lines is left out (Google captcha auto-solve),
//   - lines ending in "// @store-line" are left out,
//   - "// @store-only <code>" lines become <code>,
//   - the "debugger" permission is removed from the manifest.
// Only the files the extension runs are packed (no tests, README, store/ or .git).

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const INCLUDE = ['manifest.json', 'background.js', 'privacy.html', 'blog', 'brokenlinks', 'content', 'dashboard', 'dofollow', 'icons', 'lib', 'popup', 'ui'];
const SKIP = /(^|\/)(\.|tests?\/)|\.(md|map|test\.m?js)$/i;
const TEXT = /\.(js|mjs|html|css|json|txt|svg)$/i;
const STORE_PERMS_REMOVED = ['debugger'];

function transform(text, file) {
  const crlf = text.includes('\r\n');
  const out = [];
  let cut = false;
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    if (line.includes('@store-cut')) {
      if (cut) throw new Error(`${file}: @store-cut inside a cut`);
      cut = true;
      continue;
    }
    if (line.includes('@store-end')) {
      if (!cut) throw new Error(`${file}: @store-end without @store-cut`);
      cut = false;
      continue;
    }
    if (cut || line.includes('// @store-line')) continue;
    const only = line.match(/^(\s*)\/\/ @store-only (.*)$/);
    out.push(only ? only[1] + only[2] : line);
  }
  if (cut) throw new Error(`${file}: @store-cut never ended`);
  const s = out.join('\n');
  return crlf ? s.replace(/\n/g, '\r\n') : s;
}

function walk(rel, files) {
  const abs = path.join(root, rel);
  if (fs.statSync(abs).isDirectory()) {
    for (const name of fs.readdirSync(abs).sort()) walk(`${rel}/${name}`, files);
  } else if (!SKIP.test(rel)) files.push(rel);
  return files;
}

const files = INCLUDE.flatMap((r) => walk(r, []));
const entries = [];
for (const rel of files) {
  let data = fs.readFileSync(path.join(root, rel));
  if (rel === 'manifest.json') {
    const m = JSON.parse(data.toString('utf8'));
    m.permissions = m.permissions.filter((p) => !STORE_PERMS_REMOVED.includes(p));
    data = Buffer.from(`${JSON.stringify(m, null, 2)}\n`);
  } else if (TEXT.test(rel)) {
    data = Buffer.from(transform(data.toString('utf8'), rel));
  }
  entries.push({ name: rel, data });
}

// Nothing of the auto-solve may be left in the package.
const FORBIDDEN = [/chrome\.debugger/, /@store-(cut|end|only|line)/, /recaptcha-anchor/, /\bBUSTER_/, /buster:\s*true/, /solveCaptcha/];
for (const e of entries) {
  if (!TEXT.test(e.name)) continue;
  const s = e.data.toString('utf8');
  for (const re of FORBIDDEN) if (re.test(s)) throw new Error(`${e.name} still has ${re}`);
}
const manifest = JSON.parse(entries.find((e) => e.name === 'manifest.json').data);
if (manifest.permissions.includes('debugger')) throw new Error('debugger permission left');

// ---------- zip (stored + deflate, no dependencies) ----------
const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const local = [];
const central = [];
let offset = 0;
const d = new Date();
const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
const dosDate = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
for (const e of entries) {
  const name = Buffer.from(e.name, 'utf8');
  const packed = zlib.deflateRawSync(e.data, { level: 9 });
  const useDeflate = packed.length < e.data.length;
  const body = useDeflate ? packed : e.data;
  const crc = crc32(e.data);
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(0x0800, 6);
  h.writeUInt16LE(useDeflate ? 8 : 0, 8);
  h.writeUInt16LE(dosTime, 10);
  h.writeUInt16LE(dosDate, 12);
  h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(body.length, 18);
  h.writeUInt32LE(e.data.length, 22);
  h.writeUInt16LE(name.length, 26);
  local.push(h, name, body);
  const c = Buffer.alloc(46);
  c.writeUInt32LE(0x02014b50, 0);
  c.writeUInt16LE(20, 4);
  c.writeUInt16LE(20, 6);
  c.writeUInt16LE(0x0800, 8);
  c.writeUInt16LE(useDeflate ? 8 : 0, 10);
  c.writeUInt16LE(dosTime, 12);
  c.writeUInt16LE(dosDate, 14);
  c.writeUInt32LE(crc, 16);
  c.writeUInt32LE(body.length, 20);
  c.writeUInt32LE(e.data.length, 24);
  c.writeUInt16LE(name.length, 28);
  c.writeUInt32LE(offset, 42);
  central.push(c, name);
  offset += 30 + name.length + body.length;
}
const cdir = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(entries.length, 8);
end.writeUInt16LE(entries.length, 10);
end.writeUInt32LE(cdir.length, 12);
end.writeUInt32LE(offset, 16);
const zip = Buffer.concat([...local, cdir, end]);
const out = path.join(root, 'store', `vefogix-studio-${manifest.version}.zip`);
fs.writeFileSync(out, zip);

// The unpacked store build too, to load in Chrome and test before uploading.
const dir = path.join(root, 'store', 'dist');
fs.rmSync(dir, { recursive: true, force: true });
for (const e of entries) {
  fs.mkdirSync(path.dirname(path.join(dir, e.name)), { recursive: true });
  fs.writeFileSync(path.join(dir, e.name), e.data);
}
const sha = createHash('sha256').update(zip).digest('hex').slice(0, 12);
console.log(`${path.relative(root, out)}  ${entries.length} files, ${(zip.length / 1024).toFixed(0)} KB, sha256 ${sha}`);
console.log(`Unpacked copy for testing: ${path.relative(root, dir)}`);
