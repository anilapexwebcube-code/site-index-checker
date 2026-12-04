// Blog Checker engine: finds a site's newest posts with date, title, category and author.
// Sources, most reliable first: WordPress REST API -> RSS/Atom feed -> sitemap -> blog page.
// Missing fields are then read from the post page itself (JSON-LD, meta tags, bylines).
// No DOM is used, so this file also runs in Node for tests. Every lookup is best-effort.

import { get } from './audit.js';
import { bareHost, registrableDomain } from './domain.js';

const DAY = 86400000;

export const BLOG_DEFAULTS = {
  posts: 1, // newest posts read per site: 1 / 3 / 5 / 10
  period: 0, // months: read every post of the last 1 / 2 / 3 / 6 / 12 months instead (0 = off)
  postIndex: true, // Google: is each post indexed?
  siteIndex: true, // Google: how many pages of the site are indexed?
  concurrency: 5,
  googleDelay: 3000,
  activeDays: 30, // "Active" = posted within this many days
  inactiveDays: 180, // "Inactive" = nothing new for this long
};

export const PERIOD_MAX = 50; // posts kept per site when a period is read
export const PERIOD_INDEX_MAX = 5; // of those, the newest ones that are looked up in Google

/** Start of "the last N months", counted on the calendar. */
export function periodStart(months, now = Date.now()) {
  const d = new Date(now);
  d.setMonth(d.getMonth() - months);
  return d.getTime();
}

export const SOURCE_LABEL ={ wordpress: 'WordPress API', feed: 'RSS feed', sitemap: 'Sitemap', page: 'Blog page' };

// ---------- text helpers ----------

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', hellip: '…', ndash: '–', mdash: '—', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™', middot: '·', bull: '•' };

export function decodeEntities(s) {
  return String(s ?? '').replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (all, code) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      try {
        return Number.isFinite(n) && n > 0 ? String.fromCodePoint(n) : all;
      } catch {
        return all;
      }
    }
    return ENT[code.toLowerCase()] ?? all;
  });
}

/** Markup (possibly escaped, possibly CDATA) -> one clean line of text. */
function clean(s, max = 300) {
  let t = String(s ?? '').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  t = decodeEntities(t).replace(/<[^>]*>/g, ' ');
  return decodeEntities(t).replace(/\s+/g, ' ').trim().slice(0, max);
}

function validDate(s) {
  if (s == null || s === '') return null;
  const t = new Date(String(s).trim()).getTime();
  return Number.isFinite(t) && t > 631152000000 && t < Date.now() + 2 * DAY ? t : null; // 1990 .. now
}

function abs(href, base) {
  try {
    const u = new URL(decodeEntities(String(href).trim()), base);
    return /^https?:$/.test(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

const hostOf = (url) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
};

const json = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g)) {
    const k = m[1].toLowerCase();
    if (!(k in out)) out[k] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return out;
}

