// Demo data for the store screenshots (harness.html). Made-up sites, made-up results.

/** A fake `chrome` API: the given storage, and harmless no-ops for everything else. */
function fakeChrome({ local = {}, session = {} } = {}) {
  const area = (data) => ({
    get: async (k) => (k == null ? { ...data } : Array.isArray(k) ? Object.fromEntries(k.map((x) => [x, data[x]])) : typeof k === 'object' ? { ...k, ...data } : { [k]: data[k] }),
    set: async (o) => Object.assign(data, o),
    remove: async (k) => [].concat(k).forEach((x) => delete data[x]),
    onChanged: { addListener() {} },
  });
  const noop = new Proxy(function () {}, {
    get: (t, p) => (p === 'then' ? undefined : noop),
    apply: () => Promise.resolve(undefined),
  });
  const api = {
    runtime: { id: 'demo', getURL: (p) => `/${p}`, getManifest: () => ({ version: '3.5.0' }), sendMessage: async () => ({ ok: true, result: null }), onMessage: { addListener() {} } },
    storage: { local: area(local), session: area(session), onChanged: { addListener() {} } },
    permissions: { contains: async () => true, request: async () => true, onAdded: { addListener() {} }, onRemoved: { addListener() {} } },
    tabs: { query: async () => [{ id: 1, url: 'https://greenthumbjournal.com/best-tomato-varieties/', title: 'Best Tomato Varieties' }], create: async () => ({}), getCurrent: async () => null },
    identity: { getProfileUserInfo: (o, cb) => cb({ email: '' }) },
  };
  return new Proxy(api, { get: (t, p) => (p in t ? t[p] : noop) });
}

const DAY = 86400000;
const now = Date.UTC(2026, 11, 10, 10, 30);

// ---------- Broken Link Checker: a crawl of a garden blog ----------

const SITE = 'https://greenthumbjournal.com';
const PAGES = [
  ['/', 'Green Thumb Journal: Grow More at Home'],
  ['/best-tomato-varieties/', 'The 12 Best Tomato Varieties for Small Gardens'],
  ['/compost-guide/', 'Composting for Beginners: A Complete Guide'],
  ['/raised-bed-ideas/', '25 Raised Bed Ideas on a Budget'],
  ['/watering-schedule/', 'How Often to Water Vegetables'],
  ['/resources/', 'Gardening Resources We Love'],
];

