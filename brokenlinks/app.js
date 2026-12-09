import { CAT, KIND_LABEL, RUN_DEFAULTS, createChecker, createRun, isProblem, normalizeInput, statusText, urlKey } from '../lib/links.js';
import { chainOf, startRedirectLog } from '../lib/redirect-log.js';
import { bareHost } from '../lib/domain.js';
import { buildXlsx, download, readSpreadsheet, stamp } from '../lib/xlsx.js';
import { suggestReplacements } from '../lib/suggest.js';
import { createGoogleTab } from '../lib/google-tab.js';
import { FULL_KEY } from '../lib/bl-job.js';
import '../lib/vefogix-usage.js'; // usage only (a check ran, how many) → Vefogix Studio

const ext = typeof chrome !== 'undefined' && !!chrome.runtime?.id;
if (ext) globalThis.VefogixUsage?.init?.('index-checker');

const OPTS_KEY = 'bl:opts';
const DATA_KEY = 'bl:last';
const PAGE_SIZE = 300;
const MAX_SAVED_LINKS = 200000;
const ALL_URLS = { origins: ['<all_urls>'] };
const PER_HOST = { 6: 2, 16: 4, 32: 6 };

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fmt = (n) => Number(n || 0).toLocaleString();
const plural = (n, w, many = `${w}s`) => `${fmt(n)} ${n === 1 ? w : many}`;
const short = (u) => String(u || '').replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');

let opts = { ...RUN_DEFAULTS, mode: 'crawl', suggest: true, indexCheck: true };
let run = null; // the check in progress
let busyNote = ''; // re-check / verify in progress
let data = emptyData();
const view = { name: 'links', filter: 'all', query: '', kind: '', side: '', limit: PAGE_SIZE, sort: null, userPicked: false };
const open = new Set();
let version = 0; // bumps on every change; cached views rebuild when it moves
let hasAccess = !ext;

function emptyData() {
  return { mode: null, inputs: [], startedAt: 0, finishedAt: 0, stopped: false, pages: new Map(), targets: new Map(), links: [], occ: new Map(), log: '' };
}

// ---------- small UI helpers ----------

let toastTimer = 0;
function toast(msg, ms = 3400) {
  $('toast').textContent = msg;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), ms);
}

const storage = {
  async get(key) {
    try {
      if (ext) return (await chrome.storage.local.get(key))[key] ?? null;
      return JSON.parse(localStorage.getItem(key) || 'null');
    } catch {
      return null;
    }
  },
  async set(key, value) {
    try {
      if (ext) await chrome.storage.local.set({ [key]: value });
      else localStorage.setItem(key, JSON.stringify(value));
    } catch (e) {
      console.warn('[broken-links] save failed', e);
    }
  },
  async remove(key) {
    try {
      if (ext) await chrome.storage.local.remove(key);
      else localStorage.removeItem(key);
    } catch {
      /* ignore */
    }
  },
};

// ---------- options ----------

const KIND_GROUPS = { link: ['link'], image: ['image'], res: ['css', 'js'], embed: ['iframe', 'media'] };

function renderOptions() {
  document.body.dataset.mode = opts.mode;
  for (const b of document.querySelectorAll('.modes button')) b.setAttribute('aria-checked', String(b.dataset.mode === opts.mode));
  for (const seg of document.querySelectorAll('.seg[data-opt]')) {
    for (const b of seg.querySelectorAll('button')) b.setAttribute('aria-checked', String(String(opts[seg.dataset.opt]) === b.dataset.v));
  }
  for (const b of $('kinds').querySelectorAll('button')) b.setAttribute('aria-pressed', String(KIND_GROUPS[b.dataset.kind].every((k) => opts.kinds[k])));
  for (const sw of document.querySelectorAll('.sw input[data-opt]')) sw.checked = !!opts[sw.dataset.opt];
  if (document.activeElement !== $('exclude')) $('exclude').value = (opts.exclude || []).join(', ');

  const label = { crawl: 'Websites', pages: 'Pages', urls: 'URLs' }[opts.mode];
  $('inputLabel').textContent = `${label} to check`;
  $('input').placeholder = {
    crawl: 'example.com\nanother-site.com\nshop.example.org/blog/   (crawls only that section)',
    pages: 'https://site.com/blog/my-post/\nhttps://site.com/resources/\n\nEvery link, image and file on these pages is checked',
    urls: 'https://site-with-my-backlink.com/guest-post/\nhttps://old-site.com/page\n\nEach URL itself is checked: status, redirects, soft 404, dead domain',
  }[opts.mode];
  $('runLabel').textContent = { crawl: 'Start crawl', pages: 'Check pages', urls: 'Check URLs' }[opts.mode];

  const bits = [];
  if (opts.mode === 'crawl') bits.push(opts.respectRobots ? 'robots.txt respected' : 'robots.txt ignored', opts.sitemap ? 'sitemap' : 'no sitemap');
  if (opts.deadDomains) bits.push('expired domain finder');
  if (opts.fragments && opts.mode !== 'urls') bits.push('#anchors');
  bits.push({ 6: 'gentle', 16: 'normal speed', 32: 'fast' }[opts.concurrency] || '');
  if (opts.exclude?.length) bits.push(`${opts.exclude.length} skip rule${opts.exclude.length === 1 ? '' : 's'}`);
  $('moreSummary').textContent = `· ${bits.filter(Boolean).join(' · ')}`;
  renderInputCount();
}

function saveOpts() {
  storage.set(OPTS_KEY, { ...opts, inputDraft: $('input').value });
}

// ---------- input ----------

function parseInputs(text = $('input').value) {
  const out = [];
  const seen = new Set();
  let invalid = 0;
  for (const raw of text.split(/[\r\n]+/)) {
    for (const part of raw.split(/[\s,;]+/)) {
      if (!part.trim()) continue;
      const url = normalizeInput(part);
      if (!url) {
        invalid++;
        continue;
      }
      const key = opts.mode === 'crawl' && new URL(url).pathname === '/' ? bareHost(new URL(url).hostname) : urlKey(url);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(url);
    }
  }
  return { list: out, invalid };
}

function renderInputCount() {
  const { list, invalid } = parseInputs();
  const word = { crawl: 'website', pages: 'page', urls: 'URL' }[opts.mode];
  $('inputCount').innerHTML = list.length || invalid ? `${esc(plural(list.length, word))}${invalid ? ` · <span class="bad">${fmt(invalid)} not valid</span>` : ''}` : '';
}

async function importFile(file) {
  if (!file) return;
  try {
    const rows = /\.txt$/i.test(file.name) ? (await file.text()).split(/\r?\n/).map((l) => [l]) : await readSpreadsheet(file);
    const score = [];
    for (const r of rows) r.forEach((c, i) => (score[i] = (score[i] || 0) + (normalizeInput(String(c ?? '').trim()) && /\./.test(String(c)) && !/\s/.test(String(c).trim()) ? 1 : 0)));
    let col = score.indexOf(Math.max(0, ...score.filter((n) => n != null)));
    if (col < 0) col = 0;
    const urls = rows.map((r) => String(r[col] ?? '').trim()).filter((v) => v && normalizeInput(v) && /\./.test(v) && !/\s/.test(v));
    if (!urls.length) return toast('No URLs or domains found in that file.');
    const cur = $('input').value.trim();
    $('input').value = (cur ? `${cur}\n` : '') + urls.join('\n');
    renderInputCount();
    saveOpts();
    toast(`Imported ${fmt(urls.length)} rows from ${file.name}`);
  } catch {
    toast('Could not read that file. Use .csv, .xlsx or .txt');
  }
}

// ---------- access ----------

async function ensureAccess() {
  if (!ext) return true;
  try {
    hasAccess = (await chrome.permissions.contains(ALL_URLS)) || (await chrome.permissions.request(ALL_URLS));
  } catch {
    hasAccess = await chrome.permissions.contains(ALL_URLS).catch(() => false);
  }
  $('access').hidden = hasAccess;
  if (hasAccess) startRedirectLog();
  return hasAccess;
}

