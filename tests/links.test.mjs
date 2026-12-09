// Broken Link Checker engine against a fake web (no network).  node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { createChecker, createRun, extractLinks, parseRobotsRules, robotsAllows, urlKey } from '../lib/links.js';

const html = (title, body = '') => `<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`;

/** A tiny fake internet: url -> { status, body, type, location, headers } */
function fakeWeb(routes) {
  return async (url, init = {}) => {
    if (init.signal?.aborted) throw new DOMException('aborted', 'AbortError');
    const u = new URL(url);
    // DNS over HTTPS
    if (u.hostname === 'cloudflare-dns.com' || u.hostname === 'dns.google') {
      const name = u.searchParams.get('name');
      const known = Object.keys(routes).some((k) => new URL(k).hostname === name);
      const dead = name.includes('dead-') || name.includes('expired-');
      return new Response(JSON.stringify(dead ? { Status: 3 } : { Status: 0, Answer: known ? [{ type: 1, data: '1.2.3.4' }] : [{ type: 1, data: '1.2.3.4' }] }), { headers: { 'content-type': 'application/dns-json' } });
    }
    if (u.hostname === 'rdap.org') {
      const d = decodeURIComponent(u.pathname.split('/').pop());
      if (d.startsWith('dead-')) return new Response('not found', { status: 404 });
      return new Response(JSON.stringify({ status: ['client hold', 'redemption period'], events: [{ eventAction: 'expiration', eventDate: '2026-10-01' }] }), { headers: { 'content-type': 'application/rdap+json' } });
    }
    const r = routes[u.href] ?? routes[u.href.replace(/\/$/, '')];
    if (!r) {
      if (u.hostname.startsWith('dead-') || u.hostname.startsWith('expired-')) throw new TypeError('fetch failed');
      return new Response(html('Not Found'), { status: 404, headers: { 'content-type': 'text/html' } });
    }
    if (r.throw) throw new TypeError('fetch failed');
    const headers = { 'content-type': r.type || 'text/html; charset=utf-8', ...(r.headers || {}) };
    if (r.location) headers.location = r.location;
    return new Response(r.body ?? '', { status: r.status || 200, headers });
  };
}

test('extractLinks: kinds, anchor text, rel, position, dedupe', () => {
  const page = `<!doctype html><html><head><title>Home | Site</title>
    <link rel="stylesheet" href="/s.css"><link rel="canonical" href="https://site.test/"><script src="/app.js"></script>
    <meta name="robots" content="index, follow"></head><body>
    <header><a href="/">Logo</a></header>
    <nav class="main-navigation"><a href="/about">About us</a></nav>
    <main><p>Read <a href="https://ext.test/post?x=1#part" rel="nofollow sponsored">this &amp; that</a>.</p>
    <a href="/about">About again</a>
    <a href="/img"><img src="/pic.jpg" alt="A picture"></a>
    <img src="data:image/gif;base64,AAA" data-src="/lazy.png" srcset="/a.png 1x, /b.png 2x">
    <a href="mailto:me@site.test">mail</a><a href="javascript:void(0)">js</a><a href="#missing">jump</a>
    <iframe src="https://video.test/embed/1"></iframe><video src="/v.mp4" poster="/poster.jpg"></video>
    <script>var x = '<a href="/not-a-link">';</script><!-- <a href="/commented">x</a> --></main>
    <footer><a href="/privacy">Privacy</a></footer></body></html>`;
  const d = extractLinks(page, 'https://site.test/');
  const by = (url, kind = 'link') => d.links.find((l) => l.url === url && l.kind === kind);
  assert.equal(d.title, 'Home | Site');
  assert.equal(by('https://site.test/', 'link').position, 'header');
  assert.equal(by('https://site.test/about').position, 'nav');
  assert.equal(by('https://site.test/about').n, 2);
  const ext = by('https://ext.test/post?x=1');
  assert.equal(ext.text, 'this & that');
  assert.equal(ext.fragment, 'part');
  assert.ok(ext.nofollow);
  assert.equal(ext.position, 'content');
  assert.equal(by('https://site.test/img').text, '[image] A picture');
  assert.ok(by('https://site.test/pic.jpg', 'image'));
  assert.ok(by('https://site.test/lazy.png', 'image'));
  assert.ok(by('https://site.test/b.png', 'image'));
  assert.ok(by('https://site.test/s.css', 'css'));
  assert.ok(by('https://site.test/app.js', 'js'));
  assert.ok(by('https://video.test/embed/1', 'iframe'));
  assert.ok(by('https://site.test/v.mp4', 'media'));
  assert.ok(by('https://site.test/poster.jpg', 'image'));
  assert.equal(by('https://site.test/privacy').position, 'footer');
  assert.ok(!d.links.some((l) => /not-a-link|commented/.test(l.url)));
  assert.equal(d.skipped, 2);
  assert.ok(d.links.some((l) => l.self && l.fragment === 'missing'));
});

