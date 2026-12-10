// Broken Link Checker engine. No DOM, so the same code runs in the extension page, the service
// worker (current-tab check) and Node (tests). Three jobs:
//   extractLinks()  every link, image, script, stylesheet, iframe and media file on a page
//   createChecker() the status of a URL: HTTP code, redirect chain, soft 404, parked or dead domain
//   createRun()     a whole check: crawl websites, read a list of pages, or check a list of URLs

import { bareHost, registrableDomain } from './domain.js';

export const KINDS = ['link', 'image', 'css', 'js', 'iframe', 'media'];
export const KIND_LABEL = { link: 'Link', image: 'Image', css: 'CSS', js: 'Script', iframe: 'Iframe', media: 'Media' };

/** Result categories, worst first. */
export const CAT = {
  broken: { label: 'Broken', order: 0 },
  soft: { label: 'Soft 404', order: 1 },
  error: { label: 'Timed out', order: 2 },
  blocked: { label: 'Unverified', order: 3 },
  redirect: { label: 'Redirect', order: 4 },
  ok: { label: 'OK', order: 5 },
  skipped: { label: 'Skipped', order: 6 },
};
export const isProblem = (cat) => cat === 'broken' || cat === 'soft';

export const RUN_DEFAULTS = {
  mode: 'crawl', // crawl | pages | urls
  kinds: { link: true, image: true, css: true, js: true, iframe: true, media: true },
  scope: 'all', // all | external | internal
  maxPages: 500, // per website, crawl mode
  maxDepth: 10,
  respectRobots: true,
  sitemap: true,
  subdomains: false,
  fragments: false,
  deadDomains: true,
  concurrency: 16,
  perHost: 4,
  timeout: 20000,
  exclude: [],
};

// ---------- small helpers ----------

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', reg: '®', trade: '™', raquo: '»', laquo: '«' };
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

