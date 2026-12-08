// Logic tests for lib/core.js against the HTML fixtures.
// Run:  npm i --no-save jsdom  &&  node tests/core.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const { JSDOM } = createRequire(import.meta.url)('jsdom');

vm.runInThisContext(fs.readFileSync(path.join(here, '../../dofollow/core.js'), 'utf8'));
const { DFNF } = globalThis;
const parse = (file, url) => DFNF.collect(new JSDOM(fs.readFileSync(path.join(here, 'fixtures', file), 'utf8')).window.document, url);

// --- rel / robots parsing
assert.deepEqual(DFNF.relFlags('NoFollow noopener'), { nofollow: true, sponsored: false, ugc: false });
assert.deepEqual(DFNF.relFlags('ugc,sponsored'), { nofollow: false, sponsored: true, ugc: true });
assert.deepEqual(DFNF.relFlags('nofollowed'), { nofollow: false, sponsored: false, ugc: false });
assert.deepEqual(DFNF.robotsFlags('NONE'), { nofollow: true, noindex: true });
assert.deepEqual(DFNF.xRobotsFlags('noindex, nofollow'), { nofollow: true, noindex: true });
assert.deepEqual(DFNF.xRobotsFlags('bingbot: nofollow'), { nofollow: false, noindex: false });
assert.deepEqual(DFNF.xRobotsFlags('googlebot: nofollow, otherbot: noindex'), { nofollow: true, noindex: false });
assert.deepEqual(DFNF.xRobotsFlags('max-snippet: -1, nofollow'), { nofollow: true, noindex: false });

// --- target parsing / matching
assert.deepEqual(DFNF.parseTarget('https://WWW.Target.com/'), { host: 'target.com', path: '' });
assert.deepEqual(DFNF.parseTarget('target.com/page/'), { host: 'target.com', path: '/page' });
assert.equal(DFNF.parseTarget('not a domain'), null);
const t = DFNF.parseTarget('target.com');
assert.equal(DFNF.matchTarget('https://target.com.evil.org/', t), 0);
assert.equal(DFNF.matchTarget('https://nottarget.com/', t), 0);
assert.equal(DFNF.matchTarget('http://shop.target.com/x', t), 2);
assert.equal(DFNF.matchTarget('https://target.com/other', DFNF.parseTarget('target.com/page')), 1);
assert.equal(DFNF.matchTarget('https://www.target.com/page/?utm=1', DFNF.parseTarget('target.com/page')), 2);

// --- mixed fixture
const mixed = parse('links.html', 'https://publisher.test/blog/post');
const hits = mixed.links.filter((l) => DFNF.matchTarget(l.href, t));
assert.deepEqual(
  hits.map((l) => [l.text, DFNF.isFollow(l, mixed.page.nofollow), DFNF.relLabel(l)]),
  [
    ['Plain dofollow', true, ''],
    ['Dofollow with noopener', true, ''],
    ['Nofollow uppercase', false, 'nofollow'],
    ['Sponsored subdomain', false, 'sponsored'],
    ['UGC comma separated', false, 'nofollow ugc'],
    ['Logo alt', true, ''],
  ],
);
assert.equal(hits[2].href, 'https://target.com/a'); // protocol-relative resolved
assert.equal(hits[5].image, true);
assert.ok(!mixed.links.some((l) => /commented|noscript/.test(l.href)), 'comments and <noscript> are ignored');
assert.ok(mixed.links.some((l) => l.href === 'https://publisher.test/internal'), '<base href> is honoured');
assert.ok(!mixed.links.some((l) => /^(mailto|javascript)/.test(l.href)));

// --- page-level nofollow
const pn = parse('page-nofollow.html', 'https://publisher.test/x');
assert.equal(pn.page.nofollow, true);
assert.equal(pn.page.noindex, true);
assert.equal(DFNF.isFollow(pn.links[0], pn.page.nofollow), false);

console.log('core tests passed');