const T = [
  // url, cat, code, reason, extra
  ['https://soilsciencedaily.com/2019/04/how-to-test-garden-soil-ph/', 'broken', 404, '404 Not found', { sug: ['https://soilsciencedaily.com/2026/11/simple-soil-ph-test-at-home/', 'A Simple Soil pH Test You Can Do at Home', 9, 'indexed', 'Indexed in Google · same topic: soil, test · opens with 200'], from: 2, text: 'test your soil pH' }],
  ['https://seedsavernetwork.org/blog/heirloom-tomato-seed-saving-tips/', 'broken', 410, '410 Gone', { sug: ['https://seedsavernetwork.org/blog/saving-tomato-seeds-step-by-step/', 'Saving Tomato Seeds, Step by Step', 21, 'indexed', 'Indexed in Google · same topic: tomato, seed · opens with 200'], from: 1, text: 'saving heirloom seeds' }],
  ['https://urbanfarmweekly.com/old-drip-irrigation-kit-review/', 'soft', 200, 'Soft 404: redirects to the homepage', { sug: ['https://urbanfarmweekly.com/drip-irrigation-for-raised-beds/', 'Drip Irrigation for Raised Beds (2026 Guide)', 4, 'indexed', 'Indexed in Google · same topic: drip, irrigation · opens with 200'], from: 4, text: 'drip irrigation kit', final: 'https://urbanfarmweekly.com/' }],
  ['https://bugfreegardens.net/natural-aphid-spray-recipe/', 'broken', 404, '404 Not found', { sug: ['https://bugfreegardens.net/neem-oil-spray-guide/', 'Neem Oil Spray: The Complete Guide', 12, 'unknown', 'Index unknown · same topic: spray · opens with 200'], from: 1, text: 'natural aphid spray' }],
  ['https://compostcollective.co/worm-bin-setup-2018/', 'broken', 404, '404 Not found', { sug: ['https://compostcollective.co/vermicomposting-bin-setup/', 'How to Set Up a Worm Bin', 30, 'indexed', 'Indexed in Google · same topic: worm, bin, setup · opens with 200'], from: 2, text: 'worm bin' }],
  ['https://gardenshedtools.com/discontinued-hori-hori-knife/', 'broken', 404, '404 Not found', { note: 'No blog posts found on the site', from: 5, text: 'hori hori knife' }],
  ['https://raisedbedplans.info/', 'broken', null, 'Domain does not exist (DNS)', { dead: true, available: true, from: 3, text: 'free raised bed plans' }],
  ['https://greenthumbjournal.com/tomato-cage-diy/', 'broken', 404, '404 Not found', { internal: true, from: 1, text: 'DIY tomato cages', sug: ['https://greenthumbjournal.com/diy-tomato-trellis/', 'Build a DIY Tomato Trellis in an Afternoon', 6, 'indexed', 'Indexed in Google · same topic: tomato, diy · opens with 200'] }],
  ['http://greenthumbjournal.com/about', 'redirect', 200, '301 redirect: http → https', { internal: true, from: 0, text: 'About', final: 'https://greenthumbjournal.com/about/', chain: [301] }],
  ['https://www.almanacplanting.com/frost-dates', 'redirect', 200, '301 → 302 redirect (2 hops)', { from: 4, text: 'frost dates', final: 'https://www.almanacplanting.com/gardening/frost-dates/', chain: [301, 302] }],
  ['https://www.instagram.com/greenthumbjournal/', 'blocked', 429, 'Bot protection or rate limit: use "Open in browser"', { from: 0, text: 'Instagram' }],
];
const OKS = ['/', '/best-tomato-varieties/', '/compost-guide/', '/raised-bed-ideas/', '/watering-schedule/', '/resources/', '/about/', '/contact/', '/privacy-policy/', '/category/vegetables/', '/category/compost/', '/category/tools/'].map((p) => SITE + p)
  .concat(['https://www.rhs.org.uk/vegetables', 'https://extension.umn.edu/vegetables', 'https://en.wikipedia.org/wiki/Compost', 'https://www.youtube.com/@greenthumbjournal', 'https://fonts.googleapis.com/css2?family=Inter', SITE + '/wp-content/uploads/2026/05/tomatoes.jpg', SITE + '/wp-content/uploads/2026/06/compost-bin.jpg', SITE + '/wp-content/themes/gt/style.css']);

function crawlData() {
  const pages = PAGES.map(([p, title], i) => ({ id: i + 1, key: SITE + p, url: SITE + p, depth: i ? 1 : 0, from: i ? `${SITE}/` : '', site: 'greenthumbjournal.com', state: 'done', title, result: { url: SITE + p, cat: 'ok', code: 200, reason: '200 OK', finalUrl: SITE + p, chain: [], ms: 240 + i * 37, at: now } }));
  const targets = [];
  const links = [];
  T.forEach(([url, cat, code, reason, x], i) => {
    const host = new URL(url).hostname;
    const t = {
      key: url, url, host, internal: !!x.internal, kinds: ['link'], refs: 1 + (i % 3), state: 'done',
      result: { url, cat, code, reason, finalUrl: x.final || url, chain: (x.chain || []).map((c, k) => ({ code: c, url: k ? x.final.replace(/\/$/, '-old/') : url })), ms: 180 + i * 53, at: now, dead: !!x.dead, available: x.available ?? null, domain: x.dead ? host : undefined },
    };
    if (x.sug) {
      const [u, title, ago, index, why] = x.sug;
      Object.assign(t, { blog: true, suggestion: { url: u, title, date: now - ago * DAY, index, code: 200, why }, suggestNote: '' });
    } else if (x.note) Object.assign(t, { blog: true, suggestion: null, suggestNote: x.note });
    targets.push(t);
    for (let k = 0; k < t.refs; k++) {
      const pg = PAGES[(x.from + k) % PAGES.length][0];
      links.push({ page: SITE + pg, url, kind: 'link', text: x.text, fragment: '', rel: '', nofollow: false, position: k ? 'content' : 'content', internal: !!x.internal, n: 1 });
    }
  });
  OKS.forEach((url, i) => {
    const host = new URL(url).hostname;
    const kind = /\.(jpg|png)$/.test(url) ? 'image' : /\.css|fonts\./.test(url) ? 'css' : 'link';
    targets.push({ key: url, url, host, internal: host === 'greenthumbjournal.com', kinds: [kind], refs: 2 + (i % 5), state: 'done', result: { url, cat: 'ok', code: 200, reason: '200 OK', finalUrl: url, chain: [], ms: 90 + i * 21, at: now } });
    links.push({ page: SITE + PAGES[i % PAGES.length][0], url, kind, text: kind === 'link' ? ['Home', 'Tomatoes', 'Compost', 'Raised beds', 'Watering', 'Resources', 'About', 'Contact', 'Privacy', 'Vegetables', 'Compost', 'Tools', 'RHS guide', 'UMN Extension', 'Compost (Wikipedia)', 'YouTube'][i] || '' : '', fragment: '', rel: '', nofollow: false, position: i < 9 ? 'nav' : 'content', internal: host === 'greenthumbjournal.com', n: 1 });
  });
  return { v: 1, mode: 'crawl', inputs: ['greenthumbjournal.com'], startedAt: now - 94000, finishedAt: now, stopped: false, pages, targets, links };
}

