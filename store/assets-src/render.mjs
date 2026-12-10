// Renders the store images to store/assets/ with headless Chrome.
//   1. Serve the extension folder on http://localhost:4189 (python -m http.server 4189)
//   2. node store/assets-src/render.mjs
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, '..', 'assets');
fs.mkdirSync(out, { recursive: true });
const CHROME = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
].find((p) => fs.existsSync(p));
if (!CHROME) throw new Error('Chrome not found');

const ORIGIN = process.env.ORIGIN || 'http://localhost:4189';
const IMAGES = [
  ['1', 1280, 800, 'screenshot-1-broken-links.png'],
  ['2', 1280, 800, 'screenshot-2-suggestions.png'],
  ['3', 1280, 800, 'screenshot-3-tools.png'],
  ['4', 1280, 800, 'screenshot-4-privacy.png'],
  ['small', 440, 280, 'promo-small-440x280.png'],
  ['marquee', 1400, 560, 'promo-marquee-1400x560.png'],
];

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'vefogix-shots-'));
for (const [n, w, h, file] of IMAGES) {
  const target = path.join(out, file);
  execFileSync(CHROME, [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${profile}`, `--window-size=${w},${h}`, '--force-device-scale-factor=1',
    '--virtual-time-budget=8000', `--screenshot=${target}`, `${ORIGIN}/store/assets-src/shot.html?n=${n}`,
  ], { stdio: 'ignore' });
  const png = fs.readFileSync(target);
  const size = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
  console.log(`${file}  ${size}${size === `${w}x${h}` ? '' : `  (expected ${w}x${h}!)`}`);
}
fs.rmSync(profile, { recursive: true, force: true });
