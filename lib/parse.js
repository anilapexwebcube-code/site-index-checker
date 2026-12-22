// Turns pasted text or tab URLs into clean `site:` targets and search URLs.
// Shared by the popup (live preview) and the service worker (opening tabs).

export const ENGINES = {
  google: { name: 'Google', url: (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}` },
  bing: { name: 'Bing', url: (q) => `https://www.bing.com/search?q=${encodeURIComponent(q)}` },
};

export const DEFAULTS = {
  engine: 'google',
  stripWww: true,
  domainOnly: false,
  group: true,
  newWindow: false,
  privateWindow: true, // Google/Bing searches open in a private window (lib/private-window.js)
  delay: 1000,
  // @store-only buster: false,
  buster: true, // @store-line Google's captcha: let the Buster extension try it (2 tries, then it's the user's)
};

export const MAX_ITEMS = 500;
export const BIG_BATCH = 30;

// Unicode-aware hostname with a real TLD (or punycode TLD). An optional leading
// "*." is kept because `site:*.example.com` is a common subdomain check.
const HOST_RE =
  /^(?:\*\.)?(?:[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]{0,61}[\p{L}\p{M}\p{N}])?\.)+(?:\p{L}[\p{L}\p{M}]{1,62}|xn--[a-z0-9-]{1,59})$/u;

export function withDefaults(settings) {
  const s = { ...DEFAULTS, ...(settings || {}) };
  if (!ENGINES[s.engine]) s.engine = DEFAULTS.engine;
  s.delay = Math.min(Math.max(Number(s.delay) || 0, 0), 5000);
  return s;
}

/** "https://www.Example.com/blog/?a=1#x" -> "example.com/blog" (null if not a website). */
export function toTarget(raw, opts = DEFAULTS) {
  const s = String(raw ?? '')
    .trim()
    .replace(/^["'`<([{]+/, '')
    .replace(/["'`>)\]},;.]+$/, '')
    .replace(/^site:\s*/i, '')
    .replace(/^[a-z][a-z\d+.-]*:\/\//i, '')
    .replace(/^\/\//, '');

  const m = s.match(/^([^/?#\\\s]+)([^?#\s]*)/);
  if (!m) return null;

  let host = m[1]
    .replace(/^[^@]*@/, '')
    .replace(/:\d*$/, '')
    .replace(/\.$/, '')
    .toLowerCase();
  if (opts.stripWww && /^www\d{0,3}\.[^.]+\./.test(host)) host = host.replace(/^www\d{0,3}\./, '');
  if (host.length > 253 || !HOST_RE.test(host)) return null;

  const path = opts.domainOnly ? '' : m[2].replace(/\/+$/, '');
  return host + path;
}

/** Likely domain typos that can be explained with a safe corrected-domain suggestion. */
export function diagnoseInput(text, opts = DEFAULTS) {
  const source = String(text ?? '');
  const issues = [];
  const seen = new Set();
  const add = (input, kind, domain, parts = input.split(/\s+/)) => {
    const key = `${kind}\0${input}\0${domain}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({ input, kind, domain, parts });
  };

  const spaced = /[\p{L}\p{N}*.-]+(?:\s*\.\s*[\p{L}\p{N}*.-]+)+/gu;
  for (const match of source.matchAll(spaced)) {
    const input = match[0];
    if (!/\s/.test(input)) continue;
    if (match.index > 0 && /[\p{L}\p{N}.-]/u.test(source[match.index - 1])) continue;

    const start = Math.max(source.lastIndexOf('\n', match.index), source.lastIndexOf(',', match.index), source.lastIndexOf(';', match.index), source.lastIndexOf('|', match.index)) + 1;
    let prefix = source.slice(start, match.index).replace(/^[a-z][a-z\d+.-]*:\/\//i, '').replace(/^\/\//, '');
    if (/[/?#]/.test(prefix)) continue;

    const normalized = input.replace(/\s+/g, '').replace(/\.{2,}/g, '.');
    const domain = toTarget(normalized, opts);
    if (domain) add(input, /\.{2,}/.test(input.replace(/\s+/g, '')) ? 'extra dots' : 'extra space', domain);
  }

  const separatedLabels = /([^\s,;|]+)(\s+)([^\s,;|]+)/gu;
  for (const match of source.matchAll(separatedLabels)) {
    const [, left, , right] = match;
    if (/\s\./.test(match[0]) || /\.\s/.test(match[0])) continue;
    if (/^\d+[.)]?$/.test(left) || !/[\p{L}\p{N}]/u.test(left)) continue;
    if (toTarget(left, opts) || !toTarget(right, opts)) continue;
    const domain = toTarget(`${left}${right}`, opts);
    if (domain) add(`${left} ${right}`, 'possible extra space', domain, [left, right]);
  }

  for (const token of source.split(/[\s,;|]+/)) {
    if (!token) continue;
    const cleaned = token.replace(/^["'`<([{]+/, '').replace(/["'`>)\]},;]+$/, '');
    const host = cleaned
      .replace(/^site:\s*/i, '')
      .replace(/^[a-z][a-z\d+.-]*:\/\//i, '')
      .replace(/^\/\//, '')
      .split(/[/?#\s]/)[0]
      .replace(/^[^@]*@/, '')
      .replace(/:\d*$/, '');
    if (!/\.{2,}/.test(host) && !host.startsWith('.')) continue;
    const normalized = token
      .replace(/\.{2,}/g, '.')
      .replace(/^((?:site:\s*)?(?:[a-z][a-z\d+.-]*:\/\/)?)(\.+)/i, '$1');
    const domain = toTarget(normalized, opts);
    if (domain) add(token, 'extra dots', domain);
  }
  return issues;
}

/** Splits pasted text (lines, commas, tabs, spaces) into unique targets. */
export function parseList(text, opts = DEFAULTS) {
  const items = [];
  const invalid = [];
  const seen = new Set();
  let dupes = 0;

  for (const token of String(text ?? '').split(/[\s,;|]+/)) {
    if (!token || /^site:$/i.test(token)) continue;
    if (!/[\p{L}\p{N}]/u.test(token) || /^\d+[.)]?$/.test(token)) continue; // bullets / numbering
    const target = toTarget(token, opts);
    if (!target) {
      invalid.push(token);
      continue;
    }
    if (seen.has(target)) {
      dupes++;
      continue;
    }
    seen.add(target);
    items.push(target);
  }
  return { items, invalid, dupes };
}

export const siteQuery = (target) => `site:${target}`;

export function searchUrl(target, engine) {
  return (ENGINES[engine] || ENGINES.google).url(siteQuery(target));
}

/** True for Google/Bing result pages, which should never be wrapped in another site: search. */
export function isSearchPage(url) {
  try {
    const u = new URL(url);
    if (/(^|\.)google\.[a-z.]+$/.test(u.hostname)) return u.pathname === '/search' || u.pathname.startsWith('/sorry');
    if (/(^|\.)bing\.com$/.test(u.hostname)) return u.pathname === '/search';
    return false;
  } catch {
    return false;
  }
}

/** Target for an open tab, or null if the tab isn't a regular website. */
export function tabTarget(url, opts) {
  if (!/^https?:\/\//i.test(url || '') || isSearchPage(url)) return null;
  return toTarget(url, opts);
}
