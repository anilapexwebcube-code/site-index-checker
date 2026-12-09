// Manual check against real websites:
//   node tests/links-live.mjs crawl 40 example.com      (crawl up to 40 pages)
//   node tests/links-live.mjs pages https://site.com/post
//   node tests/links-live.mjs urls https://a.com/x https://b.com/y
import { createRun, CAT } from '../lib/links.js';

const [mode = 'crawl', ...rest] = process.argv.slice(2);
const max = /^\d+$/.test(rest[0] || '') ? Number(rest.shift()) : 30;
const t0 = Date.now();
const run = createRun({ mode, maxPages: max, manualRedirects: true, timeout: 15000 }, { onLog: (t) => console.log('·', t) });
await run.start(rest);
const by = {};
for (const t of run.targets.values()) if (t.result) (by[t.result.cat] ||= []).push(t);
console.log(`\n${run.pages.size} pages · ${run.links.length} links · ${run.targets.size} unique URLs · ${((Date.now() - t0) / 1000).toFixed(1)}s`);
for (const cat of Object.keys(CAT)) console.log(`  ${CAT[cat].label}: ${(by[cat] || []).length}`);
for (const cat of ['broken', 'soft', 'error', 'blocked', 'redirect']) {
  for (const t of (by[cat] || []).slice(0, cat === 'redirect' ? 6 : 40)) {
    const src = run.links.find((l) => l.url === t.url);
    console.log(`  [${cat}] ${t.result.code ?? '---'} ${t.url}\n        ${t.result.reason}${t.result.finalUrl !== t.url ? ` -> ${t.result.finalUrl}` : ''}${src ? `\n        on ${src.page} (${src.kind}, ${src.position}) "${src.text}"` : ''}`);
  }
}