const uniq = (list) => {
  const seen = new Set();
  return list.filter((x) => {
    const k = x.toLowerCase();
    if (!x || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
};

/** A person's name, or '' when the value is an email, a URL or junk. */
function personName(s) {
  let t = clean(s, 120);
  const paren = t.match(/^\S+@\S+\s*\(([^)]+)\)$/); // RSS: "mail@site.com (Jane Doe)"
  if (paren) t = paren[1].trim();
  t = t.replace(/^(?:by|written by|posted by|author)\s*[:\-–]?\s+/i, '').trim();
  if (!t || t.length > 80 || /^https?:\/\//i.test(t) || /^\S+@\S+\.\S+$/.test(t)) return '';
  return t;
}

/** Same page? Compares host (without www) and path (without trailing slash), ignoring case. */
export function urlKey(url) {
  try {
    const u = new URL(url);
    let path = u.pathname;
    try {
      path = decodeURIComponent(path);
    } catch {
      // keep
    }
    return `${bareHost(u.hostname)}${path.replace(/\/+$/, '')}${u.search}`.toLowerCase();
  } catch {
    return String(url || '').toLowerCase();
  }
}

// ---------- homepage: what kind of site is it? ----------

/** Feed links, WordPress API root and CMS from a page's HTML (exported for tests). */
export function discover(html, baseUrl) {
  const feeds = [];
  let api = null;
  for (const m of html.matchAll(/<link\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    const rel = (a.rel || '').toLowerCase();
    if (!a.href) continue;
    if (rel.includes('alternate') && /rss|atom/i.test(a.type || '')) {
      const url = abs(a.href, baseUrl);
      if (url && !/comments/i.test(url) && !feeds.includes(url)) feeds.push(url);
    } else if (rel === 'https://api.w.org/') api = abs(a.href, baseUrl);
  }
  const generator = clean((html.match(/<meta\b[^>]*name\s*=\s*["']generator["'][^>]*>/i) || [''])[0].match(/content\s*=\s*["']([^"']*)/i)?.[1] || '', 60);
  const wordpress = !!api || /wordpress/i.test(generator) || /\/wp-(?:content|includes)\//i.test(html);
  let cms = '';
  if (wordpress) cms = 'WordPress';
  else if (/blogger/i.test(generator) || /blogspot\.com|blogger\.com\/static/i.test(html.slice(0, 60000))) cms = 'Blogger';
  else if (/cdn\.shopify\.com/i.test(html)) cms = 'Shopify';
  else if (/static\.wixstatic\.com|wix\.com/i.test(generator + html.slice(0, 30000))) cms = 'Wix';
  else if (/squarespace/i.test(generator) || /static1\.squarespace\.com/i.test(html)) cms = 'Squarespace';
  else if (/webflow/i.test(generator) || /assets\.website-files\.com|cdn\.prod\.website-files\.com/i.test(html)) cms = 'Webflow';
  else if (generator) cms = generator.replace(/\s+v?\d[\d.]*.*$/, '').slice(0, 30);
  return { feeds: feeds.slice(0, 4), api, wordpress, cms };
}

function isBotWall(r) {
  const server = (r.headers.get('server') || '').toLowerCase();
  return (
    [403, 429, 503].includes(r.status) &&
    (r.headers.has('cf-mitigated') || server.includes('cloudflare') || server.includes('ddos-guard') || /just a moment|challenge-platform|captcha|attention required|access denied/i.test(r.text.slice(0, 20000)))
  );
}

// ---------- source 1: WordPress REST API ----------

async function fromWordPress(apiRoot, n, signal) {
  const root = apiRoot.replace(/\/?$/, '/');
  const q = `per_page=${n}&orderby=date&order=desc&_embed=author,wp:term&_fields=id,date,date_gmt,link,title,author,_links,_embedded,yoast_head_json.author`;
  const url = `${root}wp/v2/posts${root.includes('?') ? '&' : '?'}${q}`;
  const r = await get(url, { timeout: 15000, maxBytes: 3_000_000, accept: 'application/json', signal });
  const list = r.ok && json(r.text);
  if (!Array.isArray(list) || !list.length) return null;
  const posts = [];
  for (const p of list) {
    const link = abs(p?.link, r.url);
    if (!link || !isPostUrl(link)) continue;
    const terms = (p._embedded?.['wp:term'] || []).flat().filter((t) => t && t.taxonomy === 'category' && t.name);
    const embedded = p._embedded?.author?.[0];
    posts.push({
      url: link,
      title: clean(p.title?.rendered ?? p.title),
      date: validDate(p.date_gmt ? `${p.date_gmt}Z` : null) || validDate(p.date),
      dateKind: 'published',
      author: personName(embedded && !embedded.code ? embedded.name : '') || personName(p.yoast_head_json?.author),
      categories: uniq(terms.map((t) => clean(t.name, 60))),
    });
  }
  if (!posts.length) return null;
  const total = Number(r.headers.get('x-wp-total'));
  return { source: 'wordpress', posts, totalPosts: Number.isFinite(total) && total > 0 ? total : null, complete: list.length < n, api: root };
}

// ---------- source 2: RSS / Atom feed ----------

const inner = (block, name) => block.match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i'))?.[1] ?? null;

/** RSS / Atom / RDF text -> posts, newest first (exported for tests). */
export function parseFeed(xml, baseUrl) {
  const posts = [];
  for (const m of xml.matchAll(/<(item|entry)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/gi)) {
    const b = m[2];
    let link = null;
    const orig = inner(b, 'feedburner:origLink');
    if (orig) link = abs(clean(orig, 2000), baseUrl);
    if (!link) {
      // Atom: <link rel="alternate" href="…"/> (rel may be missing); RSS: <link>…</link>
      const tags = [...b.matchAll(/<link\b[^>]*>/gi)].map((t) => attrs(t[0])).filter((a) => a.href);
      const pick = tags.find((a) => (a.rel || 'alternate') === 'alternate' && !/xml|json/i.test(a.type || '')) || tags.find((a) => !a.rel);
      if (pick) link = abs(pick.href, baseUrl);
    }
    if (!link) {
      const text = inner(b, 'link');
      if (text) link = abs(clean(text, 2000), baseUrl);
    }
    if (!link) {
      const guid = clean(inner(b, 'guid') || inner(b, 'id') || '', 2000);
      if (/^https?:\/\//i.test(guid)) link = abs(guid, baseUrl);
    }
    if (!link) continue;

    const published = validDate(clean(inner(b, 'pubDate') || inner(b, 'published') || inner(b, 'dc:date') || '', 80));
    const updated = published ? null : validDate(clean(inner(b, 'updated') || inner(b, 'atom:updated') || '', 80));
    const authorBlock = inner(b, 'author');
    const author =
      personName(inner(b, 'dc:creator')) ||
      personName(authorBlock && /<name[\s>]/i.test(authorBlock) ? inner(authorBlock, 'name') : authorBlock) ||
      personName(inner(b, 'itunes:author'));
    const categories = [];
    for (const c of b.matchAll(/<category\b([^>]*?)(?:\/>|>([\s\S]*?)<\/category>)/gi)) {
      const a = attrs(`<c ${c[1]}>`);
      const name = clean(c[2] || a.label || a.term || '', 60);
      if (name && !/^https?:\/\//i.test(name)) categories.push(name);
    }
    posts.push({ url: link, title: clean(inner(b, 'title')), date: published || updated, dateKind: published ? 'published' : updated ? 'modified' : null, author, categories: uniq(categories).slice(0, 6) });
  }
  // Newest first; undated items keep the feed's own order at the end.
  return posts
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (b.p.date || 0) - (a.p.date || 0) || a.i - b.i)
    .map((x) => x.p);
}

const looksLikeFeed = (text) => /<(?:rss|feed|rdf:RDF)[\s>]/i.test(text.slice(0, 4000));

async function readFeed(url, siteHost, signal) {
  const r = await get(url, { timeout: 12000, maxBytes: 4_000_000, signal });
  if (!r.ok || !looksLikeFeed(r.text)) return null;
  let posts = parseFeed(r.text, r.url);
  // Aggregated feeds can list other sites; keep the site's own posts when there are any.
  const own = posts.filter((p) => registrableDomain(hostOf(p.url)) === registrableDomain(siteHost));
  if (own.length) posts = own;
  posts = posts.filter((p) => isPostUrl(p.url)); // an item that only links to the blog index is no post
  return posts.length ? { source: 'feed', posts, feedUrl: r.url } : null;
}

/**
 * A feed lists only the newest 10-20 posts. When a whole period is wanted and the feed's oldest
 * post is still inside it, the next pages are read too (WordPress: ?paged=2, Blogger: max-results).
 */
async function extendFeed(hit, since, siteHost, signal) {
  const seen = new Set(hit.posts.map((p) => urlKey(p.url)));
  const oldest = () => Math.min(...hit.posts.map((p) => p.date).filter(Boolean));
  const add = (text, url) => {
    const site = registrableDomain(siteHost);
    const fresh = parseFeed(text, url).filter((p) => isPostUrl(p.url) && registrableDomain(hostOf(p.url)) === site && !seen.has(urlKey(p.url)));
    for (const p of fresh) seen.add(urlKey(p.url));
    hit.posts = [...hit.posts, ...fresh].sort((a, b) => (b.date || 0) - (a.date || 0));
    return fresh.length;
  };
  let feed;
  try {
    feed = new URL(hit.feedUrl);
  } catch {
    return;
  }
  const needMore = () => hit.posts.length < PERIOD_MAX && oldest() >= since; // Infinity (no dates at all) -> stop
  if (!needMore() || oldest() === Infinity) return;

  if (/\/feeds\/posts\/default/i.test(feed.pathname)) {
    feed.searchParams.set('max-results', '60');
    const r = await get(feed.href, { timeout: 15000, maxBytes: 6_000_000, signal });
    if (r.ok && looksLikeFeed(r.text)) {
      add(r.text, r.url);
      hit.complete = hit.posts.length < 60;
    }
    return;
  }
  for (let page = 2; page <= 6 && needMore() && !signal?.aborted; page++) {
    feed.searchParams.set('paged', String(page));
    const r = await get(feed.href, { timeout: 12000, maxBytes: 4_000_000, signal });
    if (r.status === 404 || (r.ok && looksLikeFeed(r.text) && !parseFeed(r.text, r.url).length)) {
      hit.complete = true; // WordPress: there is no such page, so everything has been read
      return;
    }
    if (!r.ok || !looksLikeFeed(r.text) || !add(r.text, r.url)) return; // the same posts again: this feed has no pages
  }
}

const COMMON_FEEDS =['/feed/', '/rss.xml', '/feed.xml', '/atom.xml', '/index.xml', '/rss/', '/feeds/posts/default?alt=rss', '/blog/feed/', '/blog/rss.xml', '/blog/index.xml', '/blog/atom.xml', '/blog.atom', '/blog?format=rss', '/blog-feed.xml', '/blogs/news.atom'];

async function fromFeeds(base, declared, siteHost, signal) {
  for (const url of declared) {
    const hit = await readFeed(url, siteHost, signal);
    if (hit) return hit;
    if (signal?.aborted) return null;
  }
  const guesses = COMMON_FEEDS.map((p) => base + p).filter((u) => !declared.includes(u));
  for (let i = 0; i < guesses.length && !signal?.aborted; i += 4) {
    const got = await Promise.all(guesses.slice(i, i + 4).map((u) => readFeed(u, siteHost, signal)));
    const hit = got.find(Boolean);
    if (hit) return hit;
  }
  return null;
}

// ---------- source 3: sitemap ----------

const NOT_POST_PATH = /\/(?:category|categories|tag|tags|topics?|author|authors|page|product|products|shop|cart|checkout|account|wp-content|feed)(?:\/|$)/i;
// "/blog", "/blogs", "/en/news", "/blogs/news" (Shopify blog index): the list of posts, not a post.
const LISTING_PATH = /^(?:\/[a-z]{2}(?:-[a-z]{2})?)?\/(?:blog|blogs|news|articles?|posts?|stories|insights|resources|updates|press|journal|magazine)(?:\/(?:news|all|latest|index(?:\.\w+)?))?$/i;

/** True for a real post address; false for the homepage, a blog index, a category, a tag… (exported for tests). */
export function isPostUrl(url) {
  try {
    const path = new URL(url).pathname.replace(/\/+$/, '');
    return path.length > 0 && !LISTING_PATH.test(path) && !NOT_POST_PATH.test(path);
  } catch {
    return false;
  }
}

async function fromSitemap(origin, n, signal, since) {
  const robots = await get(`${origin}/robots.txt`, { timeout: 8000, maxBytes: 300000, signal });
  const declared = robots.ok && !/<html|<!doctype/i.test(robots.text.slice(0, 500)) ? [...robots.text.matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)].map((m) => m[1]) : [];
  const roots = declared.length ? declared.slice(0, 4) : [`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`, `${origin}/wp-sitemap.xml`];
  const entries = [];
  let budget = 7;

  const read = async (url, depth) => {
    if (budget-- <= 0 || signal?.aborted) return;
    const r = await get(url, { timeout: 15000, maxBytes: 6_000_000, signal });
    const headText = r.text.slice(0, 5000);
    if (!r.ok || !/<(?:urlset|sitemapindex)[\s>]/i.test(headText)) return;
    if (/<sitemapindex[\s>]/i.test(headText)) {
      if (depth > 1) return;
      const kids = [...r.text.matchAll(/<sitemap(?:\s[^>]*)?>([\s\S]*?)<\/sitemap>/gi)]
        .map((m) => ({ loc: abs(clean(inner(m[1], 'loc') || '', 2000), r.url), lastmod: validDate(clean(inner(m[1], 'lastmod') || '', 60)) || 0 }))
        .filter((k) => k.loc)
        .map((k) => ({ ...k, score: /post|blog|news|article|stor(?:y|ies)/i.test(k.loc) ? 2 : /page|categor|tag|author|product|attachment|image|video|taxonom|portfolio|event/i.test(k.loc) ? 0 : 1 }))
        .filter((k) => k.score)
        .sort((a, b) => b.score - a.score || b.lastmod - a.lastmod);
      for (const k of kids.slice(0, 3)) await read(k.loc, depth + 1);
      return;
    }
    for (const m of r.text.matchAll(/<url(?:\s[^>]*)?>([\s\S]*?)<\/url>/gi)) {
      const loc = abs(clean(inner(m[1], 'loc') || '', 2000), r.url);
      if (!loc) continue;
      const news = validDate(clean(inner(m[1], 'news:publication_date') || '', 60));
      const date = news || validDate(clean(inner(m[1], 'lastmod') || '', 60));
      if (date) entries.push({ url: loc, date, dateKind: news ? 'published' : 'modified', title: clean(inner(m[1], 'news:title') || ''), author: '', categories: [] });
    }
  };
  for (const root of roots) {
    await read(root, 0);
    if (entries.length || signal?.aborted) break;
  }

  // Some sites stamp every URL with the time the sitemap was built: that says nothing about which
  // post is newest, and picking any of them would show an old post as "the latest".
  if (entries.length > 5 && !entries.some((e) => e.dateKind === 'published') && new Set(entries.map((e) => e.date)).size === 1) return null;

  const sorted = entries.filter((e) => isPostUrl(e.url)).sort((a, b) => b.date - a.date);
  // A post published in the period was also last changed in it, so those entries are all that is needed.
  const inPeriod = since ? sorted.filter((e) => e.date >= since).length : 0;
  const take = since ? Math.min(PERIOD_MAX + 10, Math.max(inPeriod, 6)) : Math.max(n * 3, 6);
  const posts = sorted.slice(0, take); // the post page decides which of these really are posts
  return posts.length ? { source: 'sitemap', posts, unverified: true, complete: !!since && inPeriod <= take } : null;
}

// ---------- source 4: the blog page itself ----------

function fromListing(html, baseUrl) {
  const posts = [];
  for (const m of html.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/gi)) {
    const b = m[1];
    const heading = b.match(/<h[1-4]\b[^>]*>([\s\S]*?)<\/h[1-4]>/i)?.[1] || '';
    const a = (heading.match(/<a\b[^>]*>/i) || b.match(/<a\b[^>]*>/i) || [''])[0];
    const url = a ? abs(attrs(a).href || '', baseUrl) : null;
    const date = validDate((b.match(/<time\b[^>]*>/i) ? attrs(b.match(/<time\b[^>]*>/i)[0]).datetime : '') || '');
    if (url && date && isPostUrl(url)) posts.push({ url, title: clean(heading), date, dateKind: 'published', author: '', categories: [] });
  }
  const seen = new Set();
  const list = posts.filter((p) => !seen.has(urlKey(p.url)) && seen.add(urlKey(p.url))).sort((a, b) => b.date - a.date);
  return list.length ? { source: 'page', posts: list } : null;
}

/**
 * A blog index without <article>/<time> markup (many Next.js / React sites): the links that sit
 * under the index's own path ("/blogs/" -> "/blogs/some-post/"), in page order. Blog indexes list
 * the newest first; the post pages then give the dates and say which links really are posts.
 */
function fromLinks(html, baseUrl, n) {
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    return null;
  }
  const dir = base.pathname.replace(/\/+$/, '');
  if (!dir) return null;
  const seen = new Set();
  const posts = [];
  for (const m of html.matchAll(/<a\b[^>]*>/gi)) {
    const url = abs(attrs(m[0]).href || '', baseUrl);
    if (!url) continue;
    let u;
    try {
      u = new URL(url);
    } catch {
      continue;
    }
    const path = u.pathname.replace(/\/+$/, '');
    if (u.host !== base.host || !path.startsWith(`${dir}/`) || path.slice(dir.length + 1).includes('/') || !isPostUrl(url)) continue;
    const key = urlKey(url);
    if (seen.has(key)) continue;
    seen.add(key);
    posts.push({ url: `${u.origin}${u.pathname}`, title: '', date: null, dateKind: null, author: '', categories: [] });
  }
  if (posts.length < 3) return null;
  return { source: 'page', posts: posts.slice(0, Math.max(n + 3, 6)), unverified: true };
}

// ---------- the post page: fills in what the source didn't say ----------

function ldNodes(html) {
  const nodes = [];
  const walk = (x) => {
    if (Array.isArray(x)) return x.forEach(walk);
    if (!x || typeof x !== 'object') return;
    nodes.push(x);
    if (x['@graph']) walk(x['@graph']);
  };
  for (const m of html.matchAll(/<script\b[^>]*type\s*=\s*["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi)) {
    const data = json(m[1].trim()) ?? json(m[1].replace(/[\u0000-\u001f]+/g, ' ').trim());
    if (data) walk(data);
  }
  return nodes;
}

const typeOf = (n) => [].concat(n?.['@type'] || []).join(' ');

/** Date, title, author, categories and noindex from a post's HTML (exported for tests). */
export function readPostPage(html) {
  const metas = {};
  for (const m of html.matchAll(/<meta\b[^>]*>/gi)) {
    const a = attrs(m[0]);
    const key = (a.property || a.name || a.itemprop || '').toLowerCase();
    if (key && a.content != null && !(key in metas)) metas[key] = a.content;
  }
  const nodes = ldNodes(html);
  const article = nodes.find((n) => /(?:Article|BlogPosting|Posting|Report)\b/i.test(typeOf(n)) && (n.datePublished || n.headline || n.author));
  const byId = (id) => (id ? nodes.find((n) => n['@id'] === id && n.name) : null);
  const nameOf = (a) => {
    if (!a) return '';
    if (typeof a === 'string') return personName(a);
    if (Array.isArray(a)) return uniq(a.map(nameOf).filter(Boolean)).slice(0, 3).join(', ');
    return personName(typeof a.name === 'string' ? a.name : byId(a['@id'])?.name);
  };

  // Byline in the markup: rel="author", then the common author classes.
  const tagText = (re) => personName(html.match(re)?.[1]);
  const byline =
    tagText(/<a\b[^>]*\brel\s*=\s*["'][^"']*\bauthor\b[^"']*["'][^>]*>([\s\S]{0,200}?)<\/a>/i) ||
    tagText(/<(?:span|div|p|a|li)\b[^>]*\bclass\s*=\s*["'][^"']*\b(?:author-name|author_name|entry-author-name|post-author-name|byline-name|fn)\b[^"']*["'][^>]*>([\s\S]{0,200}?)<\/(?:span|div|p|a|li)>/i) ||
    tagText(/<[a-z0-9]+\b[^>]*\bitemprop\s*=\s*["']author["'][^>]*>([\s\S]{0,200}?)<\/[a-z0-9]+>/i);

  let author = nameOf(article?.author) || personName(metas.author) || (/written by|author/i.test(metas['twitter:label1'] || '') ? personName(metas['twitter:data1']) : '');
  author = author || personName(metas['parsely-author']) || personName(metas['dc.creator']) || personName(metas['sailthru.author']) || personName(metas['article:author']) || byline;

  // Categories: WordPress marks them rel="category tag" (plain tags are rel="tag" only).
  const relCats = [];
  for (const m of html.matchAll(/<a\b[^>]*\brel\s*=\s*["'][^"']*\bcategory\b[^"']*["'][^>]*>([\s\S]{0,120}?)<\/a>/gi)) relCats.push(clean(m[1], 60));
  const section = [].concat(article?.articleSection || []).flatMap((s) => String(s).split(/\s*,\s*/)).map((s) => clean(s, 60));
  const categories = uniq(relCats.length ? relCats : section.length ? section : metas['article:section'] ? [clean(metas['article:section'], 60)] : []).slice(0, 6);

  const timeTag = html.match(/<time\b[^>]*\bdatetime\s*=\s*["']([^"']+)["'][^>]*>/i)?.[1];
  const published = validDate(article?.datePublished) || validDate(metas['article:published_time']) || validDate(metas.datepublished) || validDate(metas['parsely-pub-date']) || validDate(metas['dc.date']);
  const robots = `${metas.robots || ''} ${metas.googlebot || ''}`.toLowerCase();
  // The structured-data headline is usually right, but some sites leave a stale one behind. When
  // the page's <title> and og:title agree with each other and not with the headline, they win.
  const pageTitle = clean(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '');
  const ogTitle = clean(metas['og:title'] || metas['twitter:title'] || '');
  const headline = clean(typeof article?.headline === 'string' ? article.headline : '');
  const agreed = ogTitle && pageTitle.toLowerCase().startsWith(ogTitle.toLowerCase()) ? ogTitle : '';
  const title = agreed && headline && !agreed.toLowerCase().includes(headline.toLowerCase().slice(0, 40)) ? agreed : headline || ogTitle || pageTitle;

  return {
    // og:type=article alone proves nothing: SEO plugins put it on ordinary pages and blog indexes too.
    isArticle: !!(article && (article.datePublished || article.author)) || !!metas['article:published_time'],
    date: published || validDate(timeTag),
    title,
    author,
    categories,
    noindex: /noindex|\bnone\b/.test(robots),
  };
}

/** "Post title | Vefogix" on vefogix.com -> "Post title": the site's own name is not part of the title. */
function dropSiteName(title, url) {
  const m = String(title || '').match(/^(.{8,}?)\s+[|–—-]\s+([^|–—-]{2,30})$/);
  if (!m) return title;
  try {
    const host = new URL(url).hostname.replace(/[^a-z0-9]/gi, '').toLowerCase();
    const name = m[2].replace(/[^a-z0-9]/gi, '').toLowerCase();
    return name.length > 2 && host.includes(name) ? m[1].trim() : title;
  } catch {
    return title;
  }
}

async function enrich(found, wordpress, n, signal, since) {
  // WordPress feeds mix tags into <category>; the post page tells real categories apart.
  const feedCats = found.source === 'feed' && wordpress;
  const needs = (p) => !p.date || p.dateKind !== 'published' || !p.author || !p.title || !p.categories.length || feedCats;
  let pool = found.unverified ? found.posts : found.posts.slice(0, n);
  if (since) {
    // Posts already known to be older than the period are not opened (the newest few always are,
    // so a quiet site still shows its last post).
    const min = found.unverified ? 6 : 1;
    pool = pool.filter((p, i) => i < min || !p.date || p.date >= since);
  }
  const todo = pool.filter(needs);

  for (let i = 0; i < todo.length && !signal?.aborted; i += 3) {
    await Promise.all(
      todo.slice(i, i + 3).map(async (p) => {
        const r = await get(p.url, { timeout: 15000, maxBytes: 1_500_000, signal });
        if (!r.ok) return;
        const page = readPostPage(r.text);
        p.checkedPage = true;
        p.isArticle = page.isArticle;
        if (page.date && (!p.date || p.dateKind !== 'published')) Object.assign(p, { date: page.date, dateKind: 'published' });
        if (!p.title) p.title = dropSiteName(page.title, p.url);
        if (!p.author) p.author = page.author;
        if (page.categories.length && (feedCats || !p.categories.length)) p.categories = page.categories;
        if (page.noindex) p.noindex = true;
      })
    );
  }

  let posts = pool;
  if (found.unverified) {
    // Sitemap entries include ordinary pages: only the ones marked up as articles are posts.
    // Showing a category page as "the latest post" would be worse than showing nothing.
    posts = posts.filter((p) => p.isArticle);
  }
  return posts
    .map((p, i) => ({ p, i }))
    .sort((a, b) => (b.p.date || 0) - (a.p.date || 0) || a.i - b.i)
    .slice(0, since ? pool.length : n)
    .map(({ p }) => ({ url: p.url, title: p.title || '', date: p.date || null, dateKind: p.dateKind || null, author: p.author || '', categories: p.categories || [], noindex: !!p.noindex }));
}

// ---------- one site ----------

async function fromSources(base, info, n, siteHost, signal, tryWp) {
  if (info.api || tryWp) {
    const wp = await fromWordPress(info.api || `${base}/wp-json/`, n, signal);
    if (wp) return wp;
  }
  if (signal?.aborted) return null;
  return fromFeeds(base, info.feeds, siteHost, signal);
}

/**
 * Newest posts of a site.
 * -> { posts: [{ url, title, date, dateKind, author, categories, noindex }], source, cms, totalPosts,
 *      finalUrl, redirectedTo, feedUrl, error: null | 'down' | 'blocked' | 'noposts', detail }
 * With `months`, every post of the last N months is returned instead of the newest `count`
 * (up to PERIOD_MAX; a site with nothing in that time still gets its last post), plus
 * period: N, inPeriod: how many of the posts fall inside it, more: older ones may be missing.
 * Returns null when cancelled.
 */
export async function findPosts(host, { count = 1, months = 0, signal } = {}) {
  const period = Math.min(Math.max(0, Math.round(Number(months) || 0)), 24);
  const since = period ? periodStart(period) : 0;
  const n = period ? PERIOD_MAX : Math.min(Math.max(1, Number(count) || 1), 10);
  const out = { posts: [], source: null, cms: '', totalPosts: null, finalUrl: null, redirectedTo: null, feedUrl: null, error: null, detail: '', period, inPeriod: null, more: false, periodTotal: null };

  let home = await get(`https://${host}/`, { signal });
  if (!home.status && home.error !== 'cancelled') {
    const plain = await get(`http://${host}/`, { signal });
    if (plain.status) home = plain;
  }
  if (signal?.aborted) return null;
  if (!home.status) return { ...out, error: 'down', detail: home.error === 'timeout' ? 'The site timed out' : 'The site did not respond' };

  const finalHost = hostOf(home.url);
  const origin = new URL(home.url).origin;
  out.finalUrl = home.url;
  if (registrableDomain(finalHost) !== registrableDomain(host)) out.redirectedTo = registrableDomain(finalHost);

  const blocked = isBotWall(home);
  const readable = home.ok && !blocked;
  const info = readable ? discover(home.text, home.url) : { feeds: [], api: null, wordpress: false, cms: '' };
  out.cms = info.cms;

  // A blocked or broken homepage can still have an open API or feed, so those are tried anyway.
  let found = await fromSources(origin, info, n, finalHost, signal, info.wordpress || !readable);
  let wordpress = info.wordpress;

  // The blog may live under /blog/ or /blogs/ with its own CMS, feed or list of dated articles.
  for (const dir of ['/blog/', '/blogs/']) {
    if (found || !readable || signal?.aborted) break;
    const blog = await get(`${origin}${dir}`, { timeout: 12000, signal });
    if (blog.ok && !isBotWall(blog) && hostOf(blog.url) === finalHost && new URL(blog.url).pathname.length > 1) {
      const sub = discover(blog.text, blog.url);
      if (sub.api || sub.feeds.length) {
        found = await fromSources(blog.url.replace(/\/+$/, ''), sub, n, finalHost, signal, false);
        if (found) wordpress = sub.wordpress;
        if (found && sub.cms && !out.cms) out.cms = sub.cms;
      }
      if (!found) found = fromListing(blog.text, blog.url) || fromLinks(blog.text, blog.url, n);
    }
  }
  if (!found && !signal?.aborted) found = await fromSitemap(origin, n, signal, since);
  if (!found && readable) found = fromListing(home.text, home.url);
  if (found?.source === 'feed' && since && !signal?.aborted) await extendFeed(found, since, finalHost, signal);
  if (signal?.aborted) return null;

  if (!found) {
    if (blocked) return { ...out, error: 'blocked', detail: `The site blocks automatic checks (${home.status})` };
    if (!home.ok) return { ...out, error: 'down', detail: `The homepage returns ${home.status}` };
    return { ...out, error: 'noposts', detail: 'No feed, WordPress API, sitemap dates or dated articles were found' };
  }

  out.posts = await enrich(found, wordpress, n, signal, since);
  if (!out.posts.length && found.source === 'page' && found.unverified && !signal?.aborted) {
    // The links on the blog page turned out not to be posts: the sitemap is the last source left.
    const sm = await fromSitemap(origin, n, signal, since);
    if (sm) {
      found = sm;
      out.posts = await enrich(found, wordpress, n, signal, since);
    }
  }
  if (signal?.aborted) return null;
  if (since && out.posts.length) {
    const all = out.posts; // newest first
    const within = all.filter((p) => p.date && p.date >= since);
    // The source's list never reached back past the start of the period, and it may not be the whole list.
    const cutShort = !found.complete && within.length > 0 && !found.posts.some((p) => p.date && p.date < since);
    out.more = within.length > PERIOD_MAX || cutShort;
    out.inPeriod = Math.min(within.length, PERIOD_MAX);
    out.posts = within.length ? within.slice(0, PERIOD_MAX) : all.slice(0, 1);
    if (out.more && found.api && !signal?.aborted) {
      // WordPress can say exactly how many posts the period holds, even past the ones listed here.
      const q = `per_page=1&_fields=id&after=${encodeURIComponent(new Date(since).toISOString().slice(0, 19))}`;
      const r = await get(`${found.api}wp/v2/posts${found.api.includes('?') ? '&' : '?'}${q}`, { timeout: 10000, maxBytes: 200000, accept: 'application/json', signal });
      const total = Number(r.headers?.get('x-wp-total'));
      if (r.ok && Number.isFinite(total) && total >= out.inPeriod) out.periodTotal = total;
    }
  }
  out.source = found.source;
  out.totalPosts = found.totalPosts ?? null;
  out.feedUrl = found.feedUrl || null;
  if (!out.cms && found.source === 'wordpress') out.cms = 'WordPress';
  if (!out.posts.length) return { ...out, error: 'noposts', detail: 'No dated posts were found' };
  return out;
}

// ---------- reading the results ----------

export const daysSince = (t) => (t ? Math.max(0, Math.floor((Date.now() - t) / DAY)) : null);

/** Row -> 'pending' | 'active' | 'slow' | 'inactive' | 'noposts' | 'error'. */
export function freshness(row, opts = BLOG_DEFAULTS) {
  if (!row.checkedAt) return 'pending';
  if (row.error === 'down' || row.error === 'blocked') return 'error';
  const last = row.posts?.[0]?.date;
  if (!last) return 'noposts';
  const d = daysSince(last);
  if (d <= (opts.activeDays || 30)) return 'active';
  return d <= (opts.inactiveDays || 180) ? 'slow' : 'inactive';
}

/** Average days between the posts read, or null with fewer than 3 dated posts. */
export function postingGap(posts) {
  const dates = (posts || []).map((p) => p.date).filter(Boolean).sort((a, b) => b - a);
  if (dates.length < 3) return null;
  return Math.round(((dates[0] - dates[dates.length - 1]) / (dates.length - 1) / DAY) * 10) / 10;
}

/** The Google query that asks "is this exact page indexed?". */
export function postQuery(url) {
  const u = new URL(url);
  let path = u.pathname + u.search;
  try {
    const plain = decodeURI(path);
    if (!/\s/.test(plain)) path = plain; // readable slugs (Hindi, etc.) as Google shows them
  } catch {
    // keep the encoded form
  }
  return `site:${bareHost(u.hostname)}${path}`;
}

/**
 * Reads a `site:<post url>` result. A site: query with a path also matches pages *under* that
 * path, so when the result addresses are readable the post itself has to be among them.
 */
export function postIndexState(res, url) {
  if (!res) return null;
  if (res.state !== 'indexed') return res.state; // none | unknown | blocked
  const urls = res.urls || [];
  if (!urls.length) return 'indexed';
  const key = urlKey(url).replace(/\?.*$/, '');
  if (urls.some((u) => urlKey(u).replace(/\?.*$/, '') === key)) return 'indexed';
  return res.more || urls.length >= 10 ? 'unknown' : 'none';
}