// ---------- running ----------

function runOptions() {
  return { ...opts, perHost: PER_HOST[opts.concurrency] || 4, maxDepth: opts.maxDepth >= 99 ? Infinity : opts.maxDepth, chainOf: ext ? chainOf : null };
}

async function start(fromHandover = false) {
  if (run || busyNote) return toast('A check is already running.');
  const { list } = parseInputs();
  if (!list.length) {
    $('input').focus();
    return toast(`Paste at least one ${{ crawl: 'website', pages: 'page URL', urls: 'URL' }[opts.mode]} to check.`);
  }
  if (!(await ensureAccess())) {
    if (!fromHandover) toast('Allow website access, then press Start again.', 5000);
    return;
  }
  data = emptyData();
  Object.assign(data, { mode: opts.mode, inputs: list, startedAt: Date.now() });
  open.clear();
  view.filter = 'all';
  view.userPicked = false;
  view.limit = PAGE_SIZE;
  view.name = opts.mode === 'urls' ? 'urls' : 'links';
  globalThis.VefogixUsage?.track?.(`broken-${opts.mode}`, list.length);

  run = createRun(runOptions(), {
    onPage: (p) => {
      data.log = p.state === 'reading' ? `Reading ${short(p.url)}` : data.log;
      changed();
    },
    onTarget: () => changed(),
    onLinks: (page, found) => {
      for (const l of found) {
        const k = l.kind === 'anchor' ? `#${page.key}` : urlKey(l.url);
        let arr = data.occ.get(k);
        if (!arr) data.occ.set(k, (arr = []));
        arr.push(l);
      }
      changed();
    },
    onLog: (t) => {
      data.log = t;
      changed();
    },
  });
  data.pages = run.pages;
  data.targets = run.targets;
  data.links = run.links;
  $('results').hidden = false;
  setRunning(true);
  const t0 = Date.now();
  saveTimer = setInterval(() => save(), 8000);
  const res = await run.start(list);
  clearInterval(saveTimer);
  data.stopped = res.stopped;
  run = null;
  if (!res.stopped && opts.suggest) await findSuggestions();
  data.finishedAt = Date.now();
  setRunning(false);
  if (!view.userPicked) {
    const c = counts();
    view.filter = c.broken ? 'broken' : c.soft ? 'soft' : c.anchor ? 'anchor' : 'all';
  }
  render();
  await save();
  const c = counts();
  toast(res.stopped ? 'Stopped. The results so far are kept.' : `Done in ${secs(Date.now() - t0)}: ${plural(c.broken, 'broken URL')}, ${fmt(c.soft)} soft 404, ${fmt(c.redirect)} redirects.`, 6000);
  if (ext && document.hidden) notifyTitle();
}

let suggestCtl = null;
/** New posts for broken blog links (lib/suggest.js: every suggestion is opened and verified first). */
async function findSuggestions() {
  suggestCtl = new AbortController();
  busyNote = 'Finding new posts for broken blog links';
  setRunning(false);
  $('stop').hidden = false;
  try {
    await suggestReplacements([...data.targets.values()], {
      signal: suggestCtl.signal,
      indexCheck: ext && opts.indexCheck,
      createGoogleTab: ext ? createGoogleTab : null,
      checkerOptions: { chainOf: ext ? chainOf : null },
      onProgress: (done, total, log) => {
        busyNote = `Finding new posts · site ${fmt(Math.min(done + 1, total))} / ${fmt(total)}`;
        data.log = log || '';
        changed();
      },
    });
  } catch (e) {
    toast(`New post lookup stopped: ${e?.message || e}`);
  }
  suggestCtl = null;
  busyNote = '';
  data.log = '';
  version++;
}

let saveTimer = 0;
const secs = (ms) => (ms < 60000 ? `${Math.round(ms / 1000)}s` : `${Math.floor(ms / 60000)}m ${Math.round((ms % 60000) / 1000)}s`);

function setRunning(on) {
  $('run').disabled = on;
  $('stop').hidden = !on;
  $('progress').hidden = !on && !busyNote;
  render();
}

function notifyTitle() {
  document.title = `✔ Done · Broken Link Checker`;
  addEventListener('focus', () => (document.title = 'Broken Link Checker · Vefogix Studio'), { once: true });
}

async function save() {
  const strip = (t) => {
    const { state, ...rest } = t;
    return { ...rest, state: t.result ? 'done' : 'queued' };
  };
  await storage.set(DATA_KEY, {
    v: 1,
    mode: data.mode,
    inputs: data.inputs.slice(0, 5000),
    startedAt: data.startedAt,
    finishedAt: data.finishedAt,
    stopped: data.stopped,
    pages: [...data.pages.values()].map(({ ids, ...p }) => p),
    targets: [...data.targets.values()].map(strip),
    links: data.links.slice(0, MAX_SAVED_LINKS),
    truncated: data.links.length > MAX_SAVED_LINKS,
  });
  renderSaved();
}

function restore(saved) {
  if (!saved?.v) return;
  data = emptyData();
  Object.assign(data, { mode: saved.mode, inputs: saved.inputs || [], startedAt: saved.startedAt, finishedAt: saved.finishedAt, stopped: saved.stopped, fromPopup: saved.fromPopup || null, popupRunning: !!saved.running });
  for (const p of saved.pages || []) data.pages.set(p.key, { ...p, state: p.result ? 'done' : 'queued' });
  for (const t of saved.targets || []) data.targets.set(t.key, t);
  data.links = saved.links || [];
  for (const l of data.links) {
    const k = l.kind === 'anchor' ? `#${l.page}` : urlKey(l.url);
    let arr = data.occ.get(k);
    if (!arr) data.occ.set(k, (arr = []));
    arr.push(l);
  }
  view.name = data.mode === 'urls' ? 'urls' : 'links';
  const c = counts();
  view.filter = c.broken ? 'broken' : c.soft ? 'soft' : 'all';
}

function renderSaved() {
  $('savedInfo').textContent = data.finishedAt ? `Last check: ${new Date(data.finishedAt).toLocaleString()}${data.stopped ? ' (stopped)' : ''}` : '';
}

// ---------- re-check and browser verification ----------

const unverified = (t) => t.result && (t.result.cat === 'blocked' || t.result.cat === 'error');
const recheckable = (t) => t.result && ['broken', 'soft', 'error', 'blocked'].includes(t.result.cat);

async function recheck(list) {
  if (run || busyNote || !list.length) return;
  if (!(await ensureAccess())) return;
  busyNote = `Re-checking ${plural(list.length, 'URL')}`;
  setRunning(false);
  const checker = createChecker({ ...runOptions(), concurrency: Math.min(opts.concurrency, 12) });
  let done = 0;
  await Promise.all(
    list.map(async (t) => {
      t.state = 'checking';
      changed();
      const r = await checker.check(t.url, t.kinds?.[0] || 'link');
      if (r) t.result = r;
      t.state = 'done';
      busyNote = `Re-checking ${fmt(++done)} / ${fmt(list.length)}`;
      changed();
    })
  );
  busyNote = '';
  setRunning(false);
  await save();
  toast(`Checked ${plural(list.length, 'URL')} again.`);
}

