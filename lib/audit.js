// Site audit checks that run from an extension page (needs host access to fetch any site).
// Every check is best-effort: a failed lookup is recorded as "unknown", never thrown.

import { bareHost, isPlatformSite, registrableDomain, tldOf } from './domain.js';

export const AUDIT_DEFAULTS = {
  live: true, // homepage status, redirects, HTTPS, speed, page signals, robots.txt
  whois: true, // registry (RDAP): expiry, creation date, registrar, status
  activity: true, // last post date (RSS / WordPress / sitemap)
  sitemap: true, // URLs listed in the sitemap
  index: true, // Google site: indexed pages (uses a Google tab)
  history: false, // Wayback Machine first capture (slow)
  concurrency: 5,
  googleDelay: 3000,
  inactiveDays: 180,
};

const DAY = 86400000;

// ---------- fetch helpers ----------

async function readBody(res, maxBytes) {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.length;
    if (size >= maxBytes) {
      reader.cancel().catch(() => {});
      break;
    }
  }
  const out = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

async function gunzipIfNeeded(bytes) {
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** GET with timeout, size cap and cancellation. Never throws. */
export async function get(url, { timeout = 15000, maxBytes = 1_500_000, accept, signal } = {}) {
  const ctrl = new AbortController();
  const cancel = () => ctrl.abort();
  signal?.addEventListener('abort', cancel);
  const timer = setTimeout(cancel, timeout);
  const t0 = performance.now();
  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      credentials: 'omit',
      redirect: 'follow',
      cache: 'no-store',
      headers: accept ? { accept } : undefined,
    });
    const raw = await readBody(res, maxBytes);
    const bytes = await gunzipIfNeeded(raw);
    return {
      truncated: raw.length >= maxBytes,
      ok: res.ok,
      status: res.status,
      url: res.url || url,
      redirected: res.redirected,
      headers: res.headers,
      text: new TextDecoder().decode(bytes),
      ms: Math.round(performance.now() - t0),
    };
  } catch {
    const why = signal?.aborted ? 'cancelled' : ctrl.signal.aborted ? 'timeout' : 'network';
    return { ok: false, status: 0, url, error: why, headers: new Headers(), text: '', ms: Math.round(performance.now() - t0) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
  }
}

const json = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const toAscii = (host) => {
  try {
    return new URL(`http://${host}`).hostname;
  } catch {
    return host;
  }
};

const hostOf = (url) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return '';
  }
};

const validDate = (s) => {
  const d = new Date(String(s).trim());
  const t = d.getTime();
  return Number.isFinite(t) && t > 631152000000 && t < Date.now() + 2 * DAY ? t : null; // 1990 .. now
};

// ---------- DNS (DNS-over-HTTPS) ----------

const TYPE = { A: 1, NS: 2, CNAME: 5, AAAA: 28 };

async function dnsQuery(name, type, signal) {
  const q = `name=${encodeURIComponent(toAscii(name))}&type=${type}`;
  for (const base of ['https://dns.google/resolve?', 'https://cloudflare-dns.com/dns-query?']) {
    const r = await get(base + q, { timeout: 8000, accept: 'application/dns-json', signal, maxBytes: 200000 });
    const j = r.ok && json(r.text);
    if (j && typeof j.Status === 'number') {
      return { status: j.Status, answers: (j.Answer || []).filter((a) => a.type === TYPE[type]).map((a) => String(a.data).replace(/\.$/, '')) };
    }
  }
  return null;
}

const PARKING_NS = /pendingrenewaldeletion|expired|parking|sedo|bodis|above\.com|\bdan\.com|afternic|hugedomains|uniregistry|namebright|parklogic|voodoo|domainmarket|buydomains|brandbucket|ztomy|dsredirection|undeveloped/i;

