// New-post suggestions for broken blog links, shared by the popup job and the full page.
//
// For every broken blog link, the newest posts of that same site are read, and one is suggested
// to link instead. A suggestion is only ever shown after it passed every check below:
//   - same site as the broken link (www. or not; never another domain or subdomain),
//   - opened right now and answered 200 (a redirect counts only when it ends on the same site,
//     with 200, and then the final address is the one suggested),
//   - not a soft 404, not a parked page, not marked noindex, not the broken URL itself or any
//     other broken URL of the check.
// Priority among the posts that pass: indexed in Google, then the same topic, then the newest.

import { createChecker, hostOf, isProblem, looksLikeFile, urlKey } from './links.js';
import { findPosts, isPostUrl, postIndexState, postQuery } from './blog.js';
import { bareHost } from './domain.js';

export const MAX_SUGGEST_SITES = 25;
const POSTS_PER_SITE = 10;
const INDEX_CHECKS_PER_SITE = 5;

const STOP = new Set(
  'the and for with from that this your you are how what why when who which into about over than then them they our out not all can its was were has have had will just more most some best top guide guides tips ways step steps complete ultimate blog blogs post posts page pages html htm php amp www com net org new news category tag'.split(' ')
);

/** Topic words of a URL or title: "best-seo-tools-2024" -> ["seo", "tools"]. */
export function topicWords(text) {
  let s = String(text || '');
  try {
    s = decodeURIComponent(s);
  } catch {
    /* keep */
  }
  return [...new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 && !/^\d+$/.test(w) && !STOP.has(w)))];
}

const slugOf = (url) => {
  try {
    return new URL(url).pathname.split('/').filter(Boolean).pop() || '';
  } catch {
    return '';
  }
};

/** Same site: the same host, with or without "www.". A subdomain or another domain is not. */
export function sameHost(a, b) {
  const x = bareHost(hostOf(a));
  const y = bareHost(hostOf(b));
  return !!x && x === y;
}

const NOT_BLOG_HOST = /(?:^|\.)(?:apple\.com|google\.com|youtube\.com|youtu\.be|x\.com|twitter\.com|facebook\.com|instagram\.com|linkedin\.com|tiktok\.com|pinterest\.com|github\.com|amazon\.[a-z.]+|wikipedia\.org|reddit\.com|quora\.com|clutch\.co|g2\.com|goodfirms\.co|trustpilot\.com)$/i;

/** Is this URL a blog post that a newer post could replace? */
export function isBlogLink(url, kind = 'link') {
  if (kind !== 'link' || looksLikeFile(url)) return false;
  try {
    const u = new URL(url);
    if (u.pathname.replace(/\/+$/, '') === '' || NOT_BLOG_HOST.test(u.hostname)) return false;
    // A post slug is words: "how-to-fix-404-errors". "id6775951752" or "p=123" is not.
    const slug = slugOf(url);
    let plain = slug;
    try {
      plain = decodeURIComponent(slug);
    } catch {
      /* keep */
    }
    return isPostUrl(url) && /\p{L}{2,}[-_]\p{L}/u.test(plain) && topicWords(slug).length > 0;
  } catch {
    return false;
  }
}

/** Should this result get a suggestion? Broken or soft 404, a blog post, and the site is alive. */
export const wantsSuggestion = (url, kind, result) => !!result && isProblem(result.cat) && !result.dead && isBlogLink(url, kind);

const INDEX_RANK = { indexed: 0, unknown: 1, unchecked: 1, blocked: 1, none: 2 };

function cmp(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/**
 * The best replacement for one broken URL among verified posts of its site (newest first).
 * Only posts of the same site that passed the live check may be passed in; this checks the site
 * again anyway, so a wrong domain can never come out.
 */
export function pickPost(brokenUrl, posts) {
  // Words of the site's own name ("css" on css-tricks.com) are in every post, so they say nothing.
  const own = new Set(topicWords(hostOf(brokenUrl).replace(/\.[a-z]+$/i, '')));
  const want = topicWords(new URL(brokenUrl).pathname).filter((w) => !own.has(w));
  let best = null;
  posts.forEach((p, i) => {
    if (urlKey(p.url) === urlKey(brokenUrl) || !sameHost(p.url, brokenUrl)) return;
    const have = new Set(topicWords(`${p.title} ${slugOf(p.url)}`));
    const match = want.filter((w) => have.has(w));
    const score = [INDEX_RANK[p.index || 'unchecked'] ?? 1, -match.length, i];
    if (!best || cmp(score, best.score) < 0) best = { p, match, score };
  });
  if (!best) return null;
  const { p, match } = best;
  const why = [p.index === 'indexed' ? 'Indexed in Google' : p.index === 'none' ? 'Not indexed yet' : 'Index not checked', match.length ? `same topic: ${match.slice(0, 4).join(', ')}` : best.score[2] === 0 ? 'newest post' : 'recent post', 'opens with 200'];
  return { url: p.url, title: p.title || '', date: p.date || null, index: p.index || 'unchecked', code: p.code || 200, why: why.join(' · ') };
}

/**
 * Live check of a site's posts. Returns the posts that may be suggested, each with its final,
 * working address. `bad` holds every URL the check found broken (never suggested).
 */
export async function verifyPosts(posts, siteUrl, { checker, bad = new Set() } = {}) {
  const out = [];
  const seen = new Set();
  const checked = await Promise.all(
    posts.map(async (p) => {
      if (!p?.url || p.noindex || !sameHost(p.url, siteUrl) || bad.has(urlKey(p.url))) return null;
      const r = await checker.check(p.url, 'link');
      return r ? { p, r } : null;
    })
  );
  for (const x of checked) {
    if (!x) continue;
    const { p, r } = x;
    const finalUrl = r.finalUrl || p.url;
    const works = (r.cat === 'ok' || r.cat === 'redirect') && r.code >= 200 && r.code < 300;
    if (!works || !sameHost(finalUrl, siteUrl) || bad.has(urlKey(finalUrl))) continue;
    // A post that now redirects to the homepage or a category page is not a post any more.
    if (new URL(finalUrl).pathname.replace(/\/+$/, '') === '') continue;
    const key = urlKey(finalUrl);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ ...p, url: finalUrl, original: finalUrl !== p.url ? p.url : undefined, code: r.code, title: p.title || r.title || '' });
  }
  return out;
}