const textOf = (html, max = 200) =>
  decodeEntities(String(html || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

function attrs(tag) {
  const out = {};
  for (const m of tag.matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    const k = m[1].toLowerCase();
    if (!(k in out)) out[k] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

export const hostOf = (url) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
};

/**
 * Identity of a URL for checking and counting: the exact address without its #fragment.
 * "www.", a trailing slash or a capital letter can be a different page on the server (one may
 * work while the other is a 404), so none of them are merged.
 */
export function urlKey(url) {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch {
    return String(url || '');
  }
}

/** Loose form, only to describe a redirect: no scheme, www, trailing slash or case. */
export function looseKey(url) {
  try {
    const u = new URL(url);
    return `${bareHost(u.hostname)}${u.port ? `:${u.port}` : ''}${u.pathname.replace(/\/+$/, '') || '/'}${u.search}`.toLowerCase();
  } catch {
    return String(url || '').toLowerCase();
  }
}

/** "example.com", "https://x.com/a#b" -> absolute http(s) URL without fragment, or null. */
export function normalizeInput(input) {
  let s = String(input || '').trim().replace(/^["'<(]+|["'>),;]+$/g, '');
  if (!s) return null;
  if (!/^https?:\/\//i.test(s)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^/]+:\d+/.test(s)) return null;
    s = `https://${s.replace(/^\/+/, '')}`;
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

/** Two hosts belong to the same website: equal without www, or (with subdomains) the same registrable domain. */
export function sameSite(a, b, subdomains = false) {
  const x = bareHost(a);
  const y = bareHost(b);
  if (!x || !y) return false;
  if (x === y) return true;
  return subdomains && registrableDomain(x) === registrableDomain(y);
}

// ---------- 1) links on a page ----------

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const REGION_TAG = { header: 'header', nav: 'nav', footer: 'footer', aside: 'sidebar' };
const REGION_ROLE = { banner: 'header', navigation: 'nav', contentinfo: 'footer', complementary: 'sidebar' };
const REGION_CLASS = [
  [/(?:^|\s)(?:site-footer|footer|page-footer|global-footer)(?:\s|$)/i, 'footer'],
  [/(?:^|\s)(?:site-header|masthead|global-header)(?:\s|$)/i, 'header'],
  [/(?:^|\s)(?:main-navigation|navbar|primary-menu|site-navigation|breadcrumbs?)(?:\s|$)/i, 'nav'],
  [/(?:^|\s)(?:sidebar|widget-area|secondary)(?:\s|$)/i, 'sidebar'],
];
const SKIP_SCHEME = /^(?:mailto|tel|sms|callto|javascript|data|blob|about|file|ftp|whatsapp|skype|viber|geo|intent|market|chrome|chrome-extension|webcal|fax|magnet):/i;
const REGION_ORDER = ['footer', 'nav', 'header', 'sidebar'];

function regionOf(name, a) {
  if (REGION_TAG[name]) return REGION_TAG[name];
  if (a.role && REGION_ROLE[a.role.toLowerCase()]) return REGION_ROLE[a.role.toLowerCase()];
  const hint = `${a.id || ''} ${a.class || ''}`;
  if (hint.trim()) for (const [re, r] of REGION_CLASS) if (re.test(hint)) return r;
  return null;
}

/** Largest candidate of a srcset ("a.jpg 1x, b.jpg 2x" -> every URL). */
const srcsetUrls = (v) =>
  String(v || '')
    .split(/,\s+(?=\S)/)
    .map((p) => p.trim().split(/\s+/)[0])
    .filter(Boolean);

/**
 * Every URL a page links to or loads.
 * -> { title, canonical, noindex, nofollow, ids: Set, links: [{ url, fragment, kind, text, rel, nofollow, position, n }],
 *      skipped: number (mailto:, tel:, javascript: …) }
 * One entry per URL and kind; `n` counts how often it appears.
 */
export function extractLinks(html, pageUrl) {
  const out = { title: '', canonical: '', noindex: false, nofollow: false, ids: new Set(), links: [], skipped: 0, refresh: '' };
  html = String(html || '');
  let base = pageUrl;
  const byKey = new Map();
  const stack = []; // { name, region }
  let anchor = null; // the <a> being read: { link, start }
  let inHead = true;

  const position = () => {
    const found = new Set(stack.map((s) => s.region).filter(Boolean));
    return REGION_ORDER.find((r) => found.has(r)) || 'content';
  };

  const add = (raw, kind, extra = {}) => {
    let v = String(raw || '').trim();
    if (!v) return null;
    if (SKIP_SCHEME.test(v)) {
      out.skipped++;
      return null;
    }
    let u;
    try {
      u = new URL(v, base);
    } catch {
      return null;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      out.skipped++;
      return null;
    }
    const fragment = u.hash ? decodeURIComponentSafe(u.hash.slice(1)) : '';
    u.hash = '';
    const url = u.href;
    const key = `${kind} ${url}`;
    const hit = byKey.get(key);
    if (hit) {
      hit.n++;
      if (!hit.text && extra.text) hit.text = extra.text;
      if (fragment && !hit.fragment) hit.fragment = fragment;
      return hit;
    }
    const link = { url, fragment, kind, text: extra.text || '', rel: extra.rel || '', nofollow: !!extra.nofollow, position: position(), n: 1 };
    byKey.set(key, link);
    out.links.push(link);
    return link;
  };

  const re = /<!--[\s\S]*?-->|<(script|style|noscript|template|textarea|title)\b([^>]*)>([\s\S]*?)<\/\1\s*>|<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
  let m;
  while ((m = re.exec(html))) {
    if (m[0].startsWith('<!--')) continue;
    if (m[1]) {
      const name = m[1].toLowerCase();
      const a = attrs(m[2] || '');
      if (name === 'script' && a.src) add(a.src, 'js');
      else if (name === 'title' && !out.title) out.title = textOf(m[3], 300);
      continue; // script / style / noscript / template content is never a link a visitor sees
    }
    const closing = m[4] === '/';
    const name = m[5].toLowerCase();
    if (closing) {
      if (name === 'a' && anchor) {
        const inner = html.slice(anchor.start, m.index);
        let text = textOf(inner);
        if (!text) {
          const img = inner.match(/<img\b[^>]*>/i);
          const alt = img ? attrs(img[0]).alt : '';
          text = alt ? `[image] ${alt.trim()}` : img ? '[image]' : '';
        }
        if (text && !anchor.link.text) anchor.link.text = text.slice(0, 200);
        anchor = null;
      }
      if (name === 'head') inHead = false;
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].name === name) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    const a = attrs(m[6] || '');
    if (a.id) out.ids.add(a.id);
    if (name === 'body') inHead = false;
    switch (name) {
      case 'base':
        if (a.href && inHead) {
          try {
            base = new URL(a.href, pageUrl).href;
          } catch {
            /* keep */
          }
        }
        break;
      case 'meta': {
        const key = (a.name || '').toLowerCase();
        if ((key === 'robots' || key === 'googlebot') && a.content) {
          const t = a.content.toLowerCase();
          if (/noindex|\bnone\b/.test(t)) out.noindex = true;
          if (/nofollow|\bnone\b/.test(t)) out.nofollow = true;
        }
        if ((a['http-equiv'] || '').toLowerCase() === 'refresh' && a.content) {
          const u = a.content.match(/url\s*=\s*['"]?([^'";]+)/i);
          if (u) {
            const l = add(u[1], 'link', { text: '[meta refresh]' });
            if (l) out.refresh = l.url;
          }
        }
        break;
      }
      case 'link': {
        const rel = (a.rel || '').toLowerCase();
        if (!a.href) break;
        if (/\bcanonical\b/.test(rel)) {
          try {
            out.canonical = new URL(a.href, base).href;
          } catch {
            /* ignore */
          }
        } else if (/\bstylesheet\b/.test(rel)) add(a.href, 'css');
        else if (/\b(?:icon|apple-touch-icon)\b/.test(rel)) add(a.href, 'image', { text: '[icon]' });
        break;
      }
      case 'a':
      case 'area':
        if (a.name) out.ids.add(a.name);
        if (a.href !== undefined) {
          const href = a.href.trim();
          if (href.startsWith('#')) {
            // Jump within the page: only the fragment can be wrong.
            const frag = decodeURIComponentSafe(href.slice(1));
            if (frag && frag !== 'top' && !frag.startsWith('!') && !frag.startsWith('/')) out.links.push({ url: '', fragment: frag, kind: 'anchor', text: '', rel: '', nofollow: false, position: position(), n: 1, self: true });
            break;
          }
          const rel = a.rel || '';
          const link = add(href, 'link', { rel, nofollow: /\b(?:nofollow|sponsored|ugc)\b/i.test(rel), text: name === 'area' ? a.alt || a.title || '' : '' });
          if (name === 'a') anchor = link ? { link, start: re.lastIndex } : null;
          if (link && !link.text && name === 'a' && (a['aria-label'] || a.title)) link.ariaText = a['aria-label'] || a.title;
        }
        break;
      case 'img': {
        const real = (v) => v && !/^data:/i.test(v.trim());
        const src = real(a.src) ? a.src : real(a['data-src']) ? a['data-src'] : real(a['data-lazy-src']) ? a['data-lazy-src'] : real(a['data-original']) ? a['data-original'] : '';
        const alt = a.alt ? a.alt.trim().slice(0, 200) : '';
        if (src) add(src, 'image', { text: alt });
        for (const s of srcsetUrls(a.srcset || a['data-srcset'])) add(s, 'image', { text: alt });
        break;
      }
      case 'source': {
        const parent = stack[stack.length - 1]?.name;
        const kind = parent === 'picture' ? 'image' : 'media';
        if (a.src) add(a.src, kind);
        for (const s of srcsetUrls(a.srcset)) add(s, kind);
        break;
      }
      case 'iframe':
      case 'frame':
        if (a.src && !/^about:/i.test(a.src)) add(a.src, 'iframe');
        break;
      case 'video':
      case 'audio':
        if (a.src) add(a.src, 'media');
        if (a.poster) add(a.poster, 'image');
        break;
      case 'embed':
        if (a.src) add(a.src, 'media');
        break;
      case 'object':
        if (a.data) add(a.data, 'media');
        break;
      case 'track':
        if (a.src) add(a.src, 'media');
        break;
      default:
    }
    if (!VOID.has(name) && !/\/\s*$/.test(m[6] || '')) stack.push({ name, region: regionOf(name, a) });
  }
  if (anchor && !anchor.link.text) anchor.link.text = textOf(html.slice(anchor.start, anchor.start + 2000));
  for (const l of out.links) {
    if (!l.text && l.ariaText) l.text = l.ariaText.slice(0, 200);
    delete l.ariaText;
  }
  return out;
}

function decodeURIComponentSafe(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

// ---------- robots.txt ----------

/** robots.txt -> rules for our crawler (group "*"), plus sitemaps. */
export function parseRobotsRules(text) {
  const groups = [];
  let current = null;
  let lastWasAgent = false;
  const sitemaps = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'user-agent') {
      if (!lastWasAgent) groups.push((current = { agents: [], rules: [] }));
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else {
      lastWasAgent = false;
      if (key === 'sitemap' && /^https?:\/\//i.test(value)) sitemaps.push(value);
      else if (current && (key === 'disallow' || key === 'allow') && value) current.rules.push({ allow: key === 'allow', value });
    }
  }
  const pick = groups.find((g) => g.agents.includes('*'));
  return { rules: pick ? pick.rules : [], sitemaps: [...new Set(sitemaps)].slice(0, 10) };
}

/** Longest matching rule wins; Allow wins a tie. Supports * and $. */
export function robotsAllows(rules, url) {
  if (!rules?.length) return true;
  let path;
  try {
    const u = new URL(url);
    path = u.pathname + u.search;
  } catch {
    return true;
  }
  let best = null;
  for (const r of rules) {
    const re = new RegExp(`^${r.value.replace(/[.+?^{}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$|\$$/, '$')}`);
    if (!re.test(path)) continue;
    if (!best || r.value.length > best.value.length || (r.value.length === best.value.length && r.allow)) best = r;
  }
  return !best || best.allow;
}

// ---------- 2) the status of one URL ----------

const CHALLENGE_TITLE = /<title[^>]*>\s*(?:just a moment|attention required|access denied|security check|verify you are human|ddos-guard|one more step|checking your browser|please wait|robot or human|are you a robot|human verification|pardon our interruption|request rejected)/i;
const CHALLENGE_BODY = /cf-browser-verification|_cf_chl_opt|__cf_chl_|cf-challenge|_Incapsula_Resource|Incapsula incident ID|px-captcha|captcha-delivery\.com|ddos-guard\.net|sgcaptcha|Sucuri WebSite Firewall|perimeterx|awswaf|akamai-bot/i;
const SOFT_TITLE = [
  /^\s*(?:error\s*)?404\b/i,
  /\b404\s*(?:[-–—|:·]|error\b|not found\b|page\b)/i,
  /\berror\s*404\b/i,
  /\bpage\s+(?:not\s+found|(?:does\s+not|doesn['’]t)\s+exist|cannot\s+be\s+found|could\s+not\s+be\s+found|no\s+longer\s+(?:exists|available))/i,
  /^\s*(?:not\s+found|nothing\s+(?:was\s+)?found|oops!?\s*(?:that\s+page)?|file\s+not\s+found)\b/i,
  /\b(?:not\s+found|page\s+missing)\s*(?:[-–—|:·]|$)/i,
  /seite\s+(?:wurde\s+)?nicht\s+gefunden|página\s+no\s+encontrada|page\s+introuvable|pagina\s+non\s+trovata|pagina\s+niet\s+gevonden|página\s+não\s+encontrada|страница\s+не\s+найдена|ページが見つかりません|找不到|페이지를\s+찾을\s+수\s+없습니다|पेज\s+नहीं\s+मिला|sayfa\s+bulunamadı/i,
];
// Pages Chrome never lets an extension read (any request fails with a CORS error in the
// extension's error list). They are not fetched: the user can open them in a tab.
const PROTECTED_URL = /^https?:\/\/(?:chromewebstore\.google\.com|chrome\.google\.com\/webstore)(?:[/?#]|$)/i;
export const isProtectedUrl = (url) => PROTECTED_URL.test(String(url || ''));

const WALLED_HOST = /(?:^|\.)(?:x\.com|twitter\.com|instagram\.com|facebook\.com|threads\.net|linkedin\.com|tiktok\.com|quora\.com)$/i;
const PARKED_HOST =/(?:^|\.)(?:sedo|sedoparking|afternic|hugedomains|buydomains|dan|bodis|parkingcrew|above|uniregistry|domainmarket|undeveloped|squadhelp|brandbucket|dynadot|parklogic|smartname|perfectdomain|domainlore|atom)\.(?:com|net|io|co|ai)$/i;
const PARKED_BODY = /this domain (?:name )?(?:is|may be) for sale|buy this domain|domain is parked|parked free|domain parking|make an offer on this domain|the domain [\w.-]+ is for sale|domain has expired|this domain has expired|renew (?:this|your) domain/i;
const STATUS_TEXT = { 400: 'Bad request', 401: 'Login required', 402: 'Payment required', 403: 'Forbidden', 404: 'Not found', 405: 'Method not allowed', 406: 'Not acceptable', 408: 'Request timeout', 410: 'Gone (removed)', 429: 'Too many requests', 451: 'Unavailable for legal reasons', 500: 'Server error', 501: 'Not implemented', 502: 'Bad gateway', 503: 'Service unavailable', 504: 'Gateway timeout', 520: 'Web server error', 521: 'Web server is down', 522: 'Connection timed out', 523: 'Origin unreachable', 524: 'Timeout', 525: 'SSL handshake failed', 526: 'Invalid SSL certificate', 530: 'Site frozen', 999: 'Request denied' };
export const statusText = (code) => STATUS_TEXT[code] || (code >= 500 ? 'Server error' : code >= 400 ? 'Client error' : code >= 300 ? 'Redirect' : code >= 200 ? 'OK' : '');

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

const isHtmlType = (ct) => !ct || /html|xhtml/i.test(ct);
const LIKELY_FILE = /\.(?:pdf|jpe?g|png|gif|webp|avif|svg|ico|bmp|tiff?|zip|rar|7z|gz|tar|mp4|webm|mov|avi|mkv|mp3|wav|ogg|m4a|docx?|xlsx?|pptx?|odt|csv|css|js|mjs|json|xml|txt|rss|atom|woff2?|ttf|eot|otf|exe|dmg|apk|msi|iso)$/i;
export const looksLikeFile = (url) => {
  try {
    return LIKELY_FILE.test(new URL(url).pathname);
  } catch {
    return false;
  }
};

async function readText(res, maxBytes) {
  if (!res.body?.getReader) {
    try {
      return (await res.text()).slice(0, maxBytes);
    } catch {
      return '';
    }
  }
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (size < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } catch {
    /* keep what arrived */
  }
  if (size >= maxBytes) reader.cancel().catch(() => {});
  const bytes = new Uint8Array(Math.min(size, maxBytes));
  let at = 0;
  for (const c of chunks) {
    const part = c.subarray(0, Math.min(c.length, bytes.length - at));
    bytes.set(part, at);
    at += part.length;
    if (at >= bytes.length) break;
  }
  const ct = res.headers.get('content-type') || '';
  let cs = /charset\s*=\s*["']?([\w-]+)/i.exec(ct)?.[1];
  if (!cs) cs = /<meta[^>]+charset\s*=\s*["']?\s*([\w-]+)/i.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 4096)))?.[1];
  try {
    return new TextDecoder(cs || 'utf-8').decode(bytes);
  } catch {
    return new TextDecoder('utf-8').decode(bytes);
  }
}

/** DNS over HTTPS: 'ok' | 'nxdomain' | 'noaddress' | null (unknown). */
async function dnsState(host, f, signal) {
  const ask = async (type) => {
    for (const url of [`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`, `https://dns.google/resolve?name=${encodeURIComponent(host)}&type=${type}`]) {
      try {
        const r = await f(url, { headers: { Accept: 'application/dns-json' }, signal: anySignal([signal, timeoutSignal(8000)]), credentials: 'omit', cache: 'no-store' });
        if (!r.ok) continue;
        return await r.json();
      } catch {
        if (signal?.aborted) return null;
      }
    }
    return null;
  };
  const a = await ask('A');
  if (!a) return null;
  if (a.Status === 3) return 'nxdomain';
  if (a.Status !== 0) return null;
  if ((a.Answer || []).some((x) => x.type === 1 || x.type === 5)) return 'ok';
  const aaaa = await ask('AAAA');
  return (aaaa?.Answer || []).some((x) => x.type === 28 || x.type === 5) ? 'ok' : 'noaddress';
}

/** RDAP: is the registrable domain registered? -> { registered: bool|null, status: [] } */
async function rdapState(domain, f, signal) {
  try {
    const r = await f(`https://rdap.org/domain/${encodeURIComponent(domain)}`, { headers: { Accept: 'application/rdap+json, application/json' }, signal: anySignal([signal, timeoutSignal(10000)]), credentials: 'omit', redirect: 'follow' });
    if (r.status === 404) return { registered: false, status: [] };
    if (!r.ok) return { registered: null, status: [] };
    const j = await r.json().catch(() => null);
    const exp = (j?.events || []).find((e) => /expiration/i.test(e.eventAction || ''))?.eventDate || null;
    return { registered: true, status: (j?.status || []).map(String), expires: exp };
  } catch {
    return { registered: null, status: [] };
  }
}

function timeoutSignal(ms) {
  if (AbortSignal.timeout) return AbortSignal.timeout(ms);
  const c = new AbortController();
  setTimeout(() => c.abort(), ms);
  return c.signal;
}
function anySignal(signals) {
  const list = signals.filter(Boolean);
  if (AbortSignal.any) return AbortSignal.any(list);
  const c = new AbortController();
  for (const s of list) {
    if (s.aborted) {
      c.abort();
      break;
    }
    s.addEventListener('abort', () => c.abort(), { once: true });
  }
  return c.signal;
}

/**
 * Checks URLs, each one once (results are cached), with a limit overall and per website.
 * opts.fetch: fetch to use (default global). opts.manualRedirects: follow redirects by hand to see
 * every hop (Node; a browser hides them, so there opts.chainOf(url, finalUrl) can supply the hops).
 */
export function createChecker(opts = {}) {
  const f = opts.fetch || globalThis.fetch.bind(globalThis);
  const timeout = opts.timeout || 20000;
  const concurrency = opts.concurrency || 16;
  const perHost = opts.perHost || 4;
  const signal = opts.signal;
  const manual = !!opts.manualRedirects;
  const deadDomains = opts.deadDomains !== false;
  const cache = new Map(); // urlKey -> Promise<result>
  const dnsCache = new Map();
  const rdapCache = new Map();

  // ----- scheduler -----
  let active = 0;
  const hostActive = new Map();
  const waiting = [];
  const pump = () => {
    for (let i = 0; i < waiting.length && active < concurrency; i++) {
      const job = waiting[i];
      if ((hostActive.get(job.host) || 0) >= perHost) continue;
      waiting.splice(i--, 1);
      active++;
      hostActive.set(job.host, (hostActive.get(job.host) || 0) + 1);
      job
        .fn()
        .then(job.resolve, job.reject)
        .finally(() => {
          active--;
          hostActive.set(job.host, hostActive.get(job.host) - 1);
          pump();
        });
    }
  };
  const schedule = (url, fn) =>
    new Promise((resolve, reject) => {
      waiting.push({ host: bareHost(hostOf(url)), fn, resolve, reject });
      pump();
    });

  const cachedDns = (host) => {
    if (!dnsCache.has(host)) dnsCache.set(host, dnsState(host, f, signal));
    return dnsCache.get(host);
  };
  const cachedRdap = (domain) => {
    if (!rdapCache.has(domain)) rdapCache.set(domain, rdapState(domain, f, signal));
    return rdapCache.get(domain);
  };

  /** One request, redirects followed. -> { status, finalUrl, chain, headers, ct, body } or { fail: 'timeout' | 'network' | 'loop' | 'stopped' } */
  async function request(url, wantBody, bodyLimit, anyType = false) {
    const chain = [];
    let current = url;
    for (let hop = 0; hop < 15; hop++) {
      const own = new AbortController();
      const timer = setTimeout(() => own.abort(), timeout);
      const sig = anySignal([signal, own.signal]);
      let res;
      try {
        res = await f(current, {
          method: 'GET',
          redirect: manual ? 'manual' : 'follow',
          credentials: 'omit',
          cache: 'no-store',
          signal: sig,
          headers: { Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8', 'Accept-Language': 'en-US,en;q=0.9' },
        });
      } catch {
        clearTimeout(timer);
        return { fail: signal?.aborted ? 'stopped' : own.signal.aborted ? 'timeout' : 'network', chain };
      }
      const status = res.status;
      if (manual && status >= 300 && status < 400 && res.headers.get('location')) {
        res.body?.cancel?.().catch(() => {});
        clearTimeout(timer);
        let next;
        try {
          next = new URL(res.headers.get('location'), current).href;
        } catch {
          return { status, finalUrl: current, chain, headers: res.headers, ct: '', body: '' };
        }
        chain.push({ url: current, code: status });
        // Exact addresses: "x.com/a" -> "www.x.com/a" -> "www.x.com/a/" is three different URLs, not a loop.
        if (chain.some((c) => c.url === next)) return { fail: 'loop', chain };
        current = next;
        continue;
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      let body = '';
      try {
        if ((anyType || isHtmlType(ct)) && status !== 204) body = await readText(res, wantBody ? bodyLimit : 262144);
        else res.body?.cancel?.().catch(() => {});
      } catch {
        /* headers are enough */
      }
      clearTimeout(timer);
      const finalUrl = res.url || current;
      if (!manual && res.redirected) {
        const hops = opts.chainOf ? opts.chainOf(url, finalUrl) : null;
        if (hops?.length) chain.push(...hops);
        else chain.push({ url, code: null });
      }
      return { status, finalUrl, chain, headers: res.headers, ct, body };
    }
    return { fail: 'loop', chain };
  }

  async function diagnoseFailure(url, r, result) {
    const host = hostOf(url);
    // A browser hides the hops of a redirect loop; the recorder (chainOf) still saw them.
    if (r.fail === 'network' && opts.chainOf) {
      const hops = opts.chainOf(url, null) || [];
      if (hops.loop || hops.length >= 8) return Object.assign(result, { cat: 'broken', reason: `Redirect loop (${hops.length}+ hops)`, chain: hops });
    }
    if (r.fail === 'loop') return Object.assign(result, { cat: 'broken', code: null, reason: `Redirect loop (${r.chain.length} hops)`, chain: r.chain });
    if (r.fail === 'timeout') return Object.assign(result, { cat: 'error', reason: `No response in ${Math.round(timeout / 1000)}s` });
    if (deadDomains) {
      const dns = await cachedDns(host);
      if (dns === 'nxdomain' || dns === 'noaddress') {
        const reg = registrableDomain(host);
        const regDns = reg !== bareHost(host) ? await cachedDns(reg) : dns;
        Object.assign(result, { cat: 'broken', dead: true, reason: dns === 'nxdomain' ? 'Domain does not exist (DNS)' : 'Domain has no IP address' });
        if (regDns === 'nxdomain' || regDns === 'noaddress') {
          const rd = await cachedRdap(reg);
          result.domain = reg;
          if (rd.registered === false) {
            result.available = true;
            result.reason = `Domain not registered: ${reg} may be available to buy`;
          } else if (rd.registered) {
            const hold = rd.status.some((s) => /hold|redemption|pending delete/i.test(s));
            result.available = false;
            result.reason = hold ? `Domain expired (${rd.status.filter((s) => /hold|redemption|pending/i.test(s)).join(', ')})` : 'Domain is registered but has no website (DNS)';
            if (rd.expires) result.expires = rd.expires;
          }
        } else if (reg !== bareHost(host)) result.reason = `Subdomain ${host} does not exist`;
        return result;
      }
      if (dns === 'ok' && url.startsWith('https:')) {
        const plain = await request(`http:${url.slice(6)}`, false, 0);
        if (!plain.fail && plain.status < 400) return Object.assign(result, { cat: 'broken', reason: 'HTTPS fails (SSL certificate error); the http:// address works' });
      }
    }
    return Object.assign(result, { cat: 'broken', reason: 'Could not connect (server down, refused or SSL error)' });
  }

  function classify(url, r, result, kind) {
    const code = r.status;
    Object.assign(result, { code, finalUrl: r.finalUrl, chain: r.chain, type: r.ct.split(';')[0] });
    const head = r.body.slice(0, 30000);
    const challenge = (r.headers.get?.('cf-mitigated') || '').includes('challenge') || CHALLENGE_TITLE.test(head.slice(0, 8000)) || (head.length < 60000 && CHALLENGE_BODY.test(head));
    const firstCode = r.chain[0]?.code;

    if (code === 999 || code === 401 || code === 402 || code === 407 || code === 429 || ((code === 403 || code === 503) && challenge) || (code < 400 && challenge && r.body.length < 60000)) {
      return Object.assign(result, { cat: 'blocked', reason: code === 401 ? 'Login required' : code === 402 ? 'Paywall or bot protection (402)' : code === 429 ? 'Rate limited (too many requests)' : 'Bot protection: the site did not let the checker in' });
    }
    if (code === 403) return Object.assign(result, { cat: 'blocked', reason: 'Forbidden (403): usually bot protection; open it to check' });
    // These sites answer 404 to every request that is not a signed-in browser tab, real or not.
    if (code >= 400 && code !== 410 && WALLED_HOST.test(hostOf(r.finalUrl))) {
      return Object.assign(result, { cat: 'blocked', reason: `${code} from ${bareHost(hostOf(r.finalUrl))}, which hides pages from checkers: use "Open in browser"` });
    }
    if (code >= 400) {
      if (code === 503 || code === 502 || code === 504 || code === 520 || code === 522 || code === 524) {
        return Object.assign(result, { cat: code === 503 ? 'error' : 'broken', reason: `${code} ${statusText(code)}` });
      }
      return Object.assign(result, { cat: 'broken', reason: `${code} ${statusText(code)}` });
    }
    if (code === 0) return Object.assign(result, { cat: 'error', reason: 'Empty response' });

    // Reached a page. Is it really the page that was linked?
    const finalHost = hostOf(r.finalUrl);
    // A parked page is short; a long page that talks about buying domains is just an article.
    const pageText = isHtmlType(r.ct) ? textOf(r.body.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ').slice(0, 200000), 6000) : '';
    if (PARKED_HOST.test(finalHost) || (pageText.length < 2500 && PARKED_BODY.test(pageText))) {
      return Object.assign(result, { cat: 'soft', parked: true, reason: PARKED_HOST.test(finalHost) ? `Parked: redirects to ${bareHost(finalHost)} (domain for sale)` : 'Parked domain or "domain for sale" page' });
    }
    if (kind === 'link' || kind === 'iframe') {
      const title = textOf(r.body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '', 200);
      const h1 = textOf(r.body.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)?.[1] || '', 200);
      if (isHtmlType(r.ct) && SOFT_TITLE.some((re) => re.test(title) || (h1 && h1.length < 60 && re.test(h1)))) {
        return Object.assign(result, { cat: 'soft', title, reason: `Soft 404: the page says "${(SOFT_TITLE.some((re) => re.test(title)) ? title : h1).slice(0, 70)}"` });
      }
      result.title = title;
      if (r.chain.length) {
        try {
          const from = new URL(url);
          const to = new URL(r.finalUrl);
          const toRoot = (to.pathname === '/' || to.pathname === '') && !to.search;
          const fromDeep = from.pathname.replace(/\/+$/, '').length > 1;
          if (toRoot && fromDeep && registrableDomain(from.hostname) === registrableDomain(to.hostname)) {
            return Object.assign(result, { cat: 'soft', reason: 'Redirects to the homepage (the page was removed)' });
          }
        } catch {
          /* fine */
        }
      }
    }
    if (r.chain.length) {
      const codes = r.chain.map((c) => c.code).filter(Boolean);
      const temp = codes.some((c) => c === 302 || c === 303 || c === 307);
      const sameish = looseKey(url) === looseKey(r.finalUrl);
      let reason = codes.length ? `${codes.join(' → ')} redirect` : 'Redirect';
      if (r.chain.length > 1) reason += ` (${r.chain.length} hops)`;
      if (sameish) reason += url.startsWith('http:') && r.finalUrl.startsWith('https:') ? ': http → https' : ': trailing slash or www';
      else if (registrableDomain(hostOf(url)) !== registrableDomain(finalHost)) reason += ` to another domain (${bareHost(finalHost)})`;
      return Object.assign(result, { cat: 'redirect', temporary: temp, reason, firstCode });
    }
    return Object.assign(result, { cat: 'ok', reason: `${code} ${statusText(code)}` });
  }

  async function run(url, kind, wantBody, bodyLimit) {
    const started = Date.now();
    const result = { url, cat: 'error', code: null, reason: '', finalUrl: url, chain: [], ms: 0, at: started };
    if (isProtectedUrl(url)) return { result: Object.assign(result, { cat: 'blocked', reason: 'Chrome Web Store page: Chrome does not let extensions check it. Use "Open in browser"' }) };
    let r = await request(url, wantBody, bodyLimit);
    // One more try for the answers that are often temporary.
    if ((r.fail && r.fail !== 'stopped' && r.fail !== 'loop') || [408, 429, 500, 502, 503, 504, 520, 522, 524].includes(r.status)) {
      await sleep(r.status === 429 ? 4000 : 1200, signal);
      if (!signal?.aborted) {
        const again = await request(url, wantBody, bodyLimit);
        if (!again.fail || r.fail) r = again;
      }
    }
    if (r.fail === 'stopped') return null;
    if (r.fail) await diagnoseFailure(url, r, result);
    else classify(url, r, result, kind);
    result.ms = Date.now() - started;
    return { result, body: r.body || '', ct: r.ct || '' };
  }

  return {
    /** Status of a URL (cached). kind: link | image | css | js | iframe | media. Resolves null when stopped. */
    check(url, kind = 'link') {
      const key = urlKey(url);
      if (!cache.has(key)) cache.set(key, schedule(url, () => run(url, kind, false, 0)).then((x) => x?.result || null));
      return cache.get(key);
    },
    /** A page with its HTML (for reading its links). Its status is cached for links to it. -> { result, body, ct } | null */
    async page(url, bodyLimit = 4_000_000) {
      const key = urlKey(url);
      const x = await schedule(url, () => run(url, 'link', true, bodyLimit));
      if (x && !cache.has(key)) cache.set(key, Promise.resolve(x.result));
      return x;
    },
    /** A result that is already known (e.g. a crawled page). */
    known(url) {
      return cache.get(urlKey(url)) || null;
    },
    forget(url) {
      cache.delete(urlKey(url));
    },
    /** Plain text fetch (robots.txt, sitemaps), outside the per-site queue limit only by the global one. */
    async text(url, limit = 5_000_000) {
      return schedule(url, async () => {
        const r = await request(url, true, limit, true);
        return r.fail || r.status >= 400 ? '' : r.body || '';
      });
    },
    stats: () => ({ active, waiting: waiting.length, cached: cache.size }),
  };
}

// ---------- 3) a whole run ----------

function excluded(url, patterns) {
  if (!patterns?.length) return false;
  const u = url.toLowerCase();
  return patterns.some((p) => {
    if (p.length > 2 && p.startsWith('/') && p.endsWith('/')) {
      try {
        return new RegExp(p.slice(1, -1), 'i').test(url);
      } catch {
        return false;
      }
    }
    return u.includes(p.toLowerCase());
  });
}

/** Text of a sitemap (or sitemap index) -> { urls, children } */
export function parseSitemap(xml) {
  const locs = (block) => [...block.matchAll(/<loc>\s*(?:<!\[CDATA\[)?\s*([^<\s\]]+)/gi)].map((m) => decodeEntities(m[1]));
  if (/<sitemapindex[\s>]/i.test(xml)) return { urls: [], children: locs(xml) };
  return { urls: locs(xml), children: [] };
}

/**
 * One check over many inputs.
 * events.onPage(page), events.onTarget(target), events.onLinks(page, links), events.onProgress(), events.onLog(text)
 * State (read it any time): run.pages (Map url -> page), run.targets (Map key -> target), run.links (array)
 */
export function createRun(options = {}, events = {}) {
  const o = { ...RUN_DEFAULTS, ...options, kinds: { ...RUN_DEFAULTS.kinds, ...(options.kinds || {}) } };
  const ctl = new AbortController();
  if (options.signal) options.signal.addEventListener('abort', () => ctl.abort(), { once: true });
  const checker = createChecker({ ...o, signal: ctl.signal, fetch: options.fetch, manualRedirects: options.manualRedirects, chainOf: options.chainOf });
  const emit = (name, ...args) => {
    try {
      events[name]?.(...args);
    } catch (e) {
      console.warn('[links]', name, e);
    }
  };

  const pages = new Map(); // urlKey -> page
  const targets = new Map(); // urlKey -> target
  const links = []; // occurrences
  const sites = new Map(); // site key -> { origin, host, robots, queued, done }
  let pageSeq = 0;
  const pending = new Set(); // promises in flight
  const track = (p) => {
    pending.add(p);
    p.finally(() => pending.delete(p));
    return p;
  };
  const counts = { pagesQueued: 0, pagesDone: 0, targetsDone: 0 };

  const wanted = (kind) => kind === 'anchor' || !!o.kinds[kind];
  const inScope = (internal) => o.scope === 'all' || (o.scope === 'internal' ? internal : !internal);

  function target(url, kind, internal) {
    const key = urlKey(url);
    let t = targets.get(key);
    if (!t) {
      t = { key, url, host: bareHost(hostOf(url)), internal, kinds: [kind], refs: 0, result: null, state: 'queued' };
      targets.set(key, t);
    } else if (!t.kinds.includes(kind)) t.kinds.push(kind);
    return t;
  }

  function settle(t, result) {
    if (!result) return; // stopped
    t.result = result;
    t.state = 'done';
    counts.targetsDone++;
    emit('onTarget', t);
    emit('onProgress');
  }

  function checkTarget(t, kind) {
    if (t.state !== 'queued') return;
    if (excluded(t.url, o.exclude)) {
      t.state = 'done';
      t.result = { url: t.url, cat: 'skipped', reason: 'Excluded by your filter', chain: [], code: null };
      counts.targetsDone++;
      emit('onTarget', t);
      return;
    }
    t.state = 'checking';
    track(checker.check(t.url, kind).then((r) => settle(t, r)));
  }

  function siteOf(url) {
    const host = bareHost(hostOf(url));
    const key = o.subdomains ? registrableDomain(host) : host;
    return sites.get(key) || null;
  }

  /** Adds a page to read. Crawl mode: also its depth and the page it was found on. */
  function addPage(url, depth, from, site) {
    const key = urlKey(url);
    if (pages.has(key)) return pages.get(key);
    const page = { id: ++pageSeq, key, url, depth, from: from || '', site: site?.key || '', state: 'queued', result: null, title: '', linkCount: 0, problems: 0 };
    pages.set(key, page);
    counts.pagesQueued++;
    if (site) site.queued++;
    track(readPage(page, site));
    return page;
  }

  async function readPage(page, site) {
    page.state = 'reading';
    emit('onPage', page);
    const x = await checker.page(page.url);
    if (!x) return; // stopped
    page.result = x.result;
    page.state = 'done';
    counts.pagesDone++;
    if (site) site.done++;
    // The crawled page answers for every link to it.
    const t = targets.get(page.key);
    if (t && t.state !== 'done') settle(t, x.result);

    const okPage = ['ok', 'redirect'].includes(x.result.cat) && isHtmlType(x.ct) && x.body;
    if (!okPage) {
      emit('onPage', page);
      emit('onProgress');
      return;
    }
    const base = x.result.finalUrl || page.url;
    // Crawl: a redirect is a page of its own. Its target is read as one more page (once), so the
    // links on it are not counted twice.
    if (site && urlKey(base) !== page.key) {
      page.redirectsTo = base;
      if (sameSite(hostOf(base), site.host, o.subdomains) && !pages.has(urlKey(base)) && site.queued < o.maxPages && (!o.respectRobots || robotsAllows(site.rules, base))) {
        target(base, 'link', true);
        addPage(base, page.depth, page.url, site);
      }
      emit('onPage', page);
      emit('onProgress');
      return;
    }
    const data = extractLinks(x.body, base);
    page.title = data.title;
    page.noindex = data.noindex;
    if (o.fragments) page.ids = data.ids;
    const pageHost = hostOf(base);
    const found = [];
    for (const l of data.links) {
      if (l.self) {
        if (o.fragments && !data.ids.has(l.fragment)) found.push({ page: page.key, url: page.url, kind: 'anchor', text: `#${l.fragment}`, fragment: l.fragment, rel: '', nofollow: false, position: l.position, internal: true, n: 1, badFragment: true });
        continue;
      }
      if (!wanted(l.kind)) continue;
      const internal = sameSite(hostOf(l.url), pageHost, o.subdomains);
      if (!inScope(internal)) continue;
      found.push({ page: page.key, url: l.url, kind: l.kind, text: l.text, fragment: l.fragment, rel: l.rel, nofollow: l.nofollow, position: l.position, internal, n: l.n });
    }
    page.linkCount = found.length;
    for (const l of found) {
      links.push(l);
      if (l.kind === 'anchor') continue;
      const t = target(l.url, l.kind, l.internal);
      t.refs++;
      // Crawl: internal pages are read anyway, and the read gives their status.
      const crawlable = o.mode === 'crawl' && site && l.kind === 'link' && l.internal && !looksLikeFile(l.url) && page.depth < o.maxDepth && sameSite(hostOf(l.url), site.host, o.subdomains);
      if (crawlable && !pages.has(t.key) && site.queued < o.maxPages && !excluded(l.url, o.exclude) && (!o.respectRobots || robotsAllows(site.rules, l.url))) {
        addPage(l.url, page.depth + 1, page.url, site);
        continue;
      }
      if (pages.has(t.key)) {
        const p = pages.get(t.key);
        if (p.state === 'done' && p.result) {
          if (t.state !== 'done') settle(t, p.result);
        }
        continue; // settled when that page is read
      }
      checkTarget(t, l.kind);
    }
    emit('onLinks', page, found);
    emit('onPage', page);
    emit('onProgress');
  }

  async function startSite(input) {
    const url = normalizeInput(input);
    if (!url) return;
    const u = new URL(url);
    const host = bareHost(u.hostname);
    const key = o.subdomains ? registrableDomain(host) : host;
    if (sites.has(key)) return;
    const site = { key, host, origin: u.origin, rules: [], queued: 0, done: 0, sitemapUrls: 0 };
    sites.set(key, site);
    emit('onLog', `Reading robots.txt of ${host}`);
    const robots = await checker.text(`${u.origin}/robots.txt`, 500000);
    const parsed = parseRobotsRules(/<html|<!doctype/i.test(robots.slice(0, 500)) ? '' : robots);
    if (o.respectRobots) site.rules = parsed.rules;
    // Start page: the address given (a section of the site can be crawled too).
    const start = u.pathname === '/' || !u.pathname ? `${u.origin}/` : url;
    target(start, 'link', true);
    addPage(start, 0, '', site);
    if (o.sitemap && !ctl.signal.aborted) track(seedSitemap(site, parsed.sitemaps.length ? parsed.sitemaps : [`${u.origin}/sitemap.xml`, `${u.origin}/sitemap_index.xml`]));
  }

  async function seedSitemap(site, roots) {
    const seen = new Set();
    let budget = 12;
    const queue = [...roots];
    while (queue.length && budget-- > 0 && site.queued < o.maxPages && !ctl.signal.aborted) {
      const sm = queue.shift();
      if (seen.has(sm)) continue;
      seen.add(sm);
      const xml = await checker.text(sm, 20_000_000);
      if (!xml || !/<(?:urlset|sitemapindex)[\s>]/i.test(xml.slice(0, 3000))) continue;
      const { urls, children } = parseSitemap(xml);
      queue.push(...children.filter((c) => !/image|video|news/i.test(c)));
      for (const url of urls) {
        if (site.queued >= o.maxPages) break;
        if (!sameSite(hostOf(url), site.host, o.subdomains) || looksLikeFile(url) || excluded(url, o.exclude)) continue;
        if (o.respectRobots && !robotsAllows(site.rules, url)) continue;
        if (pages.has(urlKey(url))) continue;
        site.sitemapUrls++;
        const t = target(url, 'link', true);
        t.fromSitemap = true;
        addPage(url, 1, '(sitemap)', site);
      }
    }
  }

  async function start(inputs) {
    const list = [...new Set((inputs || []).map(normalizeInput).filter(Boolean))];
    if (o.mode === 'urls') {
      for (const url of list) {
        const t = target(url, 'link', false);
        t.input = true;
        t.refs++;
        checkTarget(t, 'link');
      }
    } else if (o.mode === 'pages') {
      for (const url of list) {
        const t = target(url, 'link', true);
        t.input = true;
        addPage(url, 0, '', null);
      }
    } else {
      for (const url of list) await startSite(url);
    }
    // Wait until nothing new appears.
    while (pending.size && !ctl.signal.aborted) await Promise.race([...pending]).catch(() => {});
    if (!ctl.signal.aborted) {
      // Internal links that were queued for crawling but never read (limit reached): check them now.
      for (const t of targets.values()) if (t.state === 'queued') checkTarget(t, t.kinds[0]);
      while (pending.size && !ctl.signal.aborted) await Promise.race([...pending]).catch(() => {});
    }
    if (o.fragments && !ctl.signal.aborted) {
      for (const l of links) {
        if (!l.fragment || l.kind !== 'link' || l.badFragment) continue;
        const p = pages.get(urlKey(l.url));
        if (p?.ids && !p.ids.has(l.fragment)) l.badFragment = true;
      }
    }
    for (const p of pages.values()) delete p.ids;
    emit('onProgress');
    return { stopped: ctl.signal.aborted };
  }

  return {
    options: o,
    pages,
    targets,
    links,
    sites,
    counts,
    checker,
    start,
    stop: () => ctl.abort(),
    get stopped() {
      return ctl.signal.aborted;
    },
  };
}

/** Problems per page, after a run (or during it). */
export function pageProblems(page, links, targets) {
  let n = 0;
  for (const l of links) {
    if (l.page !== page.key) continue;
    if (l.badFragment) n++;
    else if (l.kind !== 'anchor' && isProblem(targets.get(urlKey(l.url))?.result?.cat)) n++;
  }
  return n;
}
