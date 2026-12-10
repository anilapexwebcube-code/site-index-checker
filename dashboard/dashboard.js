import { parseList, toTarget } from '../lib/parse.js';
import { bareHost, registrableDomain } from '../lib/domain.js';
import { AUDIT_DEFAULTS, assess, auditSite, daysSince, daysUntil, fmtAge, fmtDate, indexedPages } from '../lib/audit.js';
import { buildXlsx, download, readSpreadsheet, stamp } from '../lib/xlsx.js';
import '../lib/vefogix-usage.js';   // usage only → Vefogix Studio

globalThis.VefogixUsage.init('index-checker');

const $ = (id) => document.getElementById(id);
const ROWS_KEY = 'auditRows';
const OPTS_KEY = 'auditSettings';
const INBOX_KEY = 'auditInbox';
const PAGE = 100;
const MAX_ROWS = 20000;
const ALL_URLS = { origins: ['<all_urls>'] };

const VERDICT = {
  bad: { label: 'Critical', cls: 'bad', order: 3, action: 'Remove / pause', tip: 'Serious problem. Remove or pause this listing.' },
  review: { label: 'Review', cls: 'review', order: 2, action: 'Review', tip: 'Small problem. Open the site and decide.' },
  good: { label: 'Healthy', cls: 'good', order: 1, action: 'Keep', tip: 'No problems found. Keep the listing.' },
  pending: { label: 'Not checked', cls: '', order: 0, action: '', tip: 'Press Run checks to check this site.' },
};

// Every problem the audit can report, in plain words, with what to do about it.
// group = the summary card it belongs to; "note" items are information, not problems.
const ISSUES = {
  unregistered: { label: 'Domain not registered', group: 'expiry', help: 'The domain expired and was deleted, so anyone can buy it now. Remove the listing.' },
  expired: { label: 'Domain expired', group: 'expiry', help: 'The owner did not renew the domain. Pause the listing until it is renewed.' },
  hold: { label: 'Domain switched off', group: 'expiry', help: 'The registry has put the domain on hold, so the site cannot open. Pause the listing.' },
  expiring: { label: 'Expiring soon', group: 'expiry', help: 'The domain expires within 30 days. Ask the publisher to renew it.' },
  grace: { label: 'Renewal overdue', group: 'expiry', help: 'The expiry date has passed and the domain is in its grace period. Ask the publisher to renew it.' },
  nodns: { label: 'Site not opening', group: 'dead', help: 'The domain is not connected to any server, so the website cannot open. Remove the listing.' },
  down: { label: 'Site not opening', group: 'dead', help: 'The website did not respond. Open it yourself once to confirm, then remove the listing.' },
  error: { label: 'Error page', group: 'dead', help: 'The homepage shows an error (like 404 or 500) instead of the website.' },
  broken: { label: 'Error page', group: 'dead', help: 'The site shows a database or PHP error instead of its content.' },
  suspended: { label: 'Hosting suspended', group: 'dead', help: 'The hosting company has suspended the site.' },
  placeholder: { label: 'Blank page', group: 'dead', help: 'The homepage is empty, a default server page, or "coming soon".' },
  parked: { label: 'Parked / for sale', group: 'sold', help: 'The domain shows a parking or "for sale" page instead of a real website. Remove the listing.' },
  redirect: { label: 'Redirects to another site', group: 'sold', help: 'Visitors are sent to a different website, so links placed here will not help. Remove the listing.' },
  deindexed: { label: 'Not in Google', group: 'google', help: 'Google shows no pages from this site, so links from it have no SEO value. Remove the listing.' },
  noindex: { label: 'Hidden from Google', group: 'google', help: 'The homepage tells Google not to show it (noindex).' },
  robots: { label: 'Blocked for Google', group: 'google', help: 'The robots.txt file stops Google from reading the site.' },
  lowindex: { label: 'Few pages in Google', group: 'google', help: 'Google shows fewer than 10 pages from this site. Check the site before selling links.' },
  indexratio: { label: 'Few pages in Google', group: 'google', help: 'Most pages in the sitemap are missing from Google. Check the site before selling links.' },
  protected: { label: 'Could not check', group: 'other', help: 'The site blocks automatic checks. Open it yourself to see if it works.' },
  forbidden: { label: 'Could not check', group: 'other', help: 'The site refused access (403). Open it yourself to see if it works.' },
  spam: { label: 'Maybe hacked', group: 'other', help: 'The homepage has spam words (medicine or gambling). Open it and check if it was hacked.' },
  inactive: { label: 'No new posts', group: 'other', help: 'Nothing new has been published for a long time.' },
  nohttps: { label: 'No HTTPS', group: 'other', help: 'The site only opens with http://, not the secure https://.' },
  slow: { label: 'Slow site', group: 'other', help: 'The homepage took more than 6 seconds to load.' },
  canonical: { label: 'Points to another site', group: 'other', help: 'The homepage says its main version is on a different domain (canonical tag).' },
  dropped: { label: 'Re-bought old domain', group: 'other', help: 'This domain expired in the past and was bought again by someone new.' },
  young: { label: 'New domain', group: 'note', help: 'The domain is less than 6 months old.' },
  wfu: { label: "Has 'Write for us' page", group: 'note', help: 'The site openly advertises guest posts.' },
  nowhois: { label: 'No expiry date', group: 'note', help: 'This kind of domain does not publish its expiry date. Use the WHOIS link to check.' },
  platform: { label: 'Free hosted site', group: 'note', help: 'The site is on a free platform like Blogspot, so there is no domain to expire.' },
};

const issueInfo = (i) => ISSUES[i.code] || { label: i.code, group: 'other', help: '' };
const LEVEL_ORDER = { bad: 0, warn: 1, info: 2 };
const byLevel = (a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level];
const problems = (r) => (r.issues || []).filter((i) => i.level !== 'info').sort(byLevel);
const notes = (r) => (r.issues || []).filter((i) => i.level === 'info');

/** Worst first, one entry per plain label ("Few pages in Google" can come from two checks). */
function uniqueProblems(r) {
  const seen = new Set();
  return problems(r).filter((i) => {
    const label = issueInfo(i).label;
    if (seen.has(label)) return false;
    seen.add(label);
    return true;
  });
}

// The summary cards; each one filters the table.
const GROUPS = {
  dead: { label: 'Site not working', tip: 'Site does not open, shows an error or a blank page, or hosting is suspended' },
  expiry: { label: 'Expired / expiring', tip: 'Domain expired, not registered, switched off, or expiring within 30 days' },
  google: { label: 'Not in Google', tip: 'No pages or very few pages in Google, or the site blocks Google' },
  sold: { label: 'Parked / redirected', tip: 'Domain shows a for-sale page or sends visitors to another website' },
};

let rows = [];
let opts = { ...AUDIT_DEFAULTS };
const view = { search: '', verdict: 'all', group: '', sort: null, limit: PAGE };
let run = null; // { abort, total, done, gTotal, gDone, captcha, startedAt }
let openId = null;
let accessNeeded = false;
let hasAccess = false; // kept in sync so a click can start checks without another prompt

// ---------- helpers ----------

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  node.append(...children.flat().filter((c) => c != null && c !== false));
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

const fmt = (n) => (n == null ? '' : Number(n).toLocaleString());
const plural = (n, word, many = `${word}s`) => `${fmt(n)} ${n === 1 ? word : many}`;
const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2800);
}