/** Opens URLs as a real visitor (minimized window): gets past most bot protection. */
async function verifyInBrowser(list) {
  if (!ext || run || busyNote || !list.length) return;
  if (!(await ensureAccess())) return;
  let win;
  try {
    win = await chrome.windows.create({ url: 'about:blank', state: 'minimized', focused: false });
  } catch {
    return toast('Could not open the background window.');
  }
  const codes = new Map(); // tabId -> last main-frame status
  const onDone = (d) => d.type === 'main_frame' && codes.set(d.tabId, d.statusCode);
  const onError = (d) => d.type === 'main_frame' && codes.set(d.tabId, -1);
  chrome.webRequest.onCompleted.addListener(onDone, { urls: ['http://*/*', 'https://*/*'], windowId: win.id, types: ['main_frame'] });
  chrome.webRequest.onErrorOccurred.addListener(onError, { urls: ['http://*/*', 'https://*/*'], windowId: win.id, types: ['main_frame'] });
  busyNote = `Opening ${plural(list.length, 'URL')} in a browser tab`;
  setRunning(false);
  let done = 0;
  const queue = list.slice();
  const lane = async () => {
    while (queue.length) {
      const t = queue.shift();
      t.state = 'checking';
      changed();
      let tab;
      try {
        tab = await chrome.tabs.create({ windowId: win.id, url: t.url, active: false });
        const end = Date.now() + 25000;
        while (Date.now() < end) {
          const cur = await chrome.tabs.get(tab.id);
          if (cur.status === 'complete' && codes.has(tab.id)) break;
          await new Promise((r) => setTimeout(r, 400));
        }
        await new Promise((r) => setTimeout(r, 1200));
        let info = null;
        for (let i = 0; i < 6; i++) {
          info = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => ({ title: document.title, url: location.href, text: (document.body?.innerText || '').slice(0, 3000) }) }).then((r) => r[0]?.result, () => null);
          if (!info || !/just a moment|checking your browser|verif|attention required/i.test(info.title)) break;
          await new Promise((r) => setTimeout(r, 2500));
        }
        const code = codes.get(tab.id);
        const prev = t.result;
        const base = { ...prev, at: Date.now(), browser: true, code: code > 0 ? code : prev.code, finalUrl: info?.url || prev.finalUrl };
        if (code === -1 && !info) t.result = { ...base, cat: 'broken', reason: 'Does not open in the browser either' };
        else if (info && /just a moment|checking your browser|verif|captcha|attention required/i.test(info.title)) t.result = { ...base, cat: 'blocked', reason: 'Still behind bot protection in a browser tab' };
        else if (code >= 400 && code !== 403) t.result = { ...base, cat: 'broken', reason: `${code} ${statusText(code)} (in a browser tab)` };
        else if (info && /\b404\b|page not found|not found/i.test(info.title) && info.text.length < 4000) t.result = { ...base, cat: 'soft', reason: `Soft 404 in a browser tab: "${info.title.slice(0, 70)}"` };
        else if (info) t.result = { ...base, cat: urlKey(info.url) !== urlKey(t.url) ? 'redirect' : 'ok', reason: `Opens fine in a browser tab${code > 0 ? ` (${code})` : ''}${urlKey(info.url) !== urlKey(t.url) ? `, ends at ${short(info.url)}` : ''}` };
      } catch {
        /* keep the old result */
      } finally {
        if (tab) chrome.tabs.remove(tab.id).catch(() => {});
        codes.delete(tab?.id);
      }
      t.state = 'done';
      busyNote = `Browser check ${fmt(++done)} / ${fmt(list.length)}`;
      changed();
    }
  };
  try {
    await Promise.all([lane(), lane(), lane()]);
  } finally {
    chrome.webRequest.onCompleted.removeListener(onDone);
    chrome.webRequest.onErrorOccurred.removeListener(onError);
    chrome.windows.remove(win.id).catch(() => {});
  }
  busyNote = '';
  setRunning(false);
  await save();
  toast(`Opened ${plural(list.length, 'URL')} in a browser tab.`);
}

// ---------- reading the results ----------

const FILTERS = [
  { key: 'broken', label: 'Broken', tip: '404, 410, server errors, dead domains, redirect loops' },
  { key: 'soft', label: 'Soft 404', tip: 'Answers 200 but the page is gone: "page not found", redirected to the homepage, or a parked domain' },
  { key: 'dead', label: 'Expired domains', tip: 'The domain no longer resolves. Shown with whether it can be registered' },
  { key: 'anchor', label: 'Broken #anchors', tip: 'Links to a #section that is not on the page' },
  { key: 'suggested', label: 'New post suggested', tip: 'Broken blog links with a working, newer post of the same site to link instead' },
  { key: 'redirect', label: 'Redirects', tip: 'Work, but go through one or more redirects' },
  { key: 'unverified', label: 'Unverified', tip: 'Bot protection, rate limits or timeouts: the checker could not see the page. Use "Open in browser"' },
  { key: 'ok', label: 'OK', tip: 'Working links' },
  { key: 'all', label: 'All URLs', tip: 'Every URL found' },
];

const catOf = (t) => (!t ? 'busy' : t.result ? t.result.cat : 'busy');
function inFilter(f, t, l) {
  if (f === 'all') return true;
  if (f === 'anchor') return !!l?.badFragment;
  if (l?.badFragment) return false;
  const c = catOf(t);
  if (f === 'dead') return !!t?.result?.dead;
  if (f === 'suggested') return !!t?.suggestion;
  if (f === 'unverified') return c === 'blocked' || c === 'error';
  return c === f;
}

let countCache = { v: -1 };
function counts() {
  if (countCache.v === version) return countCache;
  const c = { v: version, all: 0, broken: 0, soft: 0, dead: 0, anchor: 0, suggested: 0, redirect: 0, unverified: 0, ok: 0, busy: 0, skipped: 0, occ: {} };
  for (const t of data.targets.values()) {
    c.all++;
    const cat = catOf(t);
    if (cat === 'busy') c.busy++;
    else if (cat === 'blocked' || cat === 'error') c.unverified++;
    else c[cat] = (c[cat] || 0) + 1;
    if (t.result?.dead) c.dead++;
    if (t.suggestion) c.suggested++;
  }
  for (const l of data.links) {
    if (l.badFragment) {
      c.anchor++;
      continue;
    }
    const t = data.targets.get(urlKey(l.url));
    for (const f of ['broken', 'soft', 'dead', 'suggested', 'redirect', 'unverified', 'ok']) if (inFilter(f, t, l)) c.occ[f] = (c.occ[f] || 0) + 1;
  }
  c.occ.anchor = c.anchor;
  countCache = c;
  return c;
}

let pageStatsCache = { v: -1, map: new Map() };
function pageStats() {
  if (pageStatsCache.v === version) return pageStatsCache.map;
  const map = new Map();
  for (const l of data.links) {
    let s = map.get(l.page);
    if (!s) map.set(l.page, (s = { links: 0, problems: 0, broken: 0, redirect: 0, cats: new Set() }));
    s.links++;
    const t = l.badFragment ? null : data.targets.get(urlKey(l.url));
    const cat = l.badFragment ? 'anchor' : catOf(t);
    s.cats.add(cat);
    if (t?.result?.dead) s.cats.add('dead');
    if (cat === 'blocked' || cat === 'error') s.cats.add('unverified');
    if (isProblem(cat) || cat === 'anchor') s.problems++;
    if (cat === 'broken') s.broken++;
    if (cat === 'redirect') s.redirect++;
  }
  pageStatsCache = { v: version, map };
  return map;
}

function matchesQuery(parts) {
  if (!view.query) return true;
  return parts.join(' ').toLowerCase().includes(view.query);
}

const SIDE_OK = (internal) => !view.side || (view.side === 'int' ? internal : !internal);

function badge(t, l) {
  if (l?.badFragment) return `<span class="badge anchor" title="#${esc(l.fragment)} is not on that page">#anchor</span>`;
  const cat = catOf(t);
  if (cat === 'busy' || t?.state === 'checking') return `<span class="badge busy">Checking</span>`;
  const r = t.result;
  const cls = r.dead ? 'dead' : cat;
  const text = r.dead ? (r.available ? 'Available' : 'Dead') : r.code ? String(r.code) : CAT[cat]?.label || cat;
  const label = cat === 'ok' ? text : `${text}`;
  return `<span class="badge ${cls}" title="${esc(CAT[cat]?.label || '')}: ${esc(r.reason)}">${esc(label)}</span>`;
}