export async function checkDns(host, signal) {
  const domain = registrableDomain(host);
  const [a, ns] = await Promise.all([dnsQuery(host, 'A', signal), dnsQuery(domain, 'NS', signal)]);
  if (!a) return { error: 'lookup failed' };
  let ips = a.answers;
  if (a.status === 0 && !ips.length) ips = (await dnsQuery(host, 'AAAA', signal))?.answers || [];
  const nameservers = ns?.answers || [];
  return {
    status: a.status, // 0 ok, 3 NXDOMAIN, 2 SERVFAIL
    ips: ips.slice(0, 4),
    nameservers: nameservers.slice(0, 4),
    parkedNs: nameservers.find((n) => PARKING_NS.test(n)) || null,
  };
}

// ---------- registration (RDAP) ----------

let bootstrap = null;

async function rdapBase(tld, signal) {
  if (!bootstrap) {
    const cached = (await chrome.storage.local.get('rdapBootstrap')).rdapBootstrap;
    if (cached && Date.now() - cached.at < 7 * DAY) bootstrap = cached.services;
    else {
      const r = await get('https://data.iana.org/rdap/dns.json', { timeout: 15000, maxBytes: 3_000_000, signal });
      const j = r.ok && json(r.text);
      if (j?.services) {
        bootstrap = j.services;
        await chrome.storage.local.set({ rdapBootstrap: { at: Date.now(), services: bootstrap } });
      } else if (cached) bootstrap = cached.services;
      else return null;
    }
  }
  const hit = bootstrap.find(([tlds]) => tlds.includes(tld));
  const base = hit?.[1]?.find((u) => u.startsWith('https://')) || hit?.[1]?.[0];
  return base ? base.replace(/\/?$/, '/') : null;
}

function vcardName(entity) {
  const fn = entity?.vcardArray?.[1]?.find((v) => v[0] === 'fn');
  return fn?.[3] || entity?.handle || null;
}

export async function checkWhois(host, signal) {
  if (isPlatformSite(host)) return { platform: registrableDomain(host).split('.').slice(1).join('.') };
  const domain = toAscii(registrableDomain(host));
  const tld = tldOf(domain);
  const base = await rdapBase(tld, signal);
  if (!base) return { supported: false, tld };

  let r = await get(`${base}domain/${domain}`, { timeout: 15000, accept: 'application/rdap+json', signal, maxBytes: 500000 });
  if (r.status === 429) {
    await new Promise((res) => setTimeout(res, 2500));
    r = await get(`${base}domain/${domain}`, { timeout: 15000, accept: 'application/rdap+json', signal, maxBytes: 500000 });
  }
  if (r.status === 404) return { registered: false, tld };
  const j = r.ok && json(r.text);
  if (!j) return { error: r.status ? `registry error ${r.status}` : r.error || 'lookup failed', tld };

  const events = {};
  for (const e of j.events || []) events[String(e.eventAction).toLowerCase()] = e.eventDate;
  const created = validDate(events.registration);
  const expires = Date.parse(events.expiration) || null;
  const registrar = vcardName((j.entities || []).find((e) => e.roles?.includes('registrar')));
  const status = (j.status || []).map((s) => String(s).toLowerCase());
  return {
    registered: true,
    tld,
    created,
    expires,
    updated: Date.parse(events['last changed']) || null,
    registrar,
    status,
    nameservers: (j.nameservers || []).map((n) => String(n.ldhName || '').toLowerCase()).filter(Boolean).slice(0, 4),
  };
}

// ---------- homepage ----------