test('robots.txt rules', () => {
  const { rules, sitemaps } = parseRobotsRules('User-agent: Googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /private/\nAllow: /private/open\nDisallow: /*.pdf$\nSitemap: https://site.test/sm.xml');
  assert.deepEqual(sitemaps, ['https://site.test/sm.xml']);
  assert.ok(robotsAllows(rules, 'https://site.test/blog/'));
  assert.ok(!robotsAllows(rules, 'https://site.test/private/x'));
  assert.ok(robotsAllows(rules, 'https://site.test/private/open'));
  assert.ok(!robotsAllows(rules, 'https://site.test/file.pdf'));
  assert.ok(robotsAllows(rules, 'https://site.test/file.pdf?x=1'));
});

test('checker: every kind of answer', async () => {
  const web = fakeWeb({
    'https://ok.test/': { body: html('Welcome') },
    'https://ok.test/gone': { status: 410, body: html('Gone') },
    'https://ok.test/err': { status: 500, body: html('Oops') },
    'https://ok.test/old': { status: 301, location: '/new' },
    'https://ok.test/new': { body: html('New page') },
    'https://ok.test/a': { status: 302, location: '/b' },
    'https://ok.test/b': { status: 301, location: '/a' },
    'https://ok.test/deleted-post': { status: 301, location: 'https://ok.test/' },
    'https://ok.test/soft': { body: html('Page not found – OK Site') },
    'https://ok.test/article': { body: html('How we fixed 404 errors on our blog') },
    'https://cf.test/': { status: 403, body: html('Just a moment...', 'cf-browser-verification'), headers: { 'cf-mitigated': 'challenge' } },
    'https://li.test/': { status: 401, body: '' },
    'https://parked.test/': { body: html('parked.test', 'This domain is for sale! Make an offer on this domain.') },
    'https://moved.test/': { status: 302, location: 'https://www.sedo.com/search/details/?domain=moved.test' },
    'https://www.sedo.com/search/details/?domain=moved.test': { body: html('Sedo') },
    'https://ok.test/image.png': { type: 'image/png', body: 'PNG' },
  });
  const c = createChecker({ fetch: web, manualRedirects: true, timeout: 3000 });
  const r = async (url, kind) => c.check(url, kind);

  assert.equal((await r('https://ok.test/')).cat, 'ok');
  assert.deepEqual([(await r('https://ok.test/gone')).cat, (await r('https://ok.test/gone')).code], ['broken', 410]);
  assert.equal((await r('https://ok.test/err')).cat, 'broken');
  const red = await r('https://ok.test/old');
  assert.equal(red.cat, 'redirect');
  assert.equal(red.finalUrl, 'https://ok.test/new');
  assert.deepEqual(red.chain.map((x) => x.code), [301]);
  assert.match((await r('https://ok.test/a')).reason, /loop/i);
  assert.match((await r('https://ok.test/deleted-post')).reason, /homepage/);
  assert.equal((await r('https://ok.test/deleted-post')).cat, 'soft');
  assert.equal((await r('https://ok.test/soft')).cat, 'soft');
  assert.equal((await r('https://ok.test/article')).cat, 'ok');
  assert.equal((await r('https://cf.test/')).cat, 'blocked');
  assert.equal((await r('https://li.test/')).cat, 'blocked');
  assert.equal((await r('https://parked.test/')).cat, 'soft');
  assert.match((await r('https://moved.test/')).reason, /sedo\.com/);
  assert.equal((await r('https://ok.test/image.png', 'image')).cat, 'ok');
  assert.equal((await r('https://ok.test/nothing-here')).code, 404);

  const dead = await r('https://dead-site.test/page');
  assert.equal(dead.cat, 'broken');
  assert.ok(dead.dead && dead.available);
  assert.match(dead.reason, /may be available/);
  const expired = await r('https://expired-site.test/');
  assert.equal(expired.available, false);
  assert.match(expired.reason, /expired/i);
});