const pageUrlOf = (key) => data.pages.get(key)?.url || key;
const kindTag = (k) => `<span class="tag">${esc(KIND_LABEL[k] || (k === 'anchor' ? 'Anchor' : k))}</span>`;
const sideTag = (internal) => (internal ? '<span class="tag">Internal</span>' : '<span class="tag ext">External</span>');
const relTag = (l) => (l.nofollow ? `<span class="tag nf" title="rel=&quot;${esc(l.rel)}&quot;">${esc(/sponsored/i.test(l.rel) ? 'sponsored' : /ugc/i.test(l.rel) ? 'ugc' : 'nofollow')}</span>` : '<span class="tag">follow</span>');
const link = (u, text = short(u)) => `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer" title="${esc(u)}">${esc(text)}</a>`;

const COLUMNS = {
  links: [
    { key: 'status', label: 'Status', w: '96px', html: (r) => badge(r.t, r.l), sort: (r) => (r.l.badFragment ? 1.5 : CAT[catOf(r.t)]?.order ?? 9) },
    { key: 'url', label: 'Link URL', w: '27%', html: (r) => (r.l.kind === 'anchor' ? `<span>#${esc(r.l.fragment)}</span>` : link(r.l.url)) + (r.l.fragment && r.l.kind !== 'anchor' ? `<span class="sub">#${esc(r.l.fragment)}</span>` : ''), sort: (r) => r.l.url },
    { key: 'reason', label: 'Problem / result', w: '22%', html: (r) => esc(r.l.badFragment ? `#${r.l.fragment} not found on the page` : r.t?.result?.reason || '') + sugSub(r.t), sort: (r) => r.t?.result?.reason || '' },
    { key: 'anchor', label: 'Anchor text', w: '15%', html: (r) => (r.l.text ? esc(r.l.text) : '<span class="muted">(none)</span>'), sort: (r) => r.l.text || '' },
    { key: 'page', label: 'Found on', w: '20%', html: (r) => link(pageUrlOf(r.l.page)), sort: (r) => pageUrlOf(r.l.page) },
    { key: 'kind', label: 'Type', w: '78px', html: (r) => kindTag(r.l.kind), sort: (r) => r.l.kind },
    { key: 'where', label: 'Where', w: '84px', html: (r) => `<span class="tag">${esc(r.l.position || '')}</span>`, sort: (r) => r.l.position },
    { key: 'side', label: 'Link', w: '92px', html: (r) => `${sideTag(r.l.internal)}`, sort: (r) => (r.l.internal ? 0 : 1) },
    { key: 'rel', label: 'rel', w: '84px', html: (r) => relTag(r.l), sort: (r) => (r.l.nofollow ? 1 : 0) },
  ],
  urls: [
    { key: 'status', label: 'Status', w: '96px', html: (r) => badge(r.t), sort: (r) => CAT[catOf(r.t)]?.order ?? 9 },
    { key: 'url', label: 'URL', w: '32%', html: (r) => link(r.t.url) + (r.t.result?.finalUrl && urlKey(r.t.result.finalUrl) !== r.t.key ? `<span class="sub">→ ${esc(short(r.t.result.finalUrl))}</span>` : ''), sort: (r) => r.t.url },
    { key: 'reason', label: 'Problem / result', w: '28%', html: (r) => esc(r.t.result?.reason || '') + sugSub(r.t), sort: (r) => r.t.result?.reason || '' },
    { key: 'refs', label: 'Found on', w: '110px', html: (r) => (r.t.input ? '<span class="muted">your list</span>' : esc(plural(r.occ.length || r.t.refs, 'link'))), sort: (r) => r.occ.length || r.t.refs },
    { key: 'kind', label: 'Type', w: '90px', html: (r) => (r.t.kinds || []).map(kindTag).join(' '), sort: (r) => r.t.kinds?.[0] || '' },
    { key: 'side', label: 'Link', w: '92px', html: (r) => (r.t.input ? '' : sideTag(r.t.internal)), sort: (r) => (r.t.internal ? 0 : 1) },
    { key: 'ms', label: 'Time', w: '72px', html: (r) => (r.t.result?.ms ? `<span class="num">${(r.t.result.ms / 1000).toFixed(1)}s</span>` : ''), sort: (r) => r.t.result?.ms || 0 },
  ],
  pages: [
    { key: 'page', label: 'Page', w: '34%', html: (r) => link(r.p.url) + (r.p.title ? `<span class="sub">${esc(r.p.title)}</span>` : ''), sort: (r) => r.p.url },
    { key: 'status', label: 'Status', w: '96px', html: (r) => (r.p.state !== 'done' ? '<span class="badge busy">Reading</span>' : badge({ result: r.p.result, state: 'done' })), sort: (r) => CAT[r.p.result?.cat]?.order ?? 9 },
    { key: 'problems', label: 'Problems', w: '100px', html: (r) => (r.s.problems ? `<b style="color:var(--bad)">${fmt(r.s.problems)}</b>` : '<span class="muted">0</span>'), sort: (r) => r.s.problems },
    { key: 'links', label: 'Links', w: '80px', html: (r) => fmt(r.s.links), sort: (r) => r.s.links },
    { key: 'redirect', label: 'Redirects', w: '90px', html: (r) => fmt(r.s.redirect), sort: (r) => r.s.redirect },
    { key: 'depth', label: 'Depth', w: '70px', html: (r) => (r.p.depth ?? ''), sort: (r) => r.p.depth ?? 0 },
    { key: 'from', label: 'Found from', w: '24%', html: (r) => (r.p.from ? (r.p.from === '(sitemap)' ? '<span class="muted">sitemap</span>' : link(r.p.from)) : '<span class="muted">start</span>'), sort: (r) => r.p.from },
  ],
};

let rowsCache = { v: -1, key: '', rows: [] };
const INDEX_TEXT = { indexed: 'Indexed in Google', none: 'Not indexed', unknown: 'Index unknown', blocked: 'Index unknown', unchecked: 'Index not checked' };
const sugSub = (t) => (t?.suggestion ? `<span class="sub sug">New post: ${link(t.suggestion.url, short(t.suggestion.url))}</span>` : t?.suggestNote ? `<span class="sub muted">No new post: ${esc(t.suggestNote)}</span>` : '');

function viewRows() {
  const key = JSON.stringify([view.name, view.filter, view.query, view.kind, view.side, view.sort]);
  if (rowsCache.v === version && rowsCache.key === key) return rowsCache.rows;
  let rows = [];
  if (view.name === 'links') {
    for (const l of data.links) {
      const t = l.badFragment ? null : data.targets.get(urlKey(l.url));
      if (!inFilter(view.filter, t, l)) continue;
      if (view.kind && l.kind !== view.kind) continue;
      if (!SIDE_OK(l.internal)) continue;
      if (!matchesQuery([l.url, l.text, pageUrlOf(l.page), t?.result?.reason || ''])) continue;
      rows.push({ id: `l${rows.length}:${l.page}|${l.url}|${l.kind}|${l.fragment}`, l, t });
    }
  } else if (view.name === 'urls') {
    for (const t of data.targets.values()) {
      if (!inFilter(view.filter, t)) continue;
      if (view.filter === 'anchor') continue;
      if (view.kind && !(t.kinds || []).includes(view.kind)) continue;
      if (!t.input && !SIDE_OK(t.internal)) continue;
      const occ = data.occ.get(t.key) || [];
      if (!matchesQuery([t.url, t.result?.reason || '', t.result?.finalUrl || '', t.suggestion?.url || '', ...occ.slice(0, 20).map((l) => l.text)])) continue;
      rows.push({ id: `u:${t.key}`, t, occ });
    }
  } else {
    const stats = pageStats();
    const blank = { links: 0, problems: 0, broken: 0, redirect: 0, cats: new Set() };
    for (const p of data.pages.values()) {
      const s = stats.get(p.key) || blank;
      if (view.filter !== 'all' && !s.cats.has(view.filter) && !(view.filter === 'broken' && p.result?.cat === 'broken')) continue;
      if (!matchesQuery([p.url, p.title, p.from])) continue;
      rows.push({ id: `p:${p.key}`, p, s });
    }
  }
  const cols = COLUMNS[view.name];
  const sort = view.sort && cols.find((c) => c.key === view.sort.key) ? view.sort : defaultSort();
  const col = cols.find((c) => c.key === sort.key);
  if (col) {
    rows.sort((a, b) => {
      const x = col.sort(a);
      const y = col.sort(b);
      return (typeof x === 'string' ? String(x).localeCompare(String(y)) : (x ?? 0) - (y ?? 0)) * sort.dir;
    });
  }
  rowsCache = { v: version, key, rows };
  return rows;
}