function toHost(raw) {
  const t = toTarget(raw, { stripWww: false, domainOnly: true });
  return t ? t.replace(/^\*\./, '') : null;
}

const verdictOf = (r) => r.verdict || 'pending';
const busy = (r) => ['queued', 'checking', 'indexing'].includes(r.state);

function assessRow(r) {
  const a = assess(r, opts);
  r.verdict = a.verdict;
  r.issues = a.issues;
}

// ---------- persistence ----------

const TRANSIENT = ['state', 'indexBusy', 'indexWanted', 'fetchDone'];

function save(now) {
  clearTimeout(save.timer);
  save.pending = true;
  const write = () => {
    save.pending = false;
    return chrome.storage.local
      .set({ [ROWS_KEY]: rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !TRANSIENT.includes(k)))) })
      .catch((e) => toast(`Could not save: ${e.message}`));
  };
  if (now) return write();
  save.timer = setTimeout(write, 800);
}

/** Writes a pending save right away (nothing to do if everything is already stored). */
function flushSave() {
  if (save.pending) save(true);
}

// ---------- adding sites ----------

function addHosts(entries) {
  const byDomain = new Map(rows.map((r) => [r.domain, r]));
  let added = 0;
  let updated = 0;
  let full = 0;
  for (const { host, extra } of entries) {
    const domain = bareHost(host);
    const existing = byDomain.get(domain);
    if (existing) {
      if (extra) {
        existing.extra = { ...existing.extra, ...extra };
        updated++;
      }
      continue;
    }
    if (rows.length >= MAX_ROWS) {
      full++;
      continue;
    }
    const row = { id: crypto.randomUUID(), host, domain, addedAt: Date.now(), extra: extra || null, verdict: 'pending', issues: [], state: 'idle' };
    rows.push(row);
    byDomain.set(domain, row);
    added++;
  }
  if (added || updated) save();
  render();
  return { added, updated, full };
}

function renderAddMeta() {
  const text = $('addInput').value;
  const { items, invalid } = parseList(text, { stripWww: false, domainOnly: true });
  const known = new Set(rows.map((r) => r.domain));
  const fresh = items.filter((t) => !known.has(bareHost(t.replace(/^\*\./, ''))));
  const meta = $('addMeta');
  $('addBtn').disabled = !fresh.length;
  $('addBtn').textContent = fresh.length ? `Add ${plural(fresh.length, 'site')}` : 'Add sites';
  meta.replaceChildren();
  if (!text.trim()) {
    meta.append('Paste a list, or drop a CSV / Excel file anywhere on this page.');
    return;
  }
  meta.append(h('b', { text: plural(fresh.length, 'new site') }), ' ready');
  if (items.length > fresh.length) meta.append(` · ${fmt(items.length - fresh.length)} already in the list`);
  if (invalid.length) meta.append(' · ', h('span', { class: 'bad', text: `${fmt(invalid.length)} invalid` }));
}

function addFromInput() {
  const { items } = parseList($('addInput').value, { stripWww: false, domainOnly: true });
  const res = addHosts(items.map((t) => ({ host: t.replace(/^\*\./, '') })));
  $('addInput').value = '';
  renderAddMeta();
  toast(res.full ? `Added ${fmt(res.added)}. The list is full (${fmt(MAX_ROWS)} sites)` : `Added ${plural(res.added, 'site')}`);
}

// ---------- import ----------

const letter = (i) => {
  let s = '';
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
};

const HEADER_RE = /^(?:web\s*site|website(?:\s*url|\s*link|\s*name)?|site(?:\s*url|\s*name)?|domain(?:\s*name)?|url|link|publisher(?:\s*site)?)s?$/i;

/** Finds the website column (by header, else by content) and keeps the other columns. */
function extractHosts(table) {
  const data = table.filter((r) => r.some((c) => String(c ?? '').trim()));
  if (!data.length) return { entries: [], column: null, skipped: 0 };
  const width = Math.min(Math.max(...data.slice(0, 300).map((r) => r.length)), 60);
  const head = Array.from({ length: width }, (_, i) => String(data[0][i] ?? '').trim());
  const score = head.map((_, i) => data.slice(1, 400).reduce((n, r) => n + (toHost(r[i]) ? 1 : 0), 0));

  let col = head.findIndex((hd) => HEADER_RE.test(hd));
  if (col < 0) col = head.findIndex((hd, i) => /website|domain|url|site/i.test(hd) && score[i] > 0);
  if (col < 0 || !score[col]) col = score.indexOf(Math.max(...score));

  const hasHeader = !toHost(head[col]);
  const headers = head.map((hd, i) => (hasHeader && hd ? hd : `Column ${letter(i)}`));
  const body = hasHeader ? data.slice(1) : data;
  const entries = [];
  for (const r of body) {
    const host = toHost(r[col]);
    if (!host) continue;
    const extra = {};
    headers.forEach((name, i) => {
      const v = String(r[i] ?? '').trim();
      if (i !== col && v) extra[name] = v.slice(0, 500);
    });
    entries.push({ host, extra: Object.keys(extra).length ? extra : null });
  }
  return { entries, column: headers[col], skipped: body.length - entries.length };
}

async function importFile(file) {
  if (!file) return;
  try {
    const table = await readSpreadsheet(file);
    const { entries, column, skipped } = extractHosts(table);
    if (!entries.length) {
      toast(`No domains found in ${file.name}`);
      return;
    }
    const res = addHosts(entries);
    const parts = [`Imported ${plural(res.added, 'new site')} from column "${column}"`];
    if (res.updated) parts.push(`${fmt(res.updated)} updated`);
    if (skipped) parts.push(`${fmt(skipped)} rows skipped`);
    toast(parts.join(' · '));
  } catch (e) {
    toast(`Import failed: ${e.message}`);
  }
}

async function consumeInbox() {
  const inbox = (await chrome.storage.local.get(INBOX_KEY))[INBOX_KEY];
  if (!inbox?.hosts?.length) return;
  await chrome.storage.local.remove(INBOX_KEY);
  const res = addHosts(inbox.hosts.map((host) => ({ host })));
  toast(res.added ? `Added ${plural(res.added, 'site')}` : 'Those sites are already in the list');
  if (!inbox.run || run) return;
  const want = new Set(inbox.hosts.map(bareHost));
  const target = rows.filter((r) => want.has(r.domain));
  if (hasAccess) startRun(target);
  else {
    accessNeeded = true;
    render();
  }
}

// ---------- Google index (one background tab) ----------

const G = { tabId: null, waiter: null };

const normQuery = (q) => {
  let s = String(q || '');
  try {
    s = decodeURIComponent(s);
  } catch {
    // keep
  }
  return s.replace(/^site:\s*/i, '').replace(/\/+$/, '').trim().toLowerCase();
};

async function googleTab() {
  if (G.tabId != null) {
    try {
      await chrome.tabs.get(G.tabId);
      return G.tabId;
    } catch {
      G.tabId = null;
    }
  }
  const me = await chrome.tabs.getCurrent();
  const tab = await chrome.tabs.create({ url: 'about:blank', active: false, ...(me ? { windowId: me.windowId, index: me.index + 1 } : {}) });
  G.tabId = tab.id;
  chrome.runtime.sendMessage({ type: 'captcha-watch', tabId: tab.id }).catch(() => {}); // the worker watches its captcha
  return tab.id;
}