test('crawl: follows internal links, checks the rest once, respects robots and limits', async () => {
  const web = fakeWeb({
    'https://site.test/robots.txt': { type: 'text/plain', body: 'User-agent: *\nDisallow: /secret/\nSitemap: https://site.test/sitemap.xml' },
    'https://site.test/sitemap.xml': { type: 'application/xml', body: '<urlset><url><loc>https://site.test/from-sitemap</loc></url></urlset>' },
    'https://site.test/': { body: html('Home', '<a href="/a">A</a><a href="/b">B</a><a href="/secret/x">S</a><a href="https://ext.test/ok">ok</a><a href="https://ext.test/missing">gone</a><img src="/logo.png">') },
    'https://site.test/a': { body: html('A', '<a href="/">home</a><a href="/c#part">C</a><a href="https://ext.test/missing">gone again</a>') },
    'https://site.test/b': { status: 404, body: html('Not found') },
    'https://site.test/c': { body: html('C', '<h2 id="other">x</h2>') },
    'https://site.test/from-sitemap': { body: html('From sitemap', '<a href="/old">old</a>') },
    'https://site.test/old': { status: 301, location: '/a' },
    'https://site.test/logo.png': { type: 'image/png', body: 'x' },
    'https://ext.test/ok': { body: html('External') },
  });
  let calls = 0;
  const counted = (url, init) => {
    if (url.includes('ext.test/missing')) calls++;
    return web(url, init);
  };
  const run = createRun({ mode: 'crawl', maxPages: 50, fragments: true, fetch: counted, manualRedirects: true, timeout: 3000 });
  await run.start(['site.test']);
  const t = (u) => run.targets.get(urlKey(u))?.result;
  assert.equal(t('https://site.test/a').cat, 'ok');
  assert.equal(t('https://site.test/b').cat, 'broken');
  assert.equal(t('https://ext.test/missing').cat, 'broken');
  assert.equal(calls, 1, 'a URL linked twice is checked once');
  assert.equal(t('https://site.test/old').cat, 'redirect');
  assert.ok(run.pages.has(urlKey('https://site.test/from-sitemap')), 'sitemap pages are crawled');
  assert.ok(!run.pages.has(urlKey('https://site.test/secret/x')), 'robots.txt is respected');
  assert.equal(run.links.filter((l) => l.url === 'https://ext.test/missing').length, 2);
  assert.ok(run.links.find((l) => l.url === 'https://site.test/c' && l.fragment === 'part').badFragment);
  assert.equal(t('https://site.test/logo.png').cat, 'ok');

  const small = createRun({ mode: 'crawl', maxPages: 2, sitemap: false, fetch: web, manualRedirects: true });
  await small.start(['https://site.test/']);
  assert.equal(small.pages.size, 2, JSON.stringify([...small.pages.values()].map((p) => [p.url, p.from])));
  assert.ok(small.targets.get(urlKey('https://site.test/b')).result, 'links past the page limit are still checked');
});

test('pages and URL modes', async () => {
  const web = fakeWeb({
    'https://p.test/post': { body: html('Post', '<a href="https://ext.test/x">x</a><a href="/self">self</a>') },
    'https://p.test/self': { body: html('Self') },
  });
  const run = createRun({ mode: 'pages', scope: 'external', fetch: web, manualRedirects: true });
  await run.start(['https://p.test/post']);
  assert.deepEqual(run.links.map((l) => l.url), ['https://ext.test/x']);
  assert.equal(run.targets.get(urlKey('https://ext.test/x')).result.cat, 'broken');

  const urls = createRun({ mode: 'urls', fetch: web, manualRedirects: true });
  await urls.start(['p.test/self', 'https://p.test/none']);
  assert.equal(urls.pages.size, 0);
  assert.equal(urls.targets.get(urlKey('https://p.test/self')).result.cat, 'ok');
  assert.equal(urls.targets.get(urlKey('https://p.test/none')).result.cat, 'broken');
});