const defaultSort = () => (view.name === 'pages' ? { key: 'problems', dir: -1 } : view.name === 'urls' && view.filter !== 'all' ? { key: 'refs', dir: -1 } : { key: 'status', dir: 1 });

// ---------- rendering ----------

let renderTimer = 0;
function changed() {
  version++;
  if (renderTimer) return;
  renderTimer = setTimeout(() => {
    renderTimer = 0;
    render();
  }, run ? 450 : 60);
}

function render() {
  $('results').hidden = !data.targets.size && !data.pages.size && !run;
  renderProgress();
  renderCards();
  renderToolbar();
  renderTable();
  renderSaved();
}

function renderProgress() {
  const on = !!run || !!busyNote;
  $('progress').hidden = !on;
  if (!on) {
    document.title = 'Broken Link Checker · Vefogix Studio';
    return;
  }
  const c = counts();
  const total = data.targets.size;
  const done = total - c.busy;
  const pagesDone = [...data.pages.values()].filter((p) => p.state === 'done').length;
  const elapsed = Date.now() - data.startedAt;
  const rate = done / Math.max(1, elapsed / 1000);
  let pct;
  let title;
  const bits = [];
  if (busyNote) {
    title = busyNote;
    pct = 100 * (done / Math.max(1, total));
  } else if (data.mode === 'urls') {
    title = `Checking URLs · ${fmt(done)} / ${fmt(total)}`;
    pct = (done / Math.max(1, total)) * 100;
  } else {
    title = data.mode === 'crawl' ? `Crawling · ${fmt(pagesDone)} / ${fmt(data.pages.size)} pages read` : `Reading pages · ${fmt(pagesDone)} / ${fmt(data.pages.size)}`;
    bits.push(`${fmt(done)} / ${fmt(total)} URLs checked`);
    // The crawl keeps finding pages, so the bar mixes pages read and URLs checked.
    pct = ((pagesDone / Math.max(1, data.pages.size)) * 0.5 + (done / Math.max(1, total)) * 0.5) * 100;
  }
  if (c.broken) bits.push(`${fmt(c.broken)} broken`);
  if (c.soft) bits.push(`${fmt(c.soft)} soft 404`);
  if (!busyNote && rate > 0.2) bits.push(`${rate.toFixed(1)} URLs/s`);
  if (!busyNote && c.busy && rate > 0.2) {
    const left = c.busy / rate;
    if (left > 20) bits.push(`about ${secs(left * 1000)} left`);
  }
  $('pTitle').textContent = title;
  $('pText').textContent = bits.join(' · ');
  $('bar').style.width = `${Math.min(100, pct).toFixed(1)}%`;
  $('pLog').textContent = data.log || '';
  document.title = `${Math.floor(pct)}% · Broken Link Checker`;
}

function renderCards() {
  const c = counts();
  $('cards').innerHTML = FILTERS.filter((f) => f.key === 'all' || f.key === 'broken' || f.key === 'soft' || f.key === 'redirect' || f.key === 'ok' || c[f.key] > 0)
    .map((f) => {
      const n = c[f.key] || 0;
      const occ = c.occ[f.key];
      const sub = f.key === 'anchor' ? '' : occ != null && occ !== n && data.links.length ? `${fmt(occ)} links` : '';
      return `<button type="button" class="stat${n ? '' : ' zero'}" data-f="${f.key}" aria-pressed="${view.filter === f.key}" title="${esc(f.tip)}"><b>${fmt(n)}</b><span>${esc(f.label)}${sub ? ` <small class="muted">· ${esc(sub)}</small>` : ''}</span></button>`;
    })
    .join('');
}

function renderToolbar() {
  const hasPages = data.pages.size > 0;
  for (const b of $('views').querySelectorAll('button')) {
    b.setAttribute('aria-selected', String(b.dataset.view === view.name));
    b.hidden = (b.dataset.view === 'pages' || b.dataset.view === 'links') && !hasPages && data.mode === 'urls';
  }
  $('nLinks').textContent = fmt(data.links.length);
  $('nUrls').textContent = fmt(data.targets.size);
  $('nPages').textContent = fmt(data.pages.size);
  for (const b of $('sideFilter').querySelectorAll('button')) b.classList.toggle('on', b.dataset.v === view.side);
  $('sideFilter').hidden = view.name === 'pages';
  $('kindFilter').hidden = view.name === 'pages';

  const idle = !run && !busyNote;
  const re = [...data.targets.values()].filter(recheckable);
  $('recheck').hidden = !idle || !re.length;
  $('recheck').textContent = `Re-check problems (${fmt(re.length)})`;
  const ver = [...data.targets.values()].filter(unverified);
  $('verify').hidden = !ext || !idle || !ver.length;
  $('verify').textContent = `Open unverified in browser (${fmt(ver.length)})`;
  const any = data.targets.size > 0;
  for (const b of [$('copy'), $('csv'), $('xlsx')]) b.disabled = !any;
}

function renderTable() {
  const cols = COLUMNS[view.name];
  const sort = view.sort && cols.find((c) => c.key === view.sort.key) ? view.sort : defaultSort();
  $('thead').innerHTML = `<tr>${cols.map((c) => `<th style="width:${c.w}" data-sort="${c.key}"${sort.key === c.key ? ` aria-sort="${sort.dir > 0 ? 'ascending' : 'descending'}"` : ''}>${esc(c.label)}</th>`).join('')}</tr>`;
  const rows = viewRows();
  const shown = rows.slice(0, view.limit);
  $('tbody').innerHTML = shown
    .map((r) => {
      const isOpen = open.has(r.id);
      return `<tr class="row${isOpen ? ' open' : ''}" data-id="${esc(r.id)}">${cols.map((c) => `<td>${c.html(r)}</td>`).join('')}</tr>${isOpen ? `<tr class="detail"><td colspan="${cols.length}">${detail(r)}</td></tr>` : ''}`;
    })
    .join('');
  const empty = !rows.length;
  $('empty').hidden = !empty;
  if (empty) {
    const nothing = view.filter !== 'all' && !run && data.finishedAt;
    $('empty').innerHTML = nothing ? `<b>Nothing here.</b>No ${esc(FILTERS.find((f) => f.key === view.filter)?.label.toLowerCase() || 'rows')} found${view.query || view.kind || view.side ? ' with these filters' : ''}.` : run ? 'Results appear here as they come in…' : 'No rows match these filters.';
  }
  $('more').hidden = rows.length <= view.limit;
  $('more').textContent = `Show ${fmt(Math.min(PAGE_SIZE * 3, rows.length - view.limit))} more (${fmt(rows.length - view.limit)} hidden)`;
}

function chainHtml(r) {
  const res = r.result;
  if (!res?.chain?.length) return '';
  const hops = res.chain.map((h) => `<li><span class="code">${h.code || '3xx'}</span>${link(h.url, h.url)}</li>`).join('');
  const end = `<li><span class="code ${res.code >= 400 ? 'bad' : 'ok'}">${res.code || ''}</span>${link(res.finalUrl, res.finalUrl)}</li>`;
  return `<h4>Redirect chain</h4><ul class="chain">${hops}${end}</ul>`;
}