const PARKED_HOSTS = /(^|\.)(sedo\.com|dan\.com|afternic\.com|hugedomains\.com|buydomains\.com|undeveloped\.com|atom\.com|squadhelp\.com|brandbucket\.com|domainmarket\.com|efty\.com|bodis\.com|above\.com|parkingcrew\.net|godaddy\.com|uniregistry\.com|namecheap\.com|domainnamesales\.com|sav\.com|spaceship\.com)$/i;
const PARKED_TEXT = /\b(?:this|the) domain(?: name)? (?:is|may be|might be) for sale|buy this domain|domain (?:is )?for sale|make an offer on this domain|this domain is parked|parked (?:free|domain)|this domain has expired|domain has expired and is parked|is available for purchase|get this domain|future home of something quite cool|this web page is parked/i;
const PARKED_HTML = /sedoparking\.com|parkingcrew\.net|bodis\.com\/|adsense\/domains\/caf\.js|parking-lander|window\.park\b|domainparking/i;
const SUSPENDED_TEXT = /account (?:has been )?suspended|this account has been suspended|(?:website|site) (?:is |has been )?(?:temporarily )?(?:suspended|disabled)|bandwidth limit exceeded|hosting (?:account )?(?:has )?expired/i;
const PLACEHOLDER_TEXT = /welcome to nginx|apache2? (?:ubuntu |debian )?default page|test page for the (?:apache|nginx)|it works!|default web site page|index of \/|site (?:is )?under construction|website (?:is )?coming soon|^\s*coming soon\s*$|cpanel, inc|hostinger.*(?:parked|coming soon)/im;
const BROKEN_TEXT = /error establishing a database connection|database error|there has been a critical error on this website|fatal error:/i;
const SPAM_TEXT = /\b(?:viagra|cialis|levitra|kamagra|slot gacor|situs slot|togel|judi online|replica watches)\b/i;
const WFU = /write[\s_-]*for[\s_-]*us|guest[\s_-]*post|submit[\s_-]*(?:a[\s_-]*)?guest|become[\s_-]*(?:a[\s_-]*)?(?:contributor|guest author)/i;