export const crawl = {
  chrome: () => fakeChrome({ local: { 'bl:last': crawlData(), 'bl:opts': { mode: 'crawl', inputDraft: 'greenthumbjournal.com', maxPages: 500, suggest: true, indexCheck: true } } }),
  async after() {
    document.querySelector('.stat[data-f="broken"]')?.click();
    await new Promise((r) => setTimeout(r, 200));
    document.querySelector('#tbody tr.row')?.click();
    await new Promise((r) => setTimeout(r, 200));
    const head = document.querySelector('body > header')?.getBoundingClientRect().height || 0;
    const top = document.getElementById('cards').getBoundingClientRect().top + window.scrollY - head - 14;
    document.documentElement.style.scrollBehavior = 'auto';
    window.scrollTo(0, top);
  },
};

// ---------- Broken Link Checker popup: pasted backlinks with suggestions ----------

function popupJob() {
  const items = T.filter(([, cat]) => cat !== 'blocked').map(([url, cat, code, reason, x]) => ({
    url, kind: 'link', cat: cat === 'blocked' ? 'unverified' : cat, code, reason, finalUrl: x.final || '', dead: !!x.dead, available: x.available ?? null, text: '', page: '', refs: 0, blog: !!(x.sug || x.note),
    suggestion: x.sug ? { url: x.sug[0], title: x.sug[1], date: now - x.sug[2] * DAY, index: x.sug[3], why: x.sug[4] } : null,
    suggestNote: x.note || '',
  }));
  const order = { broken: 0, soft: 1, unverified: 2, redirect: 3, ok: 4 };
  items.sort((a, b) => order[a.cat] - order[b.cat] || (b.suggestion ? 1 : 0) - (a.suggestion ? 1 : 0));
  const counts = { broken: 0, soft: 0, redirect: 0, unverified: 0, ok: 14, unchecked: 0 };
  for (const i of items) counts[i.cat]++;
  return { id: 'demo', kind: 'urls', label: `${items.length + 14} URLs`, running: false, stopped: false, phase: 'done', startedAt: now - 41000, finishedAt: now, progress: { done: items.length + 14, total: items.length + 14, sites: 6, sitesTotal: 6 }, counts, items, total: items.length, log: '', captcha: false, options: { suggest: true, indexCheck: true } };
}

export const popup = {
  chrome: () => fakeChrome({ local: { 'bl:popup': { kind: 'urls', urls: T.map((t) => t[0]).join('\n'), domain: '', maxPages: 500, suggest: true, indexCheck: true } }, session: { 'bl:job': popupJob() } }),
};

// ---------- Home: the tool chooser, and the first-run privacy screen ----------

export const chooser = {
  chrome: () => fakeChrome({ local: { vefogixUsage: { install: 'demo', queue: [], consent: 'no' }, 'vs:tool': 'broken' } }),
  hash: '#choose',
};

export const consent = {
  chrome: () => fakeChrome({ local: { vefogixUsage: { install: 'demo', queue: [] } } }),
};