function sourcesHtml(occ) {
  if (!occ?.length) return '';
  const items = occ.slice(0, 150).map((l) => {
    const page = pageUrlOf(l.page);
    const text = l.text && !/^\[/.test(l.text) ? l.text.slice(0, 80) : '';
    const jump = text ? `${page}#:~:text=${encodeURIComponent(text)}` : page;
    return `<li>${link(page)}<span class="anchor-text">${l.text ? esc(l.text) : '<i>(no anchor text)</i>'}</span><span class="where"><span class="tag">${esc(l.position || '')}</span>${relTag(l)}<a class="tag" href="${esc(jump)}" target="_blank" rel="noopener noreferrer" title="Open the page at this link">Show</a></span></li>`;
  });
  return `<h4>Found on ${plural(occ.length, 'page link', 'page links')}</h4><ul class="sources">${items.join('')}</ul>${occ.length > 150 ? `<p class="muted">+ ${fmt(occ.length - 150)} more in the Excel export</p>` : ''}`;
}

function detail(r) {
  if (r.p) {
    const p = r.p;
    const probs = data.links.filter((l) => l.page === p.key && (l.badFragment || isProblem(catOf(data.targets.get(urlKey(l.url))))));
    const list = probs.slice(0, 100).map((l) => {
      const t = data.targets.get(urlKey(l.url));
      return `<li>${link(l.url || p.url, l.kind === 'anchor' ? `#${l.fragment}` : short(l.url))}<span class="anchor-text">${esc(l.badFragment ? `#${l.fragment} not found` : t?.result?.reason || '')} · "${esc(l.text || '')}"</span><span class="where">${badge(t, l)}</span></li>`;
    });
    return `<div class="d-grid"><div><h4>Page</h4><dl class="facts">${facts([
      ['Status', p.result ? (p.result.code && !String(p.result.reason || '').startsWith(String(p.result.code)) ? `${p.result.code} ${p.result.reason || ''}` : p.result.reason || '') : 'Reading…'],
      ['Title', p.title],
      ['Redirects to', p.redirectsTo],
      ['Found from', p.from],
      ['Depth', p.depth],
      ['noindex', p.noindex ? 'Yes: this page asks Google not to index it' : ''],
    ])}</dl>${chainHtml(p)}</div><div><h4>${probs.length ? `${plural(probs.length, 'problem link')} on this page` : 'No problem links on this page'}</h4><ul class="sources">${list.join('')}</ul></div></div>`;
  }
  const t = r.t || (r.l && data.targets.get(urlKey(r.l.url)));
  if (!t) {
    const l = r.l;
    return `<dl class="facts">${facts([['Problem', `The page has no element with id or name "${l.fragment}"`], ['Page', pageUrlOf(l.page)], ['Link text', l.text]])}</dl>`;
  }
  const res = t.result || {};
  const occ = data.occ.get(t.key) || [];
  const wayback = `https://web.archive.org/web/2024*/${t.url}`;
  const domain = res.domain || bareHost(t.host);
  const avail = res.dead
    ? `<div class="avail"><b>${res.available ? `${esc(domain)} looks unregistered: you may be able to buy it` : res.available === false ? `${esc(domain)} is registered but not working` : `${esc(domain)} does not resolve`}</b><br>${plural(occ.length || t.refs, 'link')} still point to it.${res.expires ? ` Registration ends / ended: ${esc(String(res.expires).slice(0, 10))}.` : ''} <a href="https://lookup.icann.org/en/lookup?name=${encodeURIComponent(domain)}" target="_blank" rel="noopener noreferrer">Registration lookup</a></div>`
    : '';
  return `<div class="d-grid"><div><h4>Result</h4><dl class="facts">${facts([
    ['Status', t.state === 'checking' ? 'Checking…' : `${res.code ?? '—'} ${res.code ? statusText(res.code) : ''}`],
    ['Problem / result', res.reason],
    ['Final URL', res.finalUrl && urlKey(res.finalUrl) !== t.key ? res.finalUrl : ''],
    ['Page title', res.title],
    ['Content type', res.type],
    ['Response time', res.ms ? `${(res.ms / 1000).toFixed(2)}s` : ''],
    ['Checked', res.at ? `${new Date(res.at).toLocaleString()}${res.browser ? ' (in a browser tab)' : ''}` : ''],
  ])}</dl>${avail}${sugHtml(t)}${chainHtml(t)}<div class="d-actions">
    <a class="btn sm" href="${esc(t.url)}" target="_blank" rel="noopener noreferrer"><svg><use href="#i-open"/></svg>Open</a>
    <a class="btn sm" href="${esc(wayback)}" target="_blank" rel="noopener noreferrer" title="Old copies of this page: rebuild the content and ask for the link">Wayback Machine</a>
    <button type="button" class="btn sm" data-act="copy-url" data-url="${esc(t.url)}">Copy URL</button>
    <button type="button" class="btn sm" data-act="recheck-one" data-key="${esc(t.key)}">Re-check</button>
    ${ext ? `<button type="button" class="btn sm" data-act="verify-one" data-key="${esc(t.key)}">Open in browser</button>` : ''}
  </div></div><div>${sourcesHtml(occ)}</div></div>`;
}

function sugHtml(t) {
  const s = t.suggestion;
  if (!s) return t.suggestNote ? `<h4>Suggested new post</h4><p class="muted">${esc(t.suggestNote)}</p>` : '';
  return `<h4>Suggested new post</h4><div class="sug-box">${link(s.url, s.url)}${s.title ? `<span class="sub">${esc(s.title)}</span>` : ''}<span class="sub">${esc([s.date ? new Date(s.date).toLocaleDateString() : '', s.why].filter(Boolean).join(' · '))}</span><button type="button" class="btn sm" data-act="copy-url" data-url="${esc(s.url)}">Copy new post URL</button></div>`;
}

const facts = (pairs) =>
  pairs
    .filter(([, v]) => v !== '' && v != null && v !== false)
    .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`)
    .join('');

// ---------- export ----------

const catText = (t, l) => (l?.badFragment ? 'Broken #anchor' : t?.result ? (t.result.dead ? 'Expired domain' : CAT[t.result.cat]?.label || t.result.cat) : 'Not checked');
const catStyle = (t, l) => {
  const c = l?.badFragment ? 'soft' : t?.result?.cat;
  return { broken: 'bad', soft: 'warn', redirect: 'warn', ok: 'good', blocked: 'muted', error: 'muted', skipped: 'muted' }[c];
};
const chainText = (res) => (res?.chain?.length ? [...res.chain.map((h) => `${h.code || '3xx'} ${h.url}`), `${res.code || ''} ${res.finalUrl}`].join(' → ') : '');

function linkRow(l) {
  const t = l.badFragment ? null : data.targets.get(urlKey(l.url));
  const res = t?.result;
  const page = pageUrlOf(l.page);
  return [
    { v: catText(t, l), style: catStyle(t, l) },
    res?.code ?? '',
    l.kind === 'anchor' ? { v: `${page}#${l.fragment}`, href: `${page}#${l.fragment}` } : { v: l.url + (l.fragment ? `#${l.fragment}` : ''), href: l.url },
    l.badFragment ? `#${l.fragment} not found on the page` : res?.reason || '',
    l.text || '',
    { v: page, href: page },
    KIND_LABEL[l.kind] || l.kind,
    l.position || '',
    l.internal ? 'Internal' : 'External',
    l.nofollow ? l.rel || 'nofollow' : 'follow',
    res?.finalUrl && urlKey(res.finalUrl) !== urlKey(l.url) ? res.finalUrl : '',
    res?.dead ? (res.available ? 'Yes' : res.available === false ? 'No (registered)' : 'Unknown') : '',
    t?.suggestion ? { v: t.suggestion.url, href: t.suggestion.url } : t?.suggestNote || '',
  ];
}
const LINK_COLS = [['Status', 16], ['HTTP', 7], ['Link URL', 50], ['Problem / result', 44], ['Anchor text', 30], ['Found on page', 50], ['Type', 9], ['Where', 10], ['Internal / external', 12], ['rel', 14], ['Final URL', 40], ['Domain available', 14], ['Suggested new post', 50]];