/** Reads page signals from homepage HTML (exported for tests). */
export function analyse(html, finalUrl, headers) {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const meta = (name) => doc.querySelector(`meta[name="${name}" i]`)?.getAttribute('content') || '';
  const title = (doc.querySelector('title')?.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const scripts = doc.querySelectorAll('script').length;
  for (const el of doc.querySelectorAll('script, style, noscript, template')) el.remove();
  const text = (doc.body?.textContent || '').replace(/\s+/g, ' ').trim();
  const short = text.length < 2500;
  const probe = `${title} ${text.slice(0, 4000)}`;

  const robotsMeta = `${meta('robots')} ${meta('googlebot')}`.toLowerCase();
  // X-Robots-Tag: "noindex", "googlebot: noindex" count; "bingbot: noindex" alone doesn't.
  const xRobots = (headers.get('x-robots-tag') || '').toLowerCase();
  const xNoindex = /(?:^|,)\s*(?:googlebot\s*:\s*)?(?:noindex|none)\b/.test(xRobots) && !/^\s*(?!googlebot)[a-z-]+\s*:/.test(xRobots);

  let canonical = doc.querySelector('link[rel~="canonical" i]')?.getAttribute('href') || '';
  try {
    canonical = canonical ? new URL(canonical, finalUrl).href : '';
  } catch {
    canonical = '';
  }

  const siteDomain = registrableDomain(hostOf(finalUrl));
  const outbound = new Set();
  let writeForUs = false;
  for (const a of doc.querySelectorAll('a[href]')) {
    let u;
    try {
      u = new URL(a.getAttribute('href'), finalUrl);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(u.protocol)) continue;
    const d = registrableDomain(u.hostname);
    if (d && d !== siteDomain) outbound.add(d);
    else if (!writeForUs && WFU.test(`${a.textContent} ${u.pathname}`)) writeForUs = true;
  }

  const feed = doc.querySelector('link[rel~="alternate" i][type*="rss" i], link[rel~="alternate" i][type*="atom" i]')?.getAttribute('href');
  let feedUrl = null;
  if (feed) {
    try {
      const url = new URL(feed, finalUrl);
      if (['http:', 'https:'].includes(url.protocol)) feedUrl = url.href;
    } catch {
      // Ignore malformed feed links; they should not abort the rest of the site audit.
    }
  }
  const generator = meta('generator');
  const wordpress = /wordpress/i.test(generator) || /\/wp-(?:content|includes)\//i.test(html);

  return {
    title,
    description: meta('description').slice(0, 300),
    lang: doc.documentElement.getAttribute('lang') || '',
    generator: generator.slice(0, 60),
    wordpress,
    words: text ? text.split(' ').length : 0,
    noindex: /noindex|\bnone\b/.test(robotsMeta) || xNoindex,
    canonical,
    canonicalOther: !!canonical && registrableDomain(hostOf(canonical)) !== siteDomain,
    feed: feedUrl,
    outboundDomains: outbound.size,
    writeForUs,
    // Content-heavy pages can mention "domain for sale"; only small pages or the title count.
    parked:
      (text.length < 5000 && PARKED_HTML.test(html)) ||
      ((short || PARKED_TEXT.test(title)) && PARKED_TEXT.test(probe)) ||
      (short && /domain/i.test(title) && /for sale|parked|expired/i.test(probe)),
    suspended: short && SUSPENDED_TEXT.test(probe),
    // JavaScript-rendered sites have little HTML text, so "empty" needs a tiny page with no scripts.
    placeholder: short && (PLACEHOLDER_TEXT.test(probe) || (text.length < 40 && !scripts && html.length < 3000)),
    broken: short && BROKEN_TEXT.test(probe),
    spam: SPAM_TEXT.test(text.slice(0, 300000)), // injected spam usually sits in the footer
  };
}

function isBotWall(r) {
  const server = (r.headers.get('server') || '').toLowerCase();
  return (
    [403, 429, 503].includes(r.status) &&
    (r.headers.has('cf-mitigated') || server.includes('cloudflare') || server.includes('ddos-guard') || /just a moment|challenge-platform|captcha|attention required|access denied/i.test(r.text.slice(0, 20000)))
  );
}

export async function checkLive(host, signal) {
  let r = await get(`https://${toAscii(host)}/`, { signal });
  let httpsOk = r.status > 0;
  if (!httpsOk && r.error !== 'cancelled') {
    const plain = await get(`http://${toAscii(host)}/`, { signal });
    if (plain.status > 0) r = plain;
  }
  if (!r.status) return { status: 0, error: r.error, ms: r.ms };

  const finalHost = hostOf(r.url);
  httpsOk = httpsOk || r.url.startsWith('https:');
  const type = (r.headers.get('content-type') || '').toLowerCase();
  const out = {
    status: r.status,
    finalUrl: r.url,
    redirected: r.redirected && bareHost(finalHost) !== bareHost(host),
    otherDomain: !!finalHost && registrableDomain(finalHost) !== registrableDomain(host) ? registrableDomain(finalHost) : null,
    https: httpsOk && r.url.startsWith('https:'),
    ms: r.ms,
    server: (r.headers.get('server') || '').slice(0, 40),
    protected: isBotWall(r),
    parkedHost: PARKED_HOSTS.test(finalHost) && registrableDomain(finalHost) !== registrableDomain(host),
  };
  if (r.ok && !out.protected && (type.includes('html') || /<html|<head|<body/i.test(r.text.slice(0, 2000)))) {
    Object.assign(out, analyse(r.text, r.url, r.headers));
  }
  if (out.parkedHost) out.parked = true;
  return out;
}

// ---------- robots.txt ----------

/** robots.txt -> { blocked: Googlebot can't crawl "/", sitemaps } (exported for tests). */
export function parseRobots(text) {
  const groups = [];
  let current = null;
  let lastWasAgent = false;
  const sitemaps = [];
  for (const raw of text.split(/\r?\n/)) {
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
      else if (current && (key === 'disallow' || key === 'allow')) current.rules.push({ key, value });
    }
  }
  const pick = groups.find((g) => g.agents.includes('googlebot')) || groups.find((g) => g.agents.includes('*'));
  const root = (x, key) => x.key === key && /^\/\*?$/.test(x.value);
  const blocked = !!pick && pick.rules.some((x) => root(x, 'disallow')) && !pick.rules.some((x) => root(x, 'allow'));
  return { blocked, sitemaps: [...new Set(sitemaps)].slice(0, 5) };
}

export async function checkRobots(origin, signal) {
  const r = await get(`${origin}/robots.txt`, { timeout: 10000, maxBytes: 500000, signal });
  if (!r.ok || /<html|<!doctype/i.test(r.text.slice(0, 500))) return { found: false, status: r.status, sitemaps: [] };
  return { found: true, ...parseRobots(r.text) };
}

// ---------- sitemap ----------