/**
 * Adds `suggestion` (or `suggestNote`) to each entry of `list` that wants one.
 * list: [{ url, kind or kinds, result }]: crawl targets work as they are (changed in place)
 * opts: { signal, createGoogleTab, indexCheck, checkerOptions, onProgress(done, total, log), onCaptcha(on) }
 */
export async function suggestReplacements(list, opts = {}) {
  const { signal } = opts;
  const progress = opts.onProgress || (() => {});
  const wanted = list.filter((t) => wantsSuggestion(t.url, t.kind || t.kinds?.[0] || 'link', t.result));
  for (const t of list) {
    t.blog = wanted.includes(t);
    if (!t.blog) {
      t.suggestion = null;
      t.suggestNote = '';
    }
  }
  if (!wanted.length) return;

  // Every URL this check found broken: none of them may ever be suggested.
  const bad = new Set(list.filter((t) => t.result && (isProblem(t.result.cat) || t.result.dead)).map((t) => urlKey(t.url)));
  const bySite = new Map();
  for (const t of wanted) {
    const site = bareHost(hostOf(t.url));
    if (!bySite.has(site)) bySite.set(site, []);
    bySite.get(site).push(t);
  }
  const sites = [...bySite.keys()].sort((a, b) => bySite.get(b).length - bySite.get(a).length);
  for (const s of sites.slice(MAX_SUGGEST_SITES)) {
    for (const t of bySite.get(s)) Object.assign(t, { suggestion: null, suggestNote: 'Not looked up (more than 25 sites in one check)' });
  }
  const total = Math.min(sites.length, MAX_SUGGEST_SITES);
  progress(0, total, '');

  const checker = createChecker({ concurrency: 8, perHost: 3, timeout: 15000, deadDomains: false, signal, ...(opts.checkerOptions || {}) });
  let google = null;
  try {
    for (let i = 0; i < total; i++) {
      if (signal?.aborted) return;
      const site = sites[i];
      const items = bySite.get(site);
      const siteUrl = items[0].url;
      progress(i, total, `Finding newer posts on ${site}`);
      const found = await findPosts(hostOf(siteUrl), { count: POSTS_PER_SITE, signal }).catch(() => null);
      if (signal?.aborted) return;
      let note = '';
      let posts = [];
      if (!found || found.error) {
        note = !found ? 'Could not read the site' : found.error === 'down' ? 'The site is down' : found.error === 'blocked' ? 'The site blocks automatic checks' : 'No blog posts found on the site';
      } else if (found.redirectedTo && !(found.posts || []).some((p) => sameHost(p.url, siteUrl))) {
        note = `The site now redirects to ${found.redirectedTo}: no post of the same site to suggest`;
      } else {
        progress(i, total, `Opening the newest posts of ${site}`);
        posts = await verifyPosts(found.posts || [], siteUrl, { checker, bad });
        if (!posts.length) note = 'No working post of the same site was found';
      }
      if (posts.length && opts.indexCheck && opts.createGoogleTab) {
        google ||= opts.createGoogleTab({ onCaptcha: (on) => opts.onCaptcha?.(on) });
        let indexed = 0;
        for (const p of posts.slice(0, INDEX_CHECKS_PER_SITE)) {
          if (signal?.aborted) return;
          progress(i, total, `Google index: ${p.url.replace(/^https?:\/\/(www\.)?/, '')}`);
          const res = await google.search(postQuery(p.url), signal || new AbortController().signal);
          if (!res) return;
          p.index = postIndexState(res, p.url) || 'unknown';
          if (p.index === 'indexed' && ++indexed >= 2) break;
        }
      }
      for (const t of items) {
        t.suggestion = posts.length ? pickPost(t.url, posts) : null;
        t.suggestNote = t.suggestion ? '' : note || 'No other post of the same site was found';
      }
      progress(i + 1, total, '');
    }
  } finally {
    await google?.close();
    opts.onCaptcha?.(false);
  }
}