function urlRow(t) {
  const res = t.result || {};
  const occ = data.occ.get(t.key) || [];
  return [
    { v: catText(t), style: catStyle(t) },
    res.code ?? '',
    { v: t.url, href: t.url },
    res.reason || '',
    t.input ? 'your list' : occ.length || t.refs,
    occ[0] ? { v: pageUrlOf(occ[0].page), href: pageUrlOf(occ[0].page) } : '',
    occ[0]?.text || '',
    (t.kinds || []).map((k) => KIND_LABEL[k] || k).join(', '),
    t.input ? '' : t.internal ? 'Internal' : 'External',
    res.finalUrl && urlKey(res.finalUrl) !== t.key ? res.finalUrl : '',
    chainText(res),
    res.ms ? +(res.ms / 1000).toFixed(2) : '',
    res.dead ? (res.available ? 'Yes' : res.available === false ? 'No (registered)' : 'Unknown') : '',
    t.suggestion ? { v: t.suggestion.url, href: t.suggestion.url } : t.suggestNote || '',
    t.suggestion?.title || '',
    t.suggestion ? INDEX_TEXT[t.suggestion.index] || '' : '',
  ];
}
const URL_COLS = [['Status', 16], ['HTTP', 7], ['URL', 54], ['Problem / result', 44], ['Found on (links)', 12], ['First found on', 46], ['Anchor text', 28], ['Type', 12], ['Internal / external', 12], ['Final URL', 40], ['Redirect chain', 60], ['Seconds', 9], ['Domain available', 14], ['Suggested new post', 50], ['Post title', 36], ['Google index', 16]];

function pageRow(p) {
  const s = pageStats().get(p.key) || { links: 0, problems: 0, redirect: 0 };
  return [{ v: p.url, href: p.url }, p.result?.code ?? '', { v: catText({ result: p.result }), style: catStyle({ result: p.result }) }, p.title || '', p.depth ?? '', s.links, s.problems, s.redirect, p.from || '', p.redirectsTo || '', p.noindex ? 'Yes' : ''];
}
const PAGE_COLS = [['Page', 54], ['HTTP', 7], ['Status', 14], ['Title', 40], ['Depth', 7], ['Links', 8], ['Problem links', 12], ['Redirect links', 12], ['Found from', 44], ['Redirects to', 40], ['noindex', 9]];

function currentExport() {
  const rows = viewRows();
  if (view.name === 'links') return { cols: LINK_COLS, rows: rows.map((r) => linkRow(r.l)) };
  if (view.name === 'urls') return { cols: URL_COLS, rows: rows.map((r) => urlRow(r.t)) };
  return { cols: PAGE_COLS, rows: rows.map((r) => pageRow(r.p)) };
}

function delimited(sep) {
  const { cols, rows } = currentExport();
  const plain = (c) => {
    const v = c && typeof c === 'object' ? c.v : c;
    return v == null ? '' : String(v);
  };
  const q = (v) => {
    let s = plain(v);
    if (sep === ',') {
      if (/^[=+\-@]/.test(s)) s = `'${s}`;
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    }
    return s.replace(/[\t\r\n]+/g, ' ');
  };
  return [cols.map(([h]) => q(h)).join(sep), ...rows.map((r) => r.map(q).join(sep))].join('\r\n');
}

function exportXlsx() {
  const c = counts();
  const sheet = (name, cols, rows) => ({ name, columns: cols.map(([header, width]) => ({ header, width })), rows });
  const problemLinks = data.links.filter((l) => l.badFragment || isProblem(catOf(data.targets.get(urlKey(l.url)))) || data.targets.get(urlKey(l.url))?.result?.dead);
  const targets = [...data.targets.values()].sort((a, b) => (CAT[catOf(a)]?.order ?? 9) - (CAT[catOf(b)]?.order ?? 9));
  const dead = targets.filter((t) => t.result?.dead);
  const domains = new Map();
  for (const t of dead) {
    const d = t.result.domain || bareHost(t.host);
    const e = domains.get(d) || { d, available: t.result.available, reason: t.result.reason, links: 0, urls: 0, example: '' };
    e.urls++;
    e.links += (data.occ.get(t.key) || []).length || t.refs;
    e.example ||= pageUrlOf((data.occ.get(t.key) || [])[0]?.page || '');
    domains.set(d, e);
  }
  const summary = [
    [{ v: 'Checked', style: 'muted' }, new Date(data.finishedAt || Date.now()).toLocaleString()],
    ['Mode', { crawl: 'Crawl websites', pages: 'Check pages', urls: 'Check URLs' }[data.mode] || ''],
    ['Inputs', data.inputs.length],
    ['Pages read', data.pages.size],
    ['Links found', data.links.length],
    ['Unique URLs checked', data.targets.size],
    ['', ''],
    [{ v: 'Broken URLs', style: 'bad' }, c.broken],
    [{ v: 'Soft 404 URLs', style: 'warn' }, c.soft],
    [{ v: 'Expired / dead domains', style: 'bad' }, domains.size],
    [{ v: 'Broken #anchor links', style: 'warn' }, c.anchor],
    [{ v: 'New posts suggested', style: 'good' }, c.suggested],
    [{ v: 'Redirects', style: 'warn' }, c.redirect],
    ['Unverified (bot protection, timeouts)', c.unverified],
    [{ v: 'OK', style: 'good' }, c.ok],
    ['Links that point to a problem URL', problemLinks.length],
  ];
  const sheets = [sheet('Summary', [['Metric', 40], ['Value', 24]], summary)];
  if (data.links.length) sheets.push(sheet('Broken links', LINK_COLS, problemLinks.map(linkRow)));
  sheets.push(sheet('Unique URLs', URL_COLS, targets.map(urlRow)));
  if (domains.size) sheets.push(sheet('Expired domains', [['Domain', 32], ['Can be registered', 16], ['Details', 50], ['URLs', 8], ['Links pointing to it', 14], ['Example page', 50]], [...domains.values()].sort((a, b) => b.links - a.links).map((e) => [e.d, e.available ? { v: 'Yes', style: 'good' } : e.available === false ? 'No' : 'Unknown', e.reason, e.urls, e.links, e.example ? { v: e.example, href: e.example } : ''])));
  const sugs = targets.filter((t) => t.suggestion);
  if (sugs.length) sheets.push(sheet('Suggested posts', [['Broken URL', 50], ['Status', 12], ['Suggested new post', 54], ['Post title', 40], ['Post date', 14], ['Google index', 16], ['Why this post', 44]], sugs.map((t) => [{ v: t.url, href: t.url }, { v: catText(t), style: catStyle(t) }, { v: t.suggestion.url, href: t.suggestion.url }, t.suggestion.title || '', t.suggestion.date ? new Date(t.suggestion.date).toLocaleDateString() : '', { v: INDEX_TEXT[t.suggestion.index] || '', style: t.suggestion.index === 'indexed' ? 'good' : 'muted' }, t.suggestion.why || ''])));
  const redirects = targets.filter((t) => t.result?.cat === 'redirect');
  if (redirects.length) sheets.push(sheet('Redirects', URL_COLS, redirects.map(urlRow)));
  if (data.pages.size) sheets.push(sheet('Pages', PAGE_COLS, [...data.pages.values()].map(pageRow)));
  if (data.links.length) sheets.push(sheet('All links', LINK_COLS, data.links.slice(0, 150000).map(linkRow)));
  download(buildXlsx(sheets), `broken-links_${stamp()}.xlsx`);
  toast('Excel file saved.');
}

// ---------- events ----------

