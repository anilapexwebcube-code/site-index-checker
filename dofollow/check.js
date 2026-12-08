// Loads a page in the background (plain fetch, no tab) and reports how it links to the target.
// Needs lib/core.js loaded first (global DFNF).

const { DFNF } = globalThis;

const TIMEOUT_MS = 25000;
const MAX_BYTES = 6 * 1024 * 1024;

export function normalizeUrl(input) {
  let s = String(input || '').trim().replace(/^["'<]+|["'>]+$/g, '');
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^/]+:\d+/.test(s)) return null;
    s = 'https://' + s.replace(/^\/+/, '');
  }
  try {
    const u = new URL(s);
    if (!u.hostname.includes('.')) return null;
    u.hash = '';
    return u.href;
  } catch {
    return null;
  }
}

function sniffCharset(bytes, contentType) {
  const fromHeader = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType || '');
  if (fromHeader) return fromHeader[1];
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return 'utf-8';
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 4096));
  const fromMeta = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(head);
  return fromMeta ? fromMeta[1] : 'utf-8';
}

function decode(bytes, contentType) {
  try {
    return new TextDecoder(sniffCharset(bytes, contentType)).decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

async function readBody(res) {
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  while (size < MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
  }
  if (size >= MAX_BYTES) reader.cancel().catch(() => {});
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.length;
  }
  return bytes;
}

async function fetchPage(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      credentials: 'omit',
      cache: 'no-store',
      signal: ctrl.signal,
      headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
    });
    const contentType = res.headers.get('content-type') || '';
    const isHtml = !contentType || /html|xml|text\/plain/i.test(contentType);
    const bytes = isHtml ? await readBody(res) : new Uint8Array(0);
    return {
      http: res.status,
      finalUrl: res.url || url,
      contentType,
      isHtml,
      xRobots: res.headers.get('x-robots-tag') || '',
      html: decode(bytes, contentType),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Pages are only read, never run, but Chrome still reports every inline handler it meets while
 * parsing (onclick="…", onload="…") as a blocked Content Security Policy violation on the
 * extension's Errors page. Renaming those attributes first keeps the log clean; links, rel
 * values and text are not touched.
 */
function disarm(html) {
  return html.replace(/(\s)on([a-z]{3,24}\s*=)/gi, '$1data-dfnf-on$2');
}

const BLOCK_STATUS = new Set([401, 403, 406, 429, 503]);
const CHALLENGE_RE = /just a moment|attention required|access denied|verify(ing)? (that )?you are (a )?human|captcha|are you a robot|checking your browser/i;

/**
 * Turns collected links into the row result.
 * data: { links, page } from DFNF.collect; meta: { http, finalUrl, url, xRobots, method }.
 */
export function buildResult(data, target, meta) {
  const x = DFNF.xRobotsFlags(meta.xRobots);
  const pageNofollow = data.page.nofollow || x.nofollow;
  const noindex = data.page.noindex || x.noindex;
  const pageHost = new URL(meta.finalUrl).hostname;

  let extFollow = 0;
  let extNofollow = 0;
  for (const l of data.links) {
    if (DFNF.sameSite(l.host, pageHost)) continue;
    if (DFNF.isFollow(l, pageNofollow)) extFollow++;
    else extNofollow++;
  }

  const result = {
    http: meta.http,
    finalUrl: meta.finalUrl,
    redirected: stripSlash(meta.finalUrl) !== stripSlash(meta.url),
    method: meta.method,
    title: data.page.title,
    robots: [data.page.metaRobots, meta.xRobots ? `X-Robots-Tag: ${meta.xRobots}` : ''].filter(Boolean).join(' | '),
    pageNofollow,
    noindex,
    totalLinks: data.links.length,
    extFollow,
    extNofollow,
    matches: [],
    status: 'scanned',
    notes: [],
  };

  if (target) {
    let found = [];
    for (const l of data.links) {
      const m = DFNF.matchTarget(l.href, target);
      if (m) found.push({ ...l, exact: m === 2 });
    }
    // With a target URL (not just a domain), prefer links to that exact URL.
    if (target.path) {
      const exact = found.filter((l) => l.exact);
      if (exact.length) found = exact;
      else if (found.length) result.notes.push('Links to your domain, but not to the exact target URL');
    }
    result.matches = found.map((l) => ({
      href: l.href,
      rel: l.rel,
      relLabel: DFNF.relLabel(l),
      follow: DFNF.isFollow(l, pageNofollow),
      text: l.text,
      image: l.image,
    }));
    const follow = result.matches.filter((l) => l.follow).length;
    if (!result.matches.length) result.status = 'notfound';
    else if (follow === result.matches.length) result.status = 'dofollow';
    else if (follow === 0) result.status = 'nofollow';
    else result.status = 'mixed';
    if (result.matches.length && pageNofollow) result.notes.push('Page-level nofollow (robots meta / X-Robots-Tag) makes every link nofollow');
  }

  if (noindex) result.notes.push('Page is noindex, so its links pass no value');
  if (result.redirected) result.notes.push('Redirected to ' + meta.finalUrl);
  if (data.page.canonical) {
    try {
      const canon = new URL(data.page.canonical, meta.finalUrl);
      if (!DFNF.sameSite(canon.hostname, pageHost)) result.notes.push('Canonical points to another domain: ' + canon.hostname);
    } catch { /* ignore a broken canonical */ }
  }
  return result;
}

const stripSlash = (u) => String(u).replace(/^https?:\/\/(www\.)?/i, '').replace(/\/+$/, '');

function errorResult(status, note, extra = {}) {
  return { status, notes: [note], matches: [], method: 'fetch', ...extra };
}

/** One page, fetched in the background. Never throws. */
export async function checkPage(url, target) {
  let page;
  for (let attempt = 0; ; attempt++) {
    try {
      page = await fetchPage(url);
      break;
    } catch (e) {
      if (attempt === 0) continue;
      const timeout = e && e.name === 'AbortError';
      return errorResult('error', timeout ? 'Timed out (no response in 25s)' : 'Could not load the page (DNS, SSL or connection error)');
    }
  }

  const base = { http: page.http, finalUrl: page.finalUrl };
  if (!page.isHtml) return errorResult('error', `Not a web page (${page.contentType.split(';')[0]})`, base);

  let data = null;
  if (page.html) {
    const doc = new DOMParser().parseFromString(disarm(page.html), 'text/html');
    data = DFNF.collect(doc, page.finalUrl);
  }

  if (page.http >= 400) {
    // Some servers answer bots with 403/503 but still send the real page; trust a link we can see.
    if (data && target && data.links.some((l) => DFNF.matchTarget(l.href, target))) {
      const r = buildResult(data, target, { ...page, url, method: 'fetch' });
      r.notes.unshift(`Server answered HTTP ${page.http}`);
      return r;
    }
    if (BLOCK_STATUS.has(page.http)) return errorResult('blocked', `Blocked the background check (HTTP ${page.http}). Use Deep check.`, base);
    return errorResult('error', `HTTP ${page.http}${page.http === 404 || page.http === 410 ? ' (page not found)' : ''}`, base);
  }

  if (!data) return errorResult('error', 'Empty response', base);

  const result = buildResult(data, target, { ...page, url, method: 'fetch' });
  if (result.status === 'notfound') {
    if (CHALLENGE_RE.test(data.page.title) && data.links.length < 15) {
      return errorResult('blocked', 'Bot protection page. Use Deep check.', base);
    }
    if (data.links.length < 3) result.notes.unshift('Page has almost no links in its HTML (may be built with JavaScript). Try Deep check.');
  }
  return result;
}
