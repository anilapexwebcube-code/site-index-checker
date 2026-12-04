// Manual check against real websites:  node tests/blog-live.mjs [posts] site1 site2 …
// Prints what the Blog Checker engine finds (no Google checks; those need the browser).
import { findPosts, SOURCE_LABEL } from '../lib/blog.js';

const args = process.argv.slice(2);
// "3m" as the first argument reads every post of the last 3 months instead of a fixed number.
const months = /^\d+m$/.test(args[0] || '') ? parseInt(args.shift(), 10) : 0;
const count = /^\d+$/.test(args[0] || '') ? Number(args.shift()) : 1;
const sites = args.length ? args : ['wordpress.org/news', 'blog.google', 'css-tricks.com'];

for (const site of sites) {
  const host = site.replace(/^https?:\/\//, '').split('/')[0];
  const t0 = Date.now();
  const r = await findPosts(host, { count, months, signal: new AbortController().signal });
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\n=== ${host}  (${secs}s)  cms=${r.cms || '-'}  source=${SOURCE_LABEL[r.source] || '-'}  total=${r.totalPosts ?? '-'}${r.period ? `  in ${r.period}m=${r.inPeriod}${r.more ? '+' : ''}` : ''}${r.error ? `  ERROR=${r.error}: ${r.detail}` : ''}`);
  for (const p of r.posts) {
    console.log(`  ${p.date ? new Date(p.date).toISOString().slice(0, 10) : '????-??-??'}${p.dateKind === 'modified' ? '~' : ' '} | ${p.author || '(no author)'} | ${p.categories.join(', ') || '(no category)'}${p.noindex ? ' | NOINDEX' : ''}`);
    console.log(`      ${p.title}\n      ${p.url}`);
  }
}