function setCaptcha(on) {
  if (!run || run.captcha === on) return;
  run.captcha = on;
  renderBanner();
}

async function googleIndex(domain, signal) {
  const q = `site:${domain}`;
  let tabId;
  try {
    tabId = await googleTab();
  } catch {
    return { state: 'unknown' };
  }
  const result = new Promise((resolve) => {
    const finish = (res) => {
      if (G.waiter?.finish !== finish) return;
      clearTimeout(G.waiter.timer);
      G.waiter = null;
      signal.removeEventListener('abort', onAbort);
      resolve(res);
    };
    const onAbort = () => finish(null);
    signal.addEventListener('abort', onAbort, { once: true });
    G.waiter = { tabId, q: normQuery(q), finish, timer: setTimeout(() => finish({ state: 'unknown' }), 30000) };
  });
  chrome.tabs.update(tabId, { url: `https://www.google.com/search?q=${encodeURIComponent(q)}` }).catch(() => G.waiter?.finish({ state: 'unknown' }));
  return result;
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  const w = G.waiter;
  if (msg?.type !== 'serp' || !w || sender.tab?.id !== w.tabId) return;
  if (msg.state === 'blocked') {
    clearTimeout(w.timer); // wait for the user to solve it
    setCaptcha(true);
    return;
  }
  if (normQuery(msg.q) !== w.q) return;
  setCaptcha(false);
  w.finish(msg);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId !== G.tabId) return;
  G.tabId = null;
  setCaptcha(false);
  G.waiter?.finish({ state: 'unknown' });
});

async function closeGoogleTab() {
  if (G.tabId == null) return;
  const id = G.tabId;
  G.tabId = null;
  await chrome.tabs.remove(id).catch(() => {});
}

// ---------- running checks ----------

const shouldIndex = (r) => r.whois?.registered !== false && r.dns?.status !== 3;
const FETCH_KEYS = { live: ['live', 'robots'], whois: ['whois'], sitemap: ['sitemap'], activity: ['activity'], history: ['history'] };

/** Must be called straight from a click: Chrome only shows the access prompt for user actions. */
async function ensureAccess(onlyIndex) {
  if (onlyIndex || hasAccess || !(opts.live || opts.whois || opts.activity || opts.sitemap || opts.history)) return true;
  let ok = false;
  try {
    ok = await chrome.permissions.request(ALL_URLS);
  } catch {
    ok = await chrome.permissions.contains(ALL_URLS).catch(() => false);
  }
  hasAccess = ok;
  accessNeeded = !ok;
  if (!ok) renderBanner();
  return ok;
}

async function startRun(list, { onlyIndex = false } = {}) {
  if (run || !list.length) return;
  globalThis.VefogixUsage.track(onlyIndex ? 'audit-index' : 'audit', list.length);
  const needFetch = !onlyIndex && (opts.live || opts.whois || opts.activity || opts.sitemap || opts.history);
  const wantIndex = onlyIndex || opts.index;
  if (!needFetch && !wantIndex) {
    toast('Turn on at least one check in settings');
    return;
  }
  const abort = new AbortController();
  run = { abort, total: list.length, done: 0, gTotal: wantIndex ? list.length : 0, gDone: 0, captcha: false, startedAt: Date.now(), needFetch, wantIndex };
  accessNeeded = false;
  for (const r of list) {
    r.state = 'queued';
    r.fetchDone = !needFetch;
    r.indexWanted = wantIndex;
  }
  render();

  const queue = [...list];
  const worker = async () => {
    while (queue.length && !abort.signal.aborted) {
      const r = queue.shift();
      if (!needFetch) {
        run.done++;
        continue;
      }
      r.state = 'checking';
      // Clear the data this run will refresh, but keep a copy: a stopped check must not leave
      // half-finished ("cancelled") results behind.
      const keys = ['dns', ...Object.entries(FETCH_KEYS).flatMap(([check, ks]) => (opts[check] ? ks : []))];
      const before = Object.fromEntries(keys.map((k) => [k, r[k]]));
      for (const k of keys) delete r[k];
      scheduleRender();
      try {
        await auditSite(r, opts, abort.signal, (patch) => {
          if (abort.signal.aborted) return;
          Object.assign(r, patch);
          assessRow(r);
          scheduleRender();
        });
      } catch (e) {
        console.warn('[audit]', r.domain, e);
      }
      if (abort.signal.aborted) {
        for (const k of keys) {
          if (before[k] === undefined) delete r[k];
          else r[k] = before[k];
        }
        break;
      }
      r.fetchDone = true;
      r.checkedAt = Date.now();
      r.state = r.indexWanted && shouldIndex(r) ? 'indexing' : 'done';
      if (r.state === 'done') r.indexWanted = false;
      assessRow(r);
      run.done++;
      save();
      scheduleRender();
    }
  };

  const googleLoop = async () => {
    if (!wantIndex) return;
    while (!abort.signal.aborted) {
      const next = list.find((r) => r.indexWanted && r.fetchDone);
      if (!next) {
        if (!list.some((r) => r.indexWanted)) break;
        await sleep(400, abort.signal);
        continue;
      }
      next.indexWanted = false;
      if (shouldIndex(next)) {
        next.state = 'indexing';
        next.indexBusy = true;
        scheduleRender();
        const res = await googleIndex(next.domain, abort.signal);
        next.indexBusy = false;
        if (res) next.index = { state: res.state, count: res.count ?? null, total: res.total ?? null, more: !!res.more, at: Date.now() };
      }
      if (abort.signal.aborted) break;
      run.gDone++;
      next.state = 'done';
      next.checkedAt = next.checkedAt || Date.now();
      assessRow(next);
      save();
      scheduleRender();
      if (list.some((r) => r.indexWanted)) await sleep(opts.googleDelay + Math.random() * 1200, abort.signal);
    }
  };

  await Promise.all([...Array.from({ length: Math.min(opts.concurrency, list.length) }, worker), googleLoop()]);

  const stopped = abort.signal.aborted;
  for (const r of list) {
    if (busy(r)) r.state = r.checkedAt ? 'done' : 'idle';
    r.indexBusy = false;
    r.indexWanted = false;
    assessRow(r);
  }
  const counts = countVerdicts(list);
  run = null;
  await closeGoogleTab();
  save(true);
  render();
  toast(
    stopped
      ? 'Stopped. Run again to continue with the rest'
      : `Done: ${fmt(counts.good)} healthy · ${fmt(counts.review)} to review · ${fmt(counts.bad)} critical`
  );
}

function stopRun() {
  run?.abort.abort();
}

// ---------- filtering & sorting ----------

function countVerdicts(list) {
  const c = { good: 0, review: 0, bad: 0, pending: 0 };
  for (const r of list) c[verdictOf(r)]++;
  return c;
}