const LOC_RE = /<loc>\s*(?:<!\[CDATA\[)?\s*([^<\]\s]+)/gi;
const LASTMOD_RE = /<lastmod>\s*([^<\s]+)/gi;

function newestLastmod(text, current) {
  let best = current;
  for (const m of text.matchAll(LASTMOD_RE)) {
    const t = validDate(m[1]);
    if (t && (!best || t > best)) best = t;
  }
  return best;
}

export async function checkSitemap(origin, robotsSitemaps, wordpress, signal) {
  const candidates = robotsSitemaps.length
    ? robotsSitemaps
    : [`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`, ...(wordpress ? [`${origin}/wp-sitemap.xml`] : [])];
  const isSitemap = (text) => /<(?:urlset|sitemapindex)[\s>]/i.test(text.slice(0, 5000));

  for (const url of candidates) {
    const r = await get(url, { timeout: 15000, maxBytes: 8_000_000, signal });
    if (!r.ok || !isSitemap(r.text)) continue;

    const ctx = { urls: 0, files: 1, lastmod: null, partial: r.truncated, budget: 40 };
    // Children are read two at a time and dropped right after counting to keep memory low.
    const read = async (text, depth) => {
      ctx.lastmod = newestLastmod(text, ctx.lastmod);
      if (!/<sitemapindex[\s>]/i.test(text.slice(0, 5000))) {
        ctx.urls += (text.match(/<url[\s>]/gi) || []).length;
        return;
      }
      if (depth > 2) return void (ctx.partial = true);
      const children = [...text.matchAll(LOC_RE)].map((m) => m[1].replace(/&amp;/g, '&'));
      const take = children.slice(0, ctx.budget);
      if (take.length < children.length) ctx.partial = true;
      ctx.budget -= take.length;
      for (let i = 0; i < take.length && !signal?.aborted; i += 2) {
        const got = await Promise.all(take.slice(i, i + 2).map((u) => get(u, { timeout: 20000, maxBytes: 8_000_000, signal })));
        for (const g of got) {
          if (g.ok && isSitemap(g.text)) {
            ctx.files++;
            if (g.truncated) ctx.partial = true;
            await read(g.text, depth + 1);
          } else ctx.partial = true;
        }
      }
    };
    await read(r.text, 0);
    return { url, urls: ctx.urls, files: ctx.files, partial: ctx.partial, lastmod: ctx.lastmod };
  }
  return { url: null, urls: null };
}

// ---------- activity ----------

function newestFeedDate(text) {
  let best = null;
  for (const m of text.matchAll(/<(?:pubDate|published|updated|dc:date)>\s*([^<]+)</gi)) {
    const t = validDate(m[1]);
    if (t && (!best || t > best)) best = t;
  }
  return best;
}

export async function checkActivity(origin, page, sitemapLastmod, signal) {
  const feeds = [page?.feed, page?.wordpress ? `${origin}/feed/` : null].filter(Boolean);
  for (const url of [...new Set(feeds)]) {
    const r = await get(url, { timeout: 12000, maxBytes: 3_000_000, signal });
    if (r.ok && /<(?:rss|feed|rdf:rdf)[\s>]/i.test(r.text.slice(0, 3000))) {
      const t = newestFeedDate(r.text);
      if (t) return { last: t, source: 'feed' };
    }
  }
  if (page?.wordpress) {
    const r = await get(`${origin}/wp-json/wp/v2/posts?per_page=1&_fields=date_gmt,date`, { timeout: 12000, maxBytes: 200000, signal });
    const j = r.ok && json(r.text);
    const t = Array.isArray(j) && j[0] ? validDate(`${j[0].date_gmt || j[0].date}Z`) || validDate(j[0].date) : null;
    if (t) return { last: t, source: 'wordpress' };
  }
  if (sitemapLastmod) return { last: sitemapLastmod, source: 'sitemap' };
  return { last: null, source: null };
}

// ---------- history (Wayback Machine) ----------

let waybackGate = Promise.resolve();

/** First capture in the Wayback Machine. Calls are spaced out to respect archive.org limits. */
export function checkHistory(domain, signal) {
  const run = waybackGate.then(async () => {
    if (signal?.aborted) return null;
    const r = await get(`https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(toAscii(domain))}&output=json&limit=1&fl=timestamp`, {
      timeout: 20000,
      maxBytes: 100000,
      signal,
    });
    await new Promise((res) => setTimeout(res, 1200));
    if (r.status === 429) return { error: 'rate limited' };
    const j = r.ok && json(r.text);
    if (!Array.isArray(j)) return { error: r.status ? `archive error ${r.status}` : r.error };
    const ts = j[1]?.[0];
    if (!ts) return { first: null };
    return { first: Date.UTC(+ts.slice(0, 4), +ts.slice(4, 6) - 1, +ts.slice(6, 8)) };
  });
  waybackGate = run.catch(() => {});
  return run;
}

// ---------- verdict ----------

export const daysUntil = (t) => (t ? Math.floor((t - Date.now()) / DAY) : null);
export const daysSince = (t) => (t ? Math.floor((Date.now() - t) / DAY) : null);
export const fmtDate = (t) => (t ? new Date(t).toISOString().slice(0, 10) : '');

export function fmtAge(t) {
  const d = daysSince(t);
  if (d == null) return '';
  if (d < 60) return `${d}d`;
  const months = Math.floor(d / 30.44);
  if (months < 24) return `${months}mo`;
  const y = Math.floor(months / 12);
  const m = months % 12;
  return m ? `${y}y ${m}m` : `${y}y`;
}

/** Indexed page count as shown to the user: exact number, "10+", or null. */
export function indexedPages(index) {
  if (!index || !['indexed', 'none'].includes(index.state)) return null;
  if (index.state === 'none') return 0;
  if (index.total) return index.total;
  return index.more ? null : index.count ?? null;
}

const has = (list, ...needles) => (list || []).some((s) => needles.some((n) => s.includes(n)));

/** Turns raw check data into issues and a verdict: good | review | bad | pending. */
export function assess(row, opts = AUDIT_DEFAULTS) {
  const issues = [];
  const add = (level, code, text) => issues.push({ level, code, text });
  const { dns, whois, live, robots, sitemap, activity, history, index } = row;

  if (whois?.registered === false) add('bad', 'unregistered', 'Domain is not registered (available to buy)');
  else if (dns?.status === 3) add('bad', 'nodns', "Domain doesn't resolve (no DNS)");
  else if (dns?.status === 0 && !dns.ips?.length) add('bad', 'nodns', 'No IP address set up for the domain');
  else if (dns?.status === 2) add('bad', 'nodns', 'DNS lookup fails (SERVFAIL)');

  if (whois?.registered) {
    const left = daysUntil(whois.expires);
    if (has(whois.status, 'redemption', 'pending delete')) add('bad', 'expired', 'Domain is in redemption / pending delete');
    else if (left != null && left < 0) add('bad', 'expired', `Domain expired on ${fmtDate(whois.expires)}`);
    else if (left != null && left <= 30) add('warn', 'expiring', `Domain expires in ${left} day${left === 1 ? '' : 's'}`);
    if (has(whois.status, 'server hold', 'client hold')) add('bad', 'hold', 'Domain is on hold at the registry');
    if (has(whois.status, 'auto renew period')) add('warn', 'grace', 'Domain is in its renewal grace period');
    const age = daysSince(whois.created);
    if (age != null && age < 180) add('info', 'young', `New domain (${fmtAge(whois.created)} old)`);
  }
  if (dns?.parkedNs) add('bad', 'parked', `Parking nameserver (${dns.parkedNs})`);

  if (live) {
    if (!live.status) {
      if (!issues.some((i) => ['unregistered', 'nodns'].includes(i.code))) add('bad', 'down', live.error === 'timeout' ? 'Website timed out' : 'Website is not responding');
    } else if (live.protected) add('warn', 'protected', `Bot protection (${live.status}): content not verified`);
    else if (live.status >= 500) add('bad', 'error', `Server error ${live.status}`);
    else if (live.status === 401 || live.status === 403) add('warn', 'forbidden', `Access denied (${live.status})`);
    else if (live.status >= 400) add('bad', 'error', `Homepage returns ${live.status}`);

    if (live.otherDomain) add('bad', 'redirect', `Redirects to ${live.otherDomain}`);
    if (live.parked && !issues.some((i) => i.code === 'parked')) add('bad', 'parked', 'Parked / for-sale page');
    if (live.suspended) add('bad', 'suspended', 'Hosting account suspended');
    if (live.placeholder && !live.parked) add('bad', 'placeholder', 'Empty, default or coming-soon page');
    if (live.broken) add('bad', 'broken', 'Site shows an error (database / PHP)');
    if (live.noindex) add('bad', 'noindex', 'Homepage has noindex');
    if (live.status && !live.https) add('warn', 'nohttps', 'No working HTTPS');
    if (live.ms > 6000 && live.status) add('warn', 'slow', `Slow response (${(live.ms / 1000).toFixed(1)}s)`);
    if (live.canonicalOther) add('warn', 'canonical', `Canonical points to ${registrableDomain(hostOf(live.canonical))}`);
    if (live.spam) add('warn', 'spam', 'Spam keywords on homepage (possible hack)');
    if (live.writeForUs) add('info', 'wfu', "Links to a 'Write for us' / guest post page");
  }
  if (robots?.blocked) add('bad', 'robots', 'robots.txt blocks Google');

  const pages = indexedPages(index);
  if (index?.state === 'none') add('bad', 'deindexed', 'Not indexed in Google (0 pages)');
  else if (pages != null && pages < 10) add('warn', 'lowindex', `Only ${pages} page${pages === 1 ? '' : 's'} indexed`);
  if (pages && sitemap?.urls >= 50 && pages / sitemap.urls < 0.1) add('warn', 'indexratio', `Only ${Math.round((pages / sitemap.urls) * 100)}% of sitemap pages indexed`);

  const quiet = daysSince(activity?.last);
  if (quiet != null && quiet > (opts.inactiveDays || 180)) add('warn', 'inactive', `No new posts for ${quiet} days`);

  if (history?.first && whois?.created && history.first < whois.created - 365 * DAY) {
    add('warn', 'dropped', `Re-registered domain (archived since ${new Date(history.first).getUTCFullYear()}, registered ${new Date(whois.created).getUTCFullYear()})`);
  }
  if (whois?.supported === false) add('info', 'nowhois', `Expiry lookup not available for .${whois.tld}`);
  if (whois?.platform) add('info', 'platform', `Hosted on ${whois.platform}`);

  const checked = dns || whois || live || index;
  const verdict = !checked ? 'pending' : issues.some((i) => i.level === 'bad') ? 'bad' : issues.some((i) => i.level === 'warn') ? 'review' : 'good';
  return { verdict, issues };
}

// ---------- one site ----------

/**
 * Runs the enabled non-Google checks for a row and returns the fields to merge into it.
 * `onStep` receives partial results so the table can update as data arrives.
 */
export async function auditSite(row, opts, signal, onStep = () => {}) {
  const host = row.host;
  const out = {};
  const step = (patch) => {
    Object.assign(out, patch);
    onStep({ ...patch });
  };

  const tasks = [];
  if (opts.whois) tasks.push(checkWhois(host, signal).then((whois) => step({ whois })));
  tasks.push(checkDns(host, signal).then((dns) => step({ dns })));
  if (opts.history) tasks.push(checkHistory(registrableDomain(host), signal).then((history) => history && step({ history })));

  let live = null;
  if (opts.live || opts.activity || opts.sitemap) {
    live = await checkLive(host, signal);
    if (opts.live) step({ live });
  }
  if (signal?.aborted) return out;

  if (live?.status && live.status < 400 && !live.otherDomain && !live.parked) {
    const origin = new URL(live.finalUrl).origin;
    const robots = await checkRobots(origin, signal);
    if (opts.live) step({ robots });
    let sitemap = null;
    if (opts.sitemap || opts.activity) sitemap = await checkSitemap(origin, robots.sitemaps || [], live.wordpress, signal);
    if (opts.sitemap && sitemap) step({ sitemap });
    if (opts.activity) step({ activity: await checkActivity(origin, live, sitemap?.lastmod, signal) });
  }

  await Promise.all(tasks);
  return out;
}