function bind() {
  for (const b of document.querySelectorAll('.modes button')) {
    b.addEventListener('click', () => {
      opts.mode = b.dataset.mode;
      renderOptions();
      saveOpts();
    });
  }
  for (const seg of document.querySelectorAll('.seg[data-opt]')) {
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const v = b.dataset.v;
      opts[seg.dataset.opt] = /^\d+$/.test(v) ? Number(v) : v;
      renderOptions();
      saveOpts();
    });
  }
  $('kinds').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    const on = b.getAttribute('aria-pressed') !== 'true';
    for (const k of KIND_GROUPS[b.dataset.kind]) opts.kinds[k] = on;
    if (!Object.values(opts.kinds).some(Boolean)) opts.kinds.link = true;
    renderOptions();
    saveOpts();
  });
  for (const sw of document.querySelectorAll('.sw input[data-opt]')) {
    sw.addEventListener('change', () => {
      opts[sw.dataset.opt] = sw.checked;
      renderOptions();
      saveOpts();
    });
  }
  $('exclude').addEventListener('input', () => {
    opts.exclude = $('exclude').value.split(',').map((s) => s.trim()).filter(Boolean);
    saveOpts();
  });
  $('exclude').addEventListener('change', renderOptions);
  $('input').addEventListener('input', () => {
    renderInputCount();
    saveOpts();
  });
  $('input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      start();
    }
  });
  $('run').addEventListener('click', () => start());
  $('stop').addEventListener('click', () => {
    run?.stop();
    suggestCtl?.abort();
    $('pTitle').textContent = 'Stopping…';
  });
  $('file').addEventListener('change', () => {
    importFile($('file').files[0]);
    $('file').value = '';
  });
  $('clear').addEventListener('click', async () => {
    if (run || busyNote) return toast('Stop the check first.');
    $('input').value = '';
    data = emptyData();
    open.clear();
    version++;
    await storage.remove(DATA_KEY);
    saveOpts();
    render();
    renderInputCount();
    $('input').focus();
  });

  $('cards').addEventListener('click', (e) => {
    const b = e.target.closest('.stat');
    if (!b) return;
    view.filter = b.dataset.f;
    view.userPicked = true;
    view.limit = PAGE_SIZE;
    if (view.filter === 'anchor' && view.name === 'urls') view.name = 'links';
    render();
  });
  $('views').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-view]');
    if (!b) return;
    view.name = b.dataset.view;
    view.sort = null;
    view.limit = PAGE_SIZE;
    render();
  });
  $('search').addEventListener('input', () => {
    view.query = $('search').value.trim().toLowerCase();
    view.limit = PAGE_SIZE;
    renderTable();
  });
  $('kindFilter').addEventListener('change', () => {
    view.kind = $('kindFilter').value;
    view.limit = PAGE_SIZE;
    renderTable();
  });
  $('sideFilter').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    view.side = b.dataset.v;
    view.limit = PAGE_SIZE;
    render();
  });
  $('thead').addEventListener('click', (e) => {
    const key = e.target.closest('th')?.dataset.sort;
    if (!key) return;
    const cur = view.sort?.key === key ? view.sort : null;
    const first = ['url', 'reason', 'anchor', 'page', 'kind', 'where', 'from'].includes(key) ? 1 : key === 'status' ? 1 : -1;
    view.sort = !cur ? { key, dir: first } : cur.dir === first ? { key, dir: -first } : null;
    renderTable();
  });
  $('more').addEventListener('click', () => {
    view.limit += PAGE_SIZE * 3;
    renderTable();
  });
  $('tbody').addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]');
    if (act) {
      const t = act.dataset.key ? data.targets.get(act.dataset.key) : null;
      if (act.dataset.act === 'copy-url') {
        await navigator.clipboard.writeText(act.dataset.url).catch(() => {});
        toast('URL copied.');
      } else if (act.dataset.act === 'recheck-one' && t) recheck([t]);
      else if (act.dataset.act === 'verify-one' && t) verifyInBrowser([t]);
      return;
    }
    if (e.target.closest('a') || getSelection().toString()) return;
    const tr = e.target.closest('tr.row');
    if (!tr) return;
    const id = tr.dataset.id;
    if (open.has(id)) open.delete(id);
    else open.add(id);
    renderTable();
  });
  $('recheck').addEventListener('click', () => recheck([...data.targets.values()].filter(recheckable)));
  $('verify').addEventListener('click', () => {
    const list = [...data.targets.values()].filter(unverified);
    if (list.length > 60 && !confirm(`Open ${list.length} URLs one by one in a minimized window? This takes a few minutes.`)) return;
    verifyInBrowser(list);
  });
  $('copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(delimited('\t'));
      toast(`Copied ${plural(viewRows().length, 'row')}. Paste into Google Sheets or Excel.`);
    } catch {
      toast('Copy failed. Use CSV or Excel instead.');
    }
  });
  $('csv').addEventListener('click', () => download(new Blob(['﻿' + delimited(',')], { type: 'text/csv;charset=utf-8' }), `broken-links-${view.name}_${stamp()}.csv`));
  $('xlsx').addEventListener('click', exportXlsx);

  let depth = 0;
  addEventListener('dragenter', (e) => {
    if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
    depth++;
    $('dropzone').hidden = false;
  });
  addEventListener('dragleave', () => {
    if (--depth <= 0) {
      depth = 0;
      $('dropzone').hidden = true;
    }
  });
  addEventListener('dragover', (e) => e.preventDefault());
  addEventListener('drop', (e) => {
    e.preventDefault();
    depth = 0;
    $('dropzone').hidden = true;
    importFile(e.dataTransfer?.files?.[0]);
  });
  addEventListener('beforeunload', (e) => {
    if (run) e.preventDefault();
  });
  if (ext) {
    chrome.permissions.onAdded.addListener(async () => {
      hasAccess = await chrome.permissions.contains(ALL_URLS);
      $('access').hidden = hasAccess;
      if (hasAccess) startRedirectLog();
    });
  }
}

// ---------- start ----------

(async () => {
  const saved = await storage.get(OPTS_KEY);
  if (saved) {
    const { inputDraft, ...rest } = saved;
    opts = { ...opts, ...rest, kinds: { ...RUN_DEFAULTS.kinds, ...(rest.kinds || {}) } };
    $('input').value = inputDraft || '';
  }
  if (ext) {
    hasAccess = await chrome.permissions.contains(ALL_URLS).catch(() => false);
    if (hasAccess) startRedirectLog();
  }
  // Handover from the popup or the right-click menu: #mode=crawl&input=example.com&run=1
  const hash = new URLSearchParams(location.hash.slice(1));
  let autoRun = false;
  if (hash.get('input')) {
    if (['crawl', 'pages', 'urls'].includes(hash.get('mode'))) opts.mode = hash.get('mode');
    $('input').value = hash.get('input');
    autoRun = hash.get('run') === '1';
    history.replaceState(null, '', location.pathname);
  }
  // "Full checker" in the popup: open the popup's own results, exactly as it found them.
  const fromPopup = hash.get('from') === 'popup';
  if (fromPopup) history.replaceState(null, '', location.pathname);
  const popupData = fromPopup && ext ? await storage.get(FULL_KEY) : null;
  if (popupData?.v) {
    restore(popupData);
    $('input').value = (popupData.inputs || []).join('\n');
    if (popupData.mode) opts.mode = popupData.mode;
    if (!popupData.running) await save();
    // A check still running in the popup: follow it until it ends.
    chrome.storage.onChanged.addListener((ch, area) => {
      const next = area === 'local' && ch[FULL_KEY]?.newValue;
      if (!next?.v || next.fromPopup !== data.fromPopup || run) return;
      restore(next);
      version++;
      render();
      if (!next.running) save().then(() => toast('The popup check finished. Results are complete.'));
    });
  } else restore(await storage.get(DATA_KEY));
  bind();
  renderOptions();
  render();
  if (autoRun) {
    if (hasAccess) start(true);
    else {
      $('access').hidden = false;
      toast('Press Start to allow website access and begin.', 5000);
    }
  } else $('input').focus();
})();