function haystack(r) {
  return [r.domain, r.live?.title, r.whois?.registrar, ...(r.issues || []).flatMap((i) => [i.text, issueInfo(i).label]), ...Object.values(r.extra || {})]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function matches(r) {
  if (view.verdict !== 'all' && verdictOf(r) !== view.verdict) return false;
  if (view.group && !problems(r).some((i) => issueInfo(i).group === view.group)) return false;
  return !view.search || haystack(r).includes(view.search);
}

const SORTERS = {
  domain: (r) => r.domain,
  verdict: (r) => VERDICT[verdictOf(r)].order,
  status: (r) => (r.live ? r.live.status || 999 : null),
  indexed: (r) => indexedPages(r.index) ?? (r.index?.state === 'indexed' ? r.index.count : null),
  sitemap: (r) => r.sitemap?.urls ?? null,
  expiry: (r) => r.whois?.expires ?? null,
  age: (r) => (r.whois?.created ? -r.whois.created : null),
  activity: (r) => r.activity?.last ?? null,
  issues: (r) => problems(r).reduce((n, i) => n + (i.level === 'bad' ? 100 : 10), 0),
};

function visibleRows() {
  const list = rows.filter(matches);
  if (view.sort) {
    const { key, dir } = view.sort;
    const get = SORTERS[key];
    list.sort((a, b) => {
      const x = get(a);
      const y = get(b);
      if (x == null && y == null) return 0;
      if (x == null) return 1;
      if (y == null) return -1;
      return (typeof x === 'string' ? x.localeCompare(y) : x - y) * dir;
    });
  }
  return list;
}

// ---------- rendering ----------

function scheduleRender() {
  if (scheduleRender.pending) return;
  scheduleRender.pending = true;
  setTimeout(() => {
    scheduleRender.pending = false;
    render();
  }, 250);
}

function render() {
  renderCards();
  renderFilterTag();
  renderTable();
  renderBanner();
  renderRunButton();
  if (openId) renderDrawer();
}

function renderRunButton() {
  const btn = $('runBtn');
  const unchecked = rows.filter((r) => !r.checkedAt).length;
  btn.classList.toggle('stop', !!run);
  $('runIcon').firstElementChild.setAttribute('href', run ? '#i-stop' : '#i-play');
  btn.disabled = !run && !rows.length;
  $('runLabel').textContent = run ? 'Stop' : unchecked ? `Check ${plural(unchecked, 'site')}` : rows.length ? `Re-check all ${fmt(rows.length)}` : 'Run checks';
}

function renderCards() {
  const c = countVerdicts(rows);
  const inGroup = (key) => rows.filter((r) => problems(r).some((i) => issueInfo(i).group === key)).length;
  const cards = [
    { key: 'all', label: 'Total sites', value: rows.length, cls: 'info', pressed: view.verdict === 'all' && !view.group, tip: 'Show every site' },
    ...['good', 'review', 'bad'].map((v) => ({ key: `v:${v}`, label: VERDICT[v].label, value: c[v], cls: v, pressed: view.verdict === v, tip: VERDICT[v].tip })),
    ...Object.entries(GROUPS).map(([k, g]) => {
      const n = inGroup(k);
      return { key: `g:${k}`, label: g.label, value: n, cls: n ? 'bad' : '', pressed: view.group === k, tip: g.tip };
    }),
  ];
  $('cards').replaceChildren(
    ...cards.map((card) =>
      h(
        'button',
        { type: 'button', class: `stat ${card.cls}`, 'data-card': card.key, 'aria-pressed': String(card.pressed), title: card.tip },
        h('span', { class: 's-label' }, h('span', { class: 'dot' }), card.label),
        h('span', { class: 's-value', text: fmt(card.value) })
      )
    )
  );
}

function renderFilterTag() {
  const name = view.group ? GROUPS[view.group].label : view.verdict !== 'all' ? VERDICT[view.verdict].label : '';
  $('filterTag').hidden = !name;
  $('filterName').textContent = name;
}

function statusCell(r) {
  if (!r.live) return r.state === 'checking' ? h('span', { class: 'spin' }) : h('span', { class: 'v-faint', text: '—' });
  const s = r.live.status;
  if (!s && (r.dns?.status === 3 || r.whois?.registered === false)) return h('span', {}, h('span', { class: 'code bad', text: 'No DNS' }), h('span', { class: 'cell-sub', text: 'domain not found' }));
  if (!s) return h('span', {}, h('span', { class: 'code bad', text: 'Down' }), h('span', { class: 'cell-sub', text: r.live.error === 'timeout' ? 'timed out' : 'no response' }));
  const cls = s < 300 ? 'good' : [401, 403, 429].includes(s) || r.live.protected ? 'warn' : 'bad';
  const sub = [`${(r.live.ms / 1000).toFixed(1)}s`];
  if (r.live.otherDomain) sub.push(`→ ${r.live.otherDomain}`);
  else if (!r.live.https) sub.push('http only');
  return h('span', {}, h('span', { class: `code ${cls}`, text: String(s) }), h('span', { class: 'cell-sub', text: sub.join(' · ') }));
}

function indexedCell(r) {
  if (r.indexBusy) return h('span', { class: 'spin', title: 'Checking Google' });
  const ix = r.index;
  if (!ix) return h('span', { class: 'v-faint', text: '—' });
  if (ix.state === 'blocked') return h('span', { class: 'v-warn', text: 'Captcha' });
  if (ix.state === 'unknown') return h('span', { class: 'v-faint', text: '?', title: "Couldn't read Google's results" });
  if (ix.state === 'none') return h('span', { class: 'v-bad', text: '0' });
  const pages = indexedPages(ix);
  return h('span', { text: pages != null ? fmt(pages) : `${fmt(ix.count)}+`, title: ix.total ? `About ${fmt(ix.total)} results` : `${ix.count} results on page 1` });
}

function sitemapCell(r) {
  if (r.sitemap?.urls == null) return h('span', { class: 'v-faint', text: '—' });
  return h('span', { text: `${fmt(r.sitemap.urls)}${r.sitemap.partial ? '+' : ''}` });
}

function expiryCell(r) {
  const w = r.whois;
  if (!w) return h('span', { class: 'v-faint', text: '—' });
  if (w.platform) return h('span', { class: 'v-faint', text: 'Hosted' });
  if (w.supported === false) return h('span', { class: 'v-faint', text: 'n/a', title: `.${w.tld} has no public registry lookup` });
  if (w.registered === false) return h('span', { class: 'v-bad', text: 'Not registered' });
  if (w.error || !w.expires) return h('span', { class: 'v-faint', text: '?', title: w.error || 'No expiry date published' });
  const left = daysUntil(w.expires);
  const cls = left < 0 ? 'v-bad' : left <= 30 ? 'v-warn' : '';
  return h('span', { class: cls }, fmtDate(w.expires), h('span', { class: 'cell-sub', text: left < 0 ? `${-left}d ago` : `in ${fmt(left)}d` }));
}

function activityCell(r) {
  const last = r.activity?.last;
  if (!last) return h('span', { class: 'v-faint', text: r.activity ? 'none found' : '—' });
  const d = daysSince(last);
  const text = d < 1 ? 'today' : d < 60 ? `${d}d ago` : `${fmtAge(last)} ago`;
  return h('span', { class: d > opts.inactiveDays ? 'v-warn' : '', text, title: `${fmtDate(last)} (from ${r.activity.source})` });
}

function issuesCell(r) {
  const list = uniqueProblems(r);
  if (!list.length) return r.checkedAt ? h('span', { class: 'v-good', text: 'No problems' }) : h('span', { class: 'v-faint', text: '—' });
  const shown = list.slice(0, 2);
  return h(
    'div',
    { class: 'issues' },
    shown.map((i) => h('span', { class: `issue ${i.level}`, text: issueInfo(i).label, title: `${i.text}. ${issueInfo(i).help}` })),
    list.length > 2 ? h('span', { class: 'more-issues', text: `+${list.length - 2} more`, title: list.slice(2).map((i) => issueInfo(i).label).join(', ') }) : null
  );
}

function verdictCell(r) {
  if (r.state === 'queued') return h('span', { class: 'badge busy', text: 'Queued' });
  if (r.state === 'checking') return h('span', { class: 'badge busy', text: 'Checking' });
  if (r.state === 'indexing') return h('span', { class: 'badge busy', text: 'Google' });
  const v = VERDICT[verdictOf(r)];
  return h('span', { class: `badge ${v.cls}`, text: v.label });
}

function renderTable() {
  const list = visibleRows();
  const shown = list.slice(0, view.limit);
  $('tbody').replaceChildren(
    ...shown.map((r) =>
      h(
        'tr',
        { 'data-id': r.id, class: r.id === openId ? 'active' : null },
        h(
          'td',
          {},
          h(
            'div',
            { class: 'site' },
            h('a', { class: 'domain', href: `https://${r.host}/`, target: '_blank', rel: 'noopener noreferrer', text: r.domain }),
            h('span', { class: 'sub', text: r.live?.title || (r.host !== r.domain ? r.host : '') || '' })
          )
        ),
        h('td', {}, verdictCell(r)),
        h('td', {}, statusCell(r)),
        h('td', { class: 'num' }, indexedCell(r)),
        h('td', { class: 'num' }, sitemapCell(r)),
        h('td', {}, expiryCell(r)),
        h('td', {}, h('span', { text: fmtAge(r.whois?.created) || '—', class: r.whois?.created ? '' : 'v-faint' })),
        h('td', {}, activityCell(r)),
        h('td', {}, issuesCell(r))
      )
    )
  );

  for (const th of document.querySelectorAll('thead th')) {
    if (view.sort?.key === th.dataset.sort) th.setAttribute('aria-sort', view.sort.dir > 0 ? 'ascending' : 'descending');
    else th.removeAttribute('aria-sort');
  }

  const filtered = list.length !== rows.length;
  $('empty').hidden = list.length > 0;
  $('emptyTitle').textContent = rows.length ? 'No sites match these filters' : 'No sites yet';
  $('emptyText').textContent = rows.length
    ? 'Clear the search or pick another filter.'
    : 'Paste domains above or import your publisher sheet (CSV / Excel), then press Run checks.';
  $('countInfo').textContent = rows.length
    ? `Showing ${fmt(shown.length)} of ${fmt(list.length)}${filtered ? ` filtered (${fmt(rows.length)} total)` : ''}`
    : '';
  $('moreBtn').hidden = shown.length >= list.length;
}

function renderBanner() {
  const b = $('banner');
  b.replaceChildren();
  b.className = 'banner';
  b.hidden = true;

  if (run?.captcha) {
    b.classList.add('warn');
    b.append(
      icon('warn'),
      h('div', { class: 'b-text' }, h('b', { text: 'Google is asking for a captcha' }), h('span', { text: 'Index checks are paused. Solve it in the Google tab and they continue automatically.' })),
      h('button', { type: 'button', class: 'btn sm', 'data-act': 'google-tab', text: 'Open Google tab' })
    );
    b.hidden = false;
    return;
  }
  if (run) {
    const parts = [];
    if (run.needFetch) parts.push(`Sites ${fmt(run.done)} / ${fmt(run.total)}`);
    if (run.wantIndex) parts.push(`Google ${fmt(run.gDone)} / ${fmt(run.gTotal)}`);
    const total = (run.needFetch ? run.total : 0) + run.gTotal;
    const done = (run.needFetch ? run.done : 0) + run.gDone;
    const left = run.wantIndex ? (run.gTotal - run.gDone) * ((opts.googleDelay + 2600) / 1000) : ((run.total - run.done) / Math.max(1, opts.concurrency)) * 6;
    const eta = left > 90 ? ` · about ${Math.round(left / 60)} min left` : left > 5 ? ` · under ${Math.ceil(left / 60) || 1} min left` : '';
    const bar = h('div', { class: 'bar' }, h('i'));
    bar.firstChild.style.width = `${Math.round((done / Math.max(1, total)) * 100)}%`;
    b.append(
      h('div', { class: 'b-text' }, h('b', { text: `Checking · ${parts.join(' · ')}${eta}` }), bar, h('span', { text: 'Keep this tab open until it finishes. Results are saved as they come in.' })),
      h('button', { type: 'button', class: 'btn sm', 'data-act': 'stop', text: 'Stop' })
    );
    b.hidden = false;
    return;
  }
  if (accessNeeded) {
    b.classList.add('warn');
    b.append(
      icon('warn'),
      h('div', { class: 'b-text' }, h('b', { text: 'Allow website access to run checks' }), h('span', { text: 'The extension needs permission to load the sites you check. Press Run checks and choose Allow.' }))
    );
    b.hidden = false;
  }
}

// ---------- drawer ----------

function kv(pairs) {
  return h(
    'div',
    { class: 'kv' },
    pairs.filter(([, v]) => v != null && v !== '').flatMap(([k, v]) => [h('div', { class: 'k', text: k }), h('div', { class: 'v' }, v)])
  );
}

const yesNo = (v, bad) => (v == null ? null : h('span', { class: v === bad ? 'v-bad' : '', text: v ? 'Yes' : 'No' }));
const link = (url, text = url) => (url ? h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', text }) : null);

function researchLinks(r) {
  const d = encodeURIComponent(r.domain);
  const items = [
    ['Visit site', `https://${r.host}/`],
    ['Google site:', `https://www.google.com/search?q=site%3A${d}`],
    ['Bing site:', `https://www.bing.com/search?q=site%3A${d}`],
    ['Ahrefs', `https://ahrefs.com/website-authority-checker/?input=${d}`],
    ['Semrush', `https://www.semrush.com/analytics/overview/?q=${d}`],
    ['Similarweb', `https://www.similarweb.com/website/${d}/`],
    ['Moz', `https://moz.com/domain-analysis?site=${d}`],
    ['Wayback', `https://web.archive.org/web/*/${d}`],
    ['WHOIS', `https://who.is/whois/${encodeURIComponent(registrableDomain(r.host))}`],
  ];
  return h('div', { class: 'links' }, items.map(([label, url]) => h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, label, icon('open'))));
}

function renderDrawer() {
  const r = rows.find((x) => x.id === openId);
  if (!r) return closeDrawer();
  $('drawerTitle').textContent = r.domain;
  $('drawerSub').textContent = r.live?.title || r.host;

  const v = VERDICT[verdictOf(r)];
  const probs = problems(r);
  const info = notes(r);
  const L = r.live || {};
  const W = r.whois || {};
  const pages = indexedPages(r.index);

  const sections = [
    h(
      'div',
      { class: 'd-actions' },
      h('button', { type: 'button', class: 'btn sm', 'data-act': 'recheck', disabled: !!run }, icon('redo'), 'Re-check'),
      h('button', { type: 'button', class: 'btn sm', 'data-act': 'reindex', disabled: !!run }, icon('google'), 'Google index'),
      h('button', { type: 'button', class: 'btn sm', 'data-act': 'remove' }, icon('trash'), 'Remove')
    ),
    h(
      'section',
      { class: 'd-section' },
      h('h3', {}, 'Verdict · ', h('span', { class: `badge ${v.cls}`, text: v.label })),
      h('p', { class: 'd-tip', text: v.tip }),
      probs.length
        ? h(
            'div',
            { class: 'd-issues' },
            probs.map((i) => h('div', { class: `d-issue ${i.level}` }, h('div', {}, h('b', { text: i.text }), h('span', { text: issueInfo(i).help }))))
          )
        : null,
      info.length ? h('div', { class: 'd-notes' }, h('span', { class: 'd-notes-title', text: 'Good to know' }), info.map((i) => h('div', { text: i.text }))) : null
    ),
    h(
      'section',
      { class: 'd-section' },
      h('h3', { text: 'Website' }),
      kv([
        ['Status', L.status ? `${L.status}${L.protected ? ' (bot protection)' : ''}` : r.live ? `Not responding (${L.error || 'error'})` : null],
        ['Final URL', link(L.finalUrl)],
        ['HTTPS', yesNo(L.status ? !!L.https : null, false)],
        ['Response time', L.ms ? `${(L.ms / 1000).toFixed(2)} s` : null],
        ['Server', L.server],
        ['Title', L.title],
        ['Description', L.description],
        ['Language', L.lang],
        ['CMS', L.wordpress ? `WordPress${L.generator && /\d/.test(L.generator) ? ` (${L.generator})` : ''}` : L.generator],
        ['Noindex', yesNo(L.noindex, true)],
        ['Canonical', L.canonicalOther ? link(L.canonical) : null],
        ['robots.txt', r.robots ? (r.robots.found ? (r.robots.blocked ? h('span', { class: 'v-bad', text: 'Blocks Google' }) : 'Allows Google') : 'Not found') : null],
        ['Outbound domains', L.outboundDomains != null ? `${fmt(L.outboundDomains)} on homepage` : null],
        ["'Write for us' page", yesNo(L.writeForUs)],
        ['Words on homepage', L.words ? fmt(L.words) : null],
      ])
    ),
    h(
      'section',
      { class: 'd-section' },
      h('h3', { text: 'Google index' }),
      kv([
        ['Indexed pages', r.index ? (r.index.state === 'none' ? h('span', { class: 'v-bad', text: '0 (not indexed)' }) : pages != null ? fmt(pages) : r.index.state === 'indexed' ? `${fmt(r.index.count)}+ (count hidden by Google)` : r.index.state) : null],
        ['Sitemap URLs', r.sitemap?.urls != null ? `${fmt(r.sitemap.urls)}${r.sitemap.partial ? '+' : ''} in ${plural(r.sitemap.files, 'file')}` : r.sitemap ? 'No sitemap found' : null],
        ['Sitemap', link(r.sitemap?.url)],
        ['Index coverage', pages && r.sitemap?.urls ? `${Math.min(100, Math.round((pages / r.sitemap.urls) * 100))}%` : null],
        ['Checked', r.index?.at ? new Date(r.index.at).toLocaleString() : null],
      ])
    ),
    h(
      'section',
      { class: 'd-section' },
      h('h3', { text: 'Domain' }),
      kv([
        ['Registered', W.registered === false ? h('span', { class: 'v-bad', text: 'No, available to buy' }) : W.registered ? 'Yes' : W.platform ? `Hosted on ${W.platform}` : W.supported === false ? `No registry lookup for .${W.tld}` : W.error],
        ['Registrar', W.registrar],
        ['Created', W.created ? `${fmtDate(W.created)} (${fmtAge(W.created)} old)` : null],
        ['Expires', W.expires ? `${fmtDate(W.expires)} (${daysUntil(W.expires) < 0 ? `${-daysUntil(W.expires)} days ago` : `in ${fmt(daysUntil(W.expires))} days`})` : null],
        ['Last changed', W.updated ? fmtDate(W.updated) : null],
        ['Registry status', W.status?.length ? W.status.join(', ') : null],
        ['Nameservers', (r.dns?.nameservers?.length ? r.dns.nameservers : W.nameservers || []).join(', ') || null],
        ['IP addresses', r.dns?.ips?.join(', ') || (r.dns ? (r.dns.status === 3 ? h('span', { class: 'v-bad', text: 'NXDOMAIN' }) : 'None') : null)],
      ])
    ),
    h(
      'section',
      { class: 'd-section' },
      h('h3', { text: 'Activity & history' }),
      kv([
        ['Last post', r.activity?.last ? `${fmtDate(r.activity.last)} (${daysSince(r.activity.last)} days ago, from ${r.activity.source})` : r.activity ? 'No dated posts found' : null],
        ['First archived', r.history?.first ? `${fmtDate(r.history.first)} (Wayback Machine)` : r.history ? r.history.error || 'Never archived' : null],
        ['Added to list', fmtDate(r.addedAt)],
        ['Last checked', r.checkedAt ? new Date(r.checkedAt).toLocaleString() : 'Never'],
      ])
    ),
    r.extra ? h('section', { class: 'd-section extra' }, h('h3', { text: 'From your sheet' }), kv(Object.entries(r.extra))) : null,
    h('section', { class: 'd-section' }, h('h3', { text: 'Research' }), researchLinks(r)),
  ];
  $('drawerBody').replaceChildren(...sections.filter(Boolean));
}

function openDrawer(id) {
  openId = id;
  renderDrawer();
  $('drawer').classList.add('open');
  $('drawer').setAttribute('aria-hidden', 'false');
  $('scrim').hidden = false;
  renderTable();
}

function closeDrawer() {
  openId = null;
  $('drawer').classList.remove('open');
  $('drawer').setAttribute('aria-hidden', 'true');
  $('scrim').hidden = true;
  renderTable();
}

// ---------- export ----------

const yn = (v) => (v == null ? '' : v ? 'Yes' : 'No');
const levelStyle = { good: 'good', review: 'warn', bad: 'bad' };

function exportColumns(list) {
  const extraKeys = [];
  for (const r of list) for (const k of Object.keys(r.extra || {})) if (!extraKeys.includes(k)) extraKeys.push(k);

  const cols = [
    ['Domain', 26, (r) => ({ v: r.domain, href: `https://${r.host}/` })],
    ['Verdict', 12, (r) => ({ v: VERDICT[verdictOf(r)].label, style: levelStyle[verdictOf(r)] })],
    ['Suggested action', 16, (r) => VERDICT[verdictOf(r)].action],
    ['Critical problems', 40, (r) => (r.issues || []).filter((i) => i.level === 'bad').map((i) => i.text).join('; ')],
    ['Problems to review', 40, (r) => (r.issues || []).filter((i) => i.level === 'warn').map((i) => i.text).join('; ')],
    ['Notes', 30, (r) => (r.issues || []).filter((i) => i.level === 'info').map((i) => i.text).join('; ')],
    ['HTTP status', 11, (r) => (r.live ? r.live.status || (r.dns?.status === 3 || r.whois?.registered === false ? 'No DNS' : 'Down') : '')],
    ['Response (s)', 12, (r) => (r.live?.ms && r.live.status ? Math.round(r.live.ms / 10) / 100 : '')],
    ['HTTPS', 8, (r) => (r.live?.status ? yn(r.live.https) : '')],
    ['Redirects to', 20, (r) => r.live?.otherDomain || ''],
    ['Final URL', 34, (r) => (r.live?.finalUrl ? { v: r.live.finalUrl, href: r.live.finalUrl } : '')],
    ['Title', 40, (r) => r.live?.title || ''],
    ['Language', 9, (r) => r.live?.lang || ''],
    ['CMS', 12, (r) => (r.live?.wordpress ? 'WordPress' : r.live?.generator || '')],
    ['Indexed pages (Google)', 14, (r) => {
      const p = indexedPages(r.index);
      if (r.index?.state === 'none') return { v: 0, style: 'bad' };
      if (p != null) return p;
      return r.index?.state === 'indexed' ? `${r.index.count}+` : r.index?.state || '';
    }],
    ['Sitemap URLs', 12, (r) => r.sitemap?.urls ?? ''],
    ['Index coverage %', 12, (r) => {
      const p = indexedPages(r.index);
      return p && r.sitemap?.urls ? Math.min(100, Math.round((p / r.sitemap.urls) * 100)) : '';
    }],
    ['Last post', 12, (r) => fmtDate(r.activity?.last)],
    ['Days since post', 10, (r) => daysSince(r.activity?.last) ?? ''],
    ['Domain created', 13, (r) => fmtDate(r.whois?.created)],
    ['Domain age (years)', 11, (r) => (r.whois?.created ? Math.round((daysSince(r.whois.created) / 365.25) * 10) / 10 : '')],
    ['Expires', 12, (r) => fmtDate(r.whois?.expires)],
    ['Days to expiry', 10, (r) => {
      const d = daysUntil(r.whois?.expires);
      return d == null ? '' : { v: d, style: d < 0 ? 'bad' : d <= 30 ? 'warn' : undefined };
    }],
    ['Registrar', 22, (r) => r.whois?.registrar || ''],
    ['Registry status', 30, (r) => (r.whois?.registered === false ? 'Not registered' : (r.whois?.status || []).join(', '))],
    ['Nameservers', 30, (r) => (r.dns?.nameservers || r.whois?.nameservers || []).join(', ')],
    ['IP', 16, (r) => (r.dns?.ips || []).join(', ')],
    ['Noindex', 9, (r) => yn(r.live?.noindex)],
    ['robots.txt blocks Google', 12, (r) => yn(r.robots?.blocked)],
    ['Parked / for sale', 10, (r) => yn(r.live?.parked || !!r.dns?.parkedNs || undefined)],
    ['Outbound domains', 11, (r) => r.live?.outboundDomains ?? ''],
    ['Write-for-us page', 11, (r) => yn(r.live?.writeForUs)],
    ['First archived', 13, (r) => fmtDate(r.history?.first)],
    ['Checked at', 17, (r) => (r.checkedAt ? new Date(r.checkedAt).toLocaleString() : '')],
    ...extraKeys.map((k) => [k, Math.min(30, Math.max(10, k.length + 2)), (r) => r.extra?.[k] ?? '']),
  ];
  return {
    columns: cols.map(([header, width]) => ({ header, width })),
    rows: list.map((r) => cols.map(([, , get]) => get(r))),
  };
}

function exportXlsx(list, suffix) {
  const main = exportColumns(list);
  const c = countVerdicts(list);
  const issueCounts = {};
  for (const r of list) for (const i of uniqueProblems(r)) issueCounts[issueInfo(i).label] = (issueCounts[issueInfo(i).label] || 0) + 1;

  const summary = [
    [{ v: 'Generated', style: 'muted' }, new Date().toLocaleString()],
    ['Total sites', list.length],
    [{ v: 'Healthy', style: 'good' }, c.good],
    [{ v: 'Review', style: 'warn' }, c.review],
    [{ v: 'Critical', style: 'bad' }, c.bad],
    ['Not checked', c.pending],
    ['', ''],
    [{ v: 'Problems (sites affected)', style: 'muted' }, ''],
    ...Object.entries(issueCounts).sort((a, b) => b[1] - a[1]),
  ];
  const issueRows = [];
  for (const r of list) {
    for (const i of problems(r)) {
      issueRows.push([r.domain, { v: i.level === 'bad' ? 'Critical' : 'Review', style: i.level === 'bad' ? 'bad' : 'warn' }, issueInfo(i).label, i.text, issueInfo(i).help]);
    }
  }
  const blob = buildXlsx([
    { name: 'Audit', ...main },
    { name: 'Summary', columns: [{ header: 'Metric', width: 28 }, { header: 'Count', width: 14 }], rows: summary },
    {
      name: 'Problems',
      columns: [{ header: 'Domain', width: 28 }, { header: 'Level', width: 10 }, { header: 'Problem', width: 26 }, { header: 'Details', width: 46 }, { header: 'What to do', width: 70 }],
      rows: issueRows,
    },
  ]);
  download(blob, `publisher-audit${suffix}_${stamp()}.xlsx`);
  toast(`Exported ${plural(list.length, 'site')} to Excel`);
}

function exportCsv(list) {
  const { columns, rows: data } = exportColumns(list);
  const cell = (c) => {
    const v = c && typeof c === 'object' ? c.v : c;
    const raw = v == null ? '' : String(v);
    const s = /^[\s\u0000-\u001f]*[=+\-@]/.test(raw) ? `'${raw}` : raw;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const text = [columns.map((c) => cell(c.header)).join(','), ...data.map((r) => r.map(cell).join(','))].join('\r\n');
  download(new Blob([String.fromCharCode(0xfeff), text], { type: 'text/csv;charset=utf-8' }), `publisher-audit_${stamp()}.csv`);
  toast(`Exported ${plural(list.length, 'site')} to CSV`);
}

// ---------- settings ----------

function renderSettings() {
  for (const sw of document.querySelectorAll('#settingsPanel .switch')) sw.checked = !!opts[sw.dataset.opt];
  for (const seg of document.querySelectorAll('#settingsPanel .seg')) {
    for (const b of seg.querySelectorAll('button')) {
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(String(opts[seg.dataset.opt]) === b.dataset.v));
    }
  }
}

function saveOpts() {
  chrome.storage.local.set({ [OPTS_KEY]: opts });
  renderSettings();
  rows.forEach(assessRow);
  render();
}

// ---------- events ----------

function closeMenus(except) {
  for (const m of document.querySelectorAll('.menu, .popover')) if (m !== except) m.hidden = true;
}

function toggle(el) {
  const show = el.hidden;
  closeMenus(el);
  el.hidden = !show;
}

function bind() {
  $('addInput').addEventListener('input', renderAddMeta);
  $('addInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!$('addBtn').disabled) addFromInput();
    }
  });
  $('addBtn').addEventListener('click', addFromInput);

  $('importBtn').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', (e) => {
    importFile(e.target.files[0]);
    e.target.value = '';
  });

  $('runBtn').addEventListener('click', async () => {
    if (run) return stopRun();
    const unchecked = rows.filter((r) => !r.checkedAt);
    const list = unchecked.length ? unchecked : rows;
    if (await ensureAccess()) startRun(list);
  });

  $('exportBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    toggle($('exportMenu'));
  });
  $('exportMenu').addEventListener('click', async (e) => {
    const kind = e.target.closest('[data-export]')?.dataset.export;
    if (!kind) return;
    closeMenus();
    const list = kind.endsWith('-all') ? rows : visibleRows();
    if (!list.length) return toast('Nothing to export');
    globalThis.VefogixUsage.track(kind.startsWith('csv') ? 'export-csv' : kind.startsWith('xlsx') ? 'export-xlsx' : 'copy', list.length);
    if (kind === 'xlsx-all') exportXlsx(list, '');
    else if (kind === 'xlsx-view') exportXlsx(list, '_filtered');
    else if (kind === 'csv-view') exportCsv(list);
    else {
      await navigator.clipboard.writeText(list.map((r) => r.domain).join('\n'));
      toast(`Copied ${plural(list.length, 'domain')}`);
    }
  });

  $('settingsBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    toggle($('settingsPanel'));
  });
  $('settingsPanel').addEventListener('click', (e) => e.stopPropagation());
  for (const sw of document.querySelectorAll('#settingsPanel .switch')) {
    sw.addEventListener('change', () => {
      opts[sw.dataset.opt] = sw.checked;
      saveOpts();
    });
  }
  for (const seg of document.querySelectorAll('#settingsPanel .seg')) {
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      opts[seg.dataset.opt] = Number(b.dataset.v);
      saveOpts();
    });
  }

  $('bulkBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    toggle($('bulkMenu'));
  });
  $('bulkMenu').addEventListener('click', async (e) => {
    const act = e.target.closest('[data-bulk]')?.dataset.bulk;
    if (!act) return;
    closeMenus();
    const list = visibleRows();
    if (act === 'clear') {
      if (!rows.length || !confirm(`Remove all ${fmt(rows.length)} sites and their results?`)) return;
      stopRun();
      rows = [];
      closeDrawer();
      save(true);
      render();
      return toast('List cleared');
    }
    if (!list.length) return toast('No rows in view');
    if (act === 'recheck') {
      if (run) return toast('Checks are already running');
      if (await ensureAccess()) startRun(list);
    } else if (act === 'index') {
      if (run) return toast('Checks are already running');
      startRun(list, { onlyIndex: true });
    } else if (act === 'open') {
      if (list.length > 30 && !confirm(`Open ${fmt(list.length)} Google tabs?`)) return;
      try {
        const me = await chrome.tabs.getCurrent();
        const response = await chrome.runtime.sendMessage({ type: 'open', targets: list.slice(0, 500).map((r) => r.domain), windowId: me?.windowId });
        if (!response?.ok) throw new Error(response?.error || 'The extension did not respond.');
        toast(`Opening ${plural(response.result ?? Math.min(list.length, 500), 'tab')}…`);
      } catch (e) {
        toast(`Could not open site searches: ${e.message}`);
      }
    } else if (act === 'remove') {
      if (!confirm(`Remove ${plural(list.length, 'site')} from the list?`)) return;
      const gone = new Set(list.map((r) => r.id));
      rows = rows.filter((r) => !gone.has(r.id) || busy(r));
      if (gone.has(openId)) closeDrawer();
      save(true);
      render();
      toast(`Removed ${plural(list.length, 'site')}`);
    }
  });

  document.addEventListener('click', () => closeMenus());

  $('cards').addEventListener('click', (e) => {
    const key = e.target.closest('[data-card]')?.dataset.card;
    if (!key) return;
    const [kind, value] = key.split(':');
    if (key === 'all') Object.assign(view, { verdict: 'all', group: '' });
    else if (kind === 'v') Object.assign(view, { verdict: view.verdict === value ? 'all' : value, group: '' });
    else Object.assign(view, { verdict: 'all', group: view.group === value ? '' : value });
    view.limit = PAGE;
    render();
  });
  $('filterTag').addEventListener('click', () => {
    Object.assign(view, { verdict: 'all', group: '', limit: PAGE });
    render();
  });
  $('search').addEventListener('input', (e) => {
    view.search = e.target.value.trim().toLowerCase();
    view.limit = PAGE;
    renderTable();
  });
  $('moreBtn').addEventListener('click', () => {
    view.limit += PAGE;
    renderTable();
  });

  document.querySelector('thead').addEventListener('click', (e) => {
    const key = e.target.closest('th')?.dataset.sort;
    if (!key) return;
    const firstDir = key === 'domain' ? 1 : -1;
    if (view.sort?.key !== key) view.sort = { key, dir: firstDir };
    else if (view.sort.dir === firstDir) view.sort = { key, dir: -firstDir };
    else view.sort = null;
    renderTable();
  });

  $('tbody').addEventListener('click', (e) => {
    if (e.target.closest('a')) return;
    const id = e.target.closest('tr')?.dataset.id;
    if (id) openDrawer(id);
  });

  $('banner').addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'stop') stopRun();
    if (act === 'google-tab' && G.tabId != null) {
      const tab = await chrome.tabs.update(G.tabId, { active: true });
      chrome.windows.update(tab.windowId, { focused: true });
    }
  });

  $('drawerClose').addEventListener('click', closeDrawer);
  $('scrim').addEventListener('click', closeDrawer);
  $('drawerBody').addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    const r = rows.find((x) => x.id === openId);
    if (!act || !r) return;
    if (act === 'recheck' && !run) {
      if (await ensureAccess()) startRun([r]);
    } else if (act === 'reindex' && !run) startRun([r], { onlyIndex: true });
    else if (act === 'remove') {
      if (busy(r)) return toast('Wait until this site has been checked');
      rows = rows.filter((x) => x.id !== r.id);
      closeDrawer();
      save(true);
      render();
      toast(`Removed ${r.domain}`);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeMenus();
      if (openId) closeDrawer();
    } else if (e.key === '/' && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) {
      e.preventDefault();
      $('search').focus();
    }
  });

  // Drag a CSV / Excel file anywhere onto the page.
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    depth++;
    $('dropzone').hidden = false;
  });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (!depth) $('dropzone').hidden = true;
  });
  window.addEventListener('dragover', (e) => hasFiles(e) && e.preventDefault());
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    $('dropzone').hidden = true;
    importFile(e.dataTransfer.files[0]);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[INBOX_KEY]?.newValue) consumeInbox();
  });
  window.addEventListener('beforeunload', (e) => {
    flushSave();
    if (run) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  // Re-evaluate "expires in N days" / "inactive" labels when the tab comes back after a while.
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && !run && render());
}

// ---------- start ----------

async function init() {
  const refreshAccess = async () => {
    hasAccess = await chrome.permissions.contains(ALL_URLS).catch(() => false);
    if (hasAccess && accessNeeded) {
      accessNeeded = false;
      renderBanner();
    }
  };
  chrome.permissions.onAdded.addListener(refreshAccess);
  chrome.permissions.onRemoved.addListener(refreshAccess);
  await refreshAccess();
  const store = await chrome.storage.local.get([ROWS_KEY, OPTS_KEY]);
  opts = { ...AUDIT_DEFAULTS, ...store[OPTS_KEY] };
  rows = (store[ROWS_KEY] || []).map((r) => ({ ...r, state: r.checkedAt ? 'done' : 'idle' }));
  rows.forEach(assessRow);
  bind();
  renderSettings();
  renderAddMeta();
  render();
  await consumeInbox();
}

init();