test('popup job: blog links and the suggested post', async () => {
  globalThis.chrome ??= {};
  const { isBlogLink, pickPost } = await import('../lib/bl-job.js');
  assert.ok(isBlogLink('https://site.test/2021/05/seo-tips-for-blogs/'));
  assert.ok(!isBlogLink('https://apps.apple.com/in/app/x/id6775951752'));
  assert.ok(!isBlogLink('https://site.test/?p=123'));
  assert.ok(!isBlogLink('https://site.test/about-us/'));
  assert.ok(!isBlogLink('https://site.test/a-b.png'));
  const posts = [
    { url: 'https://site.test/news-roundup', title: 'News roundup', date: 3, index: 'none' },
    { url: 'https://site.test/grid-layout', title: 'Grid layout in 2026', date: 2, index: 'indexed' },
    { url: 'https://site.test/another', title: 'Another post', date: 1, index: 'indexed' },
  ];
  // Indexed first, then the same topic, then the newest.
  assert.equal(pickPost('https://site.test/old-css-grid-tutorial/', posts).url, 'https://site.test/grid-layout');
  assert.equal(pickPost('https://site.test/old-thing-xyz/', posts).url, 'https://site.test/grid-layout');
  assert.equal(pickPost('https://site.test/other-another-text/', posts).url, 'https://site.test/another');
  const unchecked = posts.map(({ index, ...p }) => p);
  assert.equal(pickPost('https://site.test/old-thing-xyz/', unchecked).url, 'https://site.test/news-roundup');
});

test('URL identity: nothing is merged that could be a different page', async () => {
  const { urlKey } = await import('../lib/links.js');
  assert.notEqual(urlKey('https://www.site.test/a'), urlKey('https://site.test/a'));
  assert.notEqual(urlKey('https://site.test/a/'), urlKey('https://site.test/a'));
  assert.notEqual(urlKey('https://site.test/About'), urlKey('https://site.test/about'));
  assert.notEqual(urlKey('http://site.test/a'), urlKey('https://site.test/a'));
  assert.equal(urlKey('https://site.test/a#top'), urlKey('https://site.test/a'));
  assert.equal(urlKey('https://SITE.test/a'), urlKey('https://site.test/a'));
});

test('suggestions: only working posts of the same site', async () => {
  const { verifyPosts, pickPost, sameHost } = await import('../lib/suggest.js');
  assert.ok(sameHost('https://www.site.test/x', 'https://site.test/y'));
  assert.ok(!sameHost('https://blog.site.test/x', 'https://site.test/y'));
  assert.ok(!sameHost('https://other.test/x', 'https://site.test/y'));
  const answers = {
    'https://site.test/good-post': { cat: 'ok', code: 200 },
    'https://site.test/gone-post': { cat: 'broken', code: 404 },
    'https://site.test/soft-post': { cat: 'soft', code: 200 },
    'https://site.test/moved-post': { cat: 'redirect', code: 200, finalUrl: 'https://site.test/moved-post-2026' },
    'https://site.test/to-home': { cat: 'redirect', code: 200, finalUrl: 'https://site.test/' },
    'https://site.test/to-other': { cat: 'redirect', code: 200, finalUrl: 'https://other.test/post' },
    'https://other.test/foreign-post': { cat: 'ok', code: 200 },
    'https://site.test/timeout': { cat: 'error', code: null },
    'https://site.test/noindex-post': { cat: 'ok', code: 200 },
    'https://site.test/broken-in-check': { cat: 'ok', code: 200 },
  };
  const checker = { check: async (url) => ({ url, finalUrl: url, ...answers[url] }) };
  const posts = Object.keys(answers).map((url) => ({ url, title: url.split('/').pop(), noindex: url.includes('noindex') }));
  const ok = await verifyPosts(posts, 'https://site.test/old-post', { checker, bad: new Set(['https://site.test/broken-in-check']) });
  assert.deepEqual(ok.map((p) => p.url), ['https://site.test/good-post', 'https://site.test/moved-post-2026']);
  // Even if a wrong post got in, pickPost never returns another site.
  assert.equal(pickPost('https://site.test/old-post-here', [{ url: 'https://other.test/a-post' }]), null);
});
