import { parseList, toTarget } from '../lib/parse.js';
import { bareHost } from '../lib/domain.js';
import { indexedPages } from '../lib/audit.js';
import { BLOG_DEFAULTS, PERIOD_INDEX_MAX, SOURCE_LABEL, findPosts, freshness, postIndexState, postQuery, postingGap, urlKey } from '../lib/blog.js';
import { INDEX, STATUS, ago, blogCsv, blogTsv, blogXlsx, countStatus as countAll, fmtDay, indexTally, latest, periodCount, periodLabel, periodTip, statusLabel, statusTip as tipFor } from '../lib/blog-view.js';
import { createGoogleTab } from '../lib/google-tab.js';
import { download, readSpreadsheet, stamp } from '../lib/xlsx.js';
import '../lib/vefogix-usage.js'; // usage only → Vefogix Studio

globalThis.VefogixUsage.init('index-checker');

const $ = (id) => document.getElementById(id);
const ROWS_KEY = 'blogRows';
const OPTS_KEY = 'blogSettings';
const INBOX_KEY = 'blogInbox';
const AUDIT_ROWS_KEY = 'auditRows';
const PAGE = 100;
const MAX_ROWS = 20000;
const ALL_URLS = { origins: ['<all_urls>'] };

let rows = [];
let opts = { ...BLOG_DEFAULTS };
const view = { search: '', filter: 'all', sort: null, limit: PAGE };
let run = null; // { abort, total, done, gTotal, gDone, captcha, needFetch, wantGoogle, lastG }
let openId = null;
let accessNeeded = false;
let hasAccess = false;
let pendingRun = null; // sites handed over (popup, right-click) while website access was still missing

const google = createGoogleTab({
  onCaptcha: (on) => {
    if (!run) return;
    run.captcha = on;
    renderBanner();
    publishRun(true);
  },
});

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
const ext = (url, text, cls) => h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', class: cls, text });
const faint = (text = '—', title) => h('span', { class: 'v-faint', text, title });

function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 3200);
}

function toHost(raw) {
  const t = toTarget(raw, { stripWww: false, domainOnly: true });
  return t ? t.replace(/^\*\./, '') : null;
}

const statusOf = (r) => freshness(r, opts);
const busy = (r) => ['queued', 'checking', 'google'].includes(r.state);
const googleUrl = (q) => `https://www.google.com/search?q=${encodeURIComponent(q)}`;

const errorLabel = (r) => statusLabel(r, opts);
const statusTip = (r) => (statusOf(r) === 'pending' ? 'Press Check blogs to read this site' : tipFor(r, opts));

// ---------- persistence ----------

const TRANSIENT = ['state', 'gBusy', 'gWanted', 'fetchDone'];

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

function flushSave() {
  if (save.pending) save(true);
}

// ---------- adding sites ----------

function addHosts(entries) {
  const byDomain = new Map(rows.map((r) => [r.domain, r]));
  const added = [];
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
    const row = { id: crypto.randomUUID(), host, domain, addedAt: Date.now(), extra: extra || null, posts: [], state: 'idle' };
    rows.push(row);
    byDomain.set(domain, row);
    added.push(row);
  }
  if (added.length || updated) save();
  render();
  return { added, updated, full };
}

/** Empties the list for a new batch (not while a check is running). */
function clearRows() {
  if (!rows.length) return;
  rows = [];
  if (openId) closeDrawer();
  Object.assign(view, { filter: 'all', limit: PAGE });
  save(true);
}

function renderAddMeta() {
  const text = $('addInput').value;
  const { items, invalid } = parseList(text, { stripWww: false, domainOnly: true });
  // Add & check starts a new batch and clears the last results, so nothing counts as "already there".
  // While a check is running the list is kept and only new sites are added.
  const known = new Set(run ? rows.map((r) => r.domain) : []);
  const fresh = items.filter((t) => !known.has(bareHost(t.replace(/^\*\./, ''))));
  const meta = $('addMeta');
  $('addBtn').disabled = !fresh.length;
  $('addBtn').textContent = fresh.length ? `Add & check ${plural(fresh.length, 'site')}` : 'Add & check';
  meta.replaceChildren();
  if (!text.trim()) {
    meta.append('Paste a list, or drop a CSV / Excel file anywhere on this page.');
    return;
  }
  meta.append(h('b', { text: plural(fresh.length, 'new site') }), ' ready');
  if (items.length > fresh.length) meta.append(` · ${fmt(items.length - fresh.length)} already in the list`);
  if (invalid.length) meta.append(' · ', h('span', { class: 'bad', text: `${fmt(invalid.length)} invalid` }));
}

/** Called from a click, so the first run can show Chrome's access prompt. */
async function addFromInput() {
  const { items } = parseList($('addInput').value, { stripWww: false, domainOnly: true });
  if (!items.length) return;
  if (!run) clearRows(); // a new batch: the results of the last one are cleared first
  const res = addHosts(items.map((t) => ({ host: t.replace(/^\*\./, '') })));
  $('addInput').value = '';
  renderAddMeta();
  if (res.full) toast(`Added ${fmt(res.added.length)}. The list is full (${fmt(MAX_ROWS)} sites)`);
  if (!res.added.length) return;
  if (run) return toast(`Added ${plural(res.added.length, 'site')}. They will be checked on the next run`);
  if (await ensureAccess()) startRun(res.added);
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
    if (!entries.length) return toast(`No websites found in ${file.name}`);
    const res = addHosts(entries);
    const parts = [`Imported ${plural(res.added.length, 'new site')} from column "${column}"`];
    if (res.updated) parts.push(`${fmt(res.updated)} updated`);
    if (skipped) parts.push(`${fmt(skipped)} rows skipped`);
    parts.push('press Check to start');
    toast(parts.join(' · '));
  } catch (e) {
    toast(`Import failed: ${e.message}`);
  }
}

async function importFromAudit() {
  const audit = (await chrome.storage.local.get(AUDIT_ROWS_KEY))[AUDIT_ROWS_KEY] || [];
  if (!audit.length) return toast('The Site Audit list is empty');
  const res = addHosts(audit.filter((r) => r?.host).map((r) => ({ host: r.host, extra: r.extra || null })));
  toast(res.added.length ? `Added ${plural(res.added.length, 'site')} from Site Audit · press Check to start` : 'Those sites are already in the list');
}

async function consumeInbox() {
  const inbox = (await chrome.storage.local.get(INBOX_KEY))[INBOX_KEY];
  if (!inbox?.hosts?.length) return;
  await chrome.storage.local.remove(INBOX_KEY);
  if (inbox.fresh && !run) clearRows(); // a new batch from the popup
  const res = addHosts(inbox.hosts.map((host) => ({ host })));
  toast(res.added.length ? `Added ${plural(res.added.length, 'site')}` : 'Those sites are already in the list');
  if (!inbox.run || run) return;
  const want = new Set(inbox.hosts.map(bareHost));
  const target = rows.filter((r) => want.has(r.domain));
  if (hasAccess) startRun(target);
  else {
    pendingRun = target;
    accessNeeded = true;
    render();
  }
}

// ---------- running checks ----------

/** Must be called straight from a click: Chrome only shows the access prompt for user actions. */
async function ensureAccess() {
  if (hasAccess) return true;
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

/**
 * A pause that keeps its length while this tab is in the background. Chrome slows a hidden tab's
 * own timers down (to once a minute after a while), which would stretch a run started from the
 * popup to hours, so the service worker does the waiting.
 */
async function steadySleep(ms, signal) {
  if (document.visibilityState === 'visible') return sleep(ms, signal);
  const end = Date.now() + ms;
  while (Date.now() < end && !signal?.aborted) {
    const part = Math.min(end - Date.now(), 10000);
    const ok = await chrome.runtime.sendMessage({ type: 'sleep', ms: part }).then((r) => !!r?.ok, () => false);
    if (!ok) return sleep(Math.max(0, end - Date.now()), signal);
  }
}

// ---------- progress for the popup ----------
// The popup shows the same list. It can't see this page's memory, so the state of the current run
// (how far, which sites are being read right now, captcha) is published in session storage.

const RUN_KEY = 'blogRun';

function publishRun(force) {
  if (!run) {
    clearTimeout(publishRun.timer);
    publishRun.timer = null;
    return chrome.storage.session.remove(RUN_KEY).catch(() => {});
  }
  if (publishRun.timer && !force) return;
  const write = () => {
    publishRun.timer = null;
    if (!run) return;
    chrome.storage.session
      .set({
        [RUN_KEY]: {
          running: true,
          done: run.done,
          total: run.total,
          gDone: run.gDone,
          gTotal: run.gTotal,
          needFetch: run.needFetch,
          wantGoogle: run.wantGoogle,
          captcha: !!run.captcha,
          active: rows.filter((r) => r.state === 'checking' || r.state === 'google').map((r) => r.domain).slice(0, 50),
          queued: run.domains.filter((d) => !run.finished.has(d)).slice(0, 2000),
          at: Date.now(),
        },
      })
      .catch(() => {});
  };
  if (force) {
    clearTimeout(publishRun.timer);
    write();
  } else publishRun.timer = setTimeout(write, 700);
}

/** One Google query, spaced out from the previous one. null = cancelled. */
async function ask(query, signal) {
  const wait = run.lastG ? run.lastG + opts.googleDelay + Math.random() * 1200 - Date.now() : 0;
  if (wait > 0) await steadySleep(wait, signal);
  if (signal.aborted) return null;
  const res = await google.search(query, signal);
  run.lastG = Date.now();
  return res;
}

const plainKey = (url) => urlKey(url).replace(/\?.*$/, '');

async function googleRow(r, signal) {
  let seen = [];
  if (opts.siteIndex) {
    const res = await ask(`site:${r.domain}`, signal);
    if (!res) return;
    r.site = { state: res.state, count: res.count ?? null, total: res.total ?? null, more: !!res.more, at: Date.now() };
    seen = (res.urls || []).map(plainKey);
    scheduleRender();
  }
  if (!opts.postIndex) return;
  // A whole period can be 50 posts: only the newest few are asked about one by one.
  const limit = r.period ? PERIOD_INDEX_MAX : Infinity;
  for (const [i, p] of (r.posts || []).entries()) {
    if (signal.aborted) return;
    // Time savers: a post already listed in the site: results is indexed, and a site with
    // nothing in Google has no indexed posts either.
    if (seen.includes(plainKey(p.url))) p.index = 'indexed';
    else if (opts.siteIndex && r.site?.state === 'none' && bareHost(new URL(p.url).hostname).endsWith(r.domain)) p.index = 'none';
    else if (i >= limit) continue;
    else {
      const res = await ask(postQuery(p.url), signal);
      if (!res) return;
      p.index = postIndexState(res, p.url);
    }
    p.indexAt = Date.now();
    scheduleRender();
  }
}

async function startRun(list, { onlyGoogle = false } = {}) {
  if (run || !list.length) return;
  const wantGoogle = opts.postIndex || opts.siteIndex;
  if (onlyGoogle && !wantGoogle) return toast('Turn on a Google check in the options first');
  globalThis.VefogixUsage.track(onlyGoogle ? 'blog-index' : 'blog-check', list.length);

  const abort = new AbortController();
  run = { abort, total: list.length, done: 0, gTotal: wantGoogle ? list.length : 0, gDone: 0, captcha: false, needFetch: !onlyGoogle, wantGoogle, lastG: 0, domains: list.map((r) => r.domain), finished: new Set() };
  accessNeeded = false;
  pendingRun = null;
  renderAddMeta();
  for (const r of list) {
    r.state = 'queued';
    r.fetchDone = onlyGoogle;
    r.gWanted = wantGoogle;
  }
  render();

  const queue = [...list];
  const worker = async () => {
    while (queue.length && !abort.signal.aborted) {
      const r = queue.shift();
      if (onlyGoogle) {
        run.done++;
        continue;
      }
      r.state = 'checking';
      scheduleRender();
      let res = null;
      try {
        res = await findPosts(r.host, { count: opts.posts, months: opts.period, signal: abort.signal });
      } catch (e) {
        console.warn('[blog]', r.domain, e);
        res = { posts: [], source: null, cms: '', totalPosts: null, finalUrl: null, redirectedTo: null, feedUrl: null, error: 'down', detail: 'Unexpected error while reading the site', period: 0, inPeriod: null, more: false, periodTotal: null };
      }
      if (!res || abort.signal.aborted) break; // stopped: the old result stays as it was
      // A post that is still the same keeps its Google result until it is checked again.
      const old = new Map((r.posts || []).map((p) => [urlKey(p.url), p]));
      Object.assign(r, res, {
        posts: res.posts.map((p) => ({ ...p, index: old.get(urlKey(p.url))?.index ?? null, indexAt: old.get(urlKey(p.url))?.indexAt ?? null })),
        checkedAt: Date.now(),
      });
      r.fetchDone = true;
      const needsGoogle = r.gWanted && (opts.siteIndex || r.posts.length > 0);
      r.state = needsGoogle ? 'google' : 'done';
      if (!needsGoogle) {
        run.finished.add(r.domain);
        r.gWanted = false;
        if (run.gTotal) run.gDone++;
      }
      run.done++;
      save();
      scheduleRender();
    }
  };

  const googleLoop = async () => {
    if (!wantGoogle) return;
    while (!abort.signal.aborted) {
      const next = list.find((r) => r.gWanted && r.fetchDone);
      if (!next) {
        if (!list.some((r) => r.gWanted)) break;
        await sleep(400, abort.signal);
        continue;
      }
      next.gWanted = false;
      next.state = 'google';
      next.gBusy = true;
      scheduleRender();
      await googleRow(next, abort.signal);
      next.gBusy = false;
      if (abort.signal.aborted) break;
      run.gDone++;
      run.finished.add(next.domain);
      next.state = 'done';
      save();
      scheduleRender();
    }
  };

  await Promise.all([...Array.from({ length: Math.min(opts.concurrency, list.length) }, worker), googleLoop()]);

  const stopped = abort.signal.aborted;
  for (const r of list) {
    if (busy(r)) r.state = r.checkedAt ? 'done' : 'idle';
    r.gBusy = false;
    r.gWanted = false;
  }
  const c = countStatus(list);
  run = null;
  renderAddMeta();
  publishRun();
  await google.close();
  save(true);
  render();
  toast(stopped ? 'Stopped. Press Check again to continue with the rest' : `Done: ${fmt(c.active)} active · ${fmt(c.slow)} slow · ${fmt(c.inactive)} inactive · ${fmt(c.noposts + c.error)} without posts`);
}

function stopRun() {
  run?.abort.abort();
}

// ---------- filtering & sorting ----------

const countStatus = (list) => countAll(list, opts);

const FILTERS = {
  all: { label: 'Total sites', test: () => true },
  active: { label: 'Active', test: (r) => statusOf(r) === 'active' },
  slow: { label: 'Slow', test: (r) => statusOf(r) === 'slow' },
  inactive: { label: 'Inactive', test: (r) => statusOf(r) === 'inactive' },
  noposts: { label: 'No posts found', test: (r) => ['noposts', 'error'].includes(statusOf(r)) },
  postout: { label: 'Latest post not in Google', test: (r) => latest(r)?.index === 'none' },
  siteout: { label: 'Site not in Google', test: (r) => r.site?.state === 'none' },
};

function haystack(r) {
  return [r.domain, r.cms, ...(r.posts || []).flatMap((p) => [p.title, p.author, ...(p.categories || [])]), ...Object.values(r.extra || {})]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

const matches = (r) => FILTERS[view.filter].test(r) && (!view.search || haystack(r).includes(view.search));

const INDEX_ORDER = { indexed: 3, unknown: 2, none: 1 };
const SORTERS = {
  domain: (r) => r.domain,
  last: (r) => latest(r)?.date ?? null,
  title: (r) => latest(r)?.title?.toLowerCase() || null,
  category: (r) => latest(r)?.categories?.[0]?.toLowerCase() || null,
  author: (r) => latest(r)?.author?.toLowerCase() || null,
  pindex: (r) => {
    const t = indexTally(r);
    return t.checked ? t.indexed / t.checked + (INDEX_ORDER[latest(r)?.index] || 0) / 10 : null;
  },
  sindex: (r) => indexedPages(r.site) ?? (r.site?.state === 'indexed' ? r.site.count : null),
  status: (r) => (r.checkedAt ? STATUS[statusOf(r)].order : null),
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
  if (run) publishRun();
}

function renderRunButton() {
  const btn = $('runBtn');
  const unchecked = rows.filter((r) => !r.checkedAt).length;
  btn.classList.toggle('stop', !!run);
  $('runIcon').firstElementChild.setAttribute('href', run ? '#i-stop' : '#i-play');
  btn.disabled = !run && !rows.length;
  $('runLabel').textContent = run ? 'Stop' : unchecked ? `Check ${plural(unchecked, 'site')}` : rows.length ? `Re-check all ${fmt(rows.length)}` : 'Check blogs';
}

function renderCards() {
  const count = (key) => rows.filter(FILTERS[key].test).length;
  const tips = {
    all: 'Show every site',
    active: `Newest post within ${opts.activeDays} days`,
    slow: `Newest post is ${opts.activeDays}–${opts.inactiveDays} days old`,
    inactive: `No new post for more than ${opts.inactiveDays} days`,
    noposts: 'No blog posts could be found, or the site could not be read',
    postout: "The newest post is not in Google's index yet",
    siteout: 'Google shows no pages at all from this site',
  };
  const style = { all: 'info', active: 'good', slow: 'review', inactive: 'bad', noposts: 'zero', postout: 'bad', siteout: 'bad' };
  $('cards').replaceChildren(
    ...Object.keys(FILTERS).map((key) => {
      const n = count(key);
      const cls = key === 'all' || n ? style[key] : 'zero';
      return h(
        'button',
        { type: 'button', class: `stat ${cls}`, 'data-card': key, 'aria-pressed': String(view.filter === key), title: tips[key] },
        h('span', { class: 's-label' }, h('span', { class: 'dot' }), FILTERS[key].label),
        h('span', { class: 's-value', text: fmt(n) })
      );
    })
  );
}

function renderFilterTag() {
  $('filterTag').hidden = view.filter === 'all';
  $('filterName').textContent = view.filter === 'all' ? '' : FILTERS[view.filter].label;
}

const waiting = (r) => (r.state === 'checking' ? h('span', { class: 'spin' }) : faint());

function lastCell(r) {
  const p = latest(r);
  if (!p?.date) return r.checkedAt && r.state !== 'checking' ? faint(p ? 'no date' : '—', p ? 'The post has no readable date' : '') : waiting(r);
  const cls = STATUS[statusOf(r)].cls;
  const approx = p.dateKind !== 'published';
  return h(
    'span',
    { class: `when ${cls}`, title: approx ? 'Publish date not found: this is the last-updated date' : new Date(p.date).toLocaleString() },
    `${approx ? '~ ' : ''}${fmtDay(p.date)}`,
    h('span', { class: 'cell-sub', text: ago(p.date) })
  );
}

function titleCell(r) {
  const p = latest(r);
  if (!p) return r.checkedAt && r.state !== 'checking' ? faint('—', r.detail || '') : waiting(r);
  let path = p.url;
  try {
    path = decodeURI(new URL(p.url).pathname);
  } catch {
    // keep
  }
  return h('div', { class: 'post' }, ext(p.url, p.title || '(no title)'), h('span', { class: 'sub', text: path, title: p.url }));
}

function categoryCell(r) {
  const cats = latest(r)?.categories || [];
  if (!cats.length) return faint(latest(r) ? 'not shown' : '—', latest(r) ? 'The site does not publish a category for this post' : '');
  return h('span', { title: cats.join(', ') }, h('span', { class: 'chip', text: cats[0] }), cats.length > 1 ? h('span', { class: 'chip-more', text: `+${cats.length - 1}` }) : null);
}

function authorCell(r) {
  const p = latest(r);
  if (!p?.author) return faint(p ? 'not shown' : '—', p ? 'The site does not publish an author for this post' : '');
  return h('span', { class: 'clip', text: p.author, title: p.author });
}

function indexBadge(state, noindex) {
  if (!state) return faint();
  const i = INDEX[state] || INDEX.unknown;
  const tip = state === 'none' && noindex ? 'Not in Google. The post has a noindex tag, so Google is told to skip it' : state === 'unknown' ? "Google's answer could not be read, or it was 0 in this Chrome profile only. Use the private window option (popup, Options) with Allow in Incognito turned on" : '';
  return h('span', { class: `badge ${i.cls}`, text: i.label, title: tip });
}

function postIndexCell(r) {
  if (r.gBusy && !(r.posts || []).some((p) => p.index)) return h('span', { class: 'spin', title: 'Checking Google' });
  const posts = r.posts || [];
  if (!posts.length) return faint();
  if (posts.length === 1) return indexBadge(posts[0].index, posts[0].noindex);
  const t = indexTally(r);
  if (!t.checked) return r.gBusy ? h('span', { class: 'spin' }) : indexBadge(posts[0].index, posts[0].noindex);
  const cls = t.indexed === t.checked ? 'v-good' : t.indexed ? 'v-warn' : 'v-bad';
  return h('span', { title: 'Posts found in Google out of the posts checked' }, h('span', { class: `ratio ${cls}`, text: `${t.indexed} of ${t.checked}` }), h('span', { class: 'cell-sub', text: `latest: ${(INDEX[posts[0].index] || { label: 'not checked' }).label.toLowerCase()}` }));
}

function siteIndexCell(r) {
  if (r.gBusy && !r.site) return h('span', { class: 'spin', title: 'Checking Google' });
  const ix = r.site;
  if (!ix) return faint();
  if (ix.state === 'unknown') return faint('?', "Google's answer couldn't be read, or it was 0 in this Chrome profile only. Use the private window option (popup, Options) with Allow in Incognito turned on");
  if (ix.state === 'none') return h('span', { class: 'v-bad', text: '0', title: 'Google shows no pages from this site' });
  const pages = indexedPages(ix);
  return h('span', { text: pages != null ? fmt(pages) : `${fmt(ix.count)}+`, title: ix.total ? `About ${fmt(ix.total)} results (Google's estimate)` : `${ix.count} results on page 1; Google hid the total` });
}

function statusCell(r) {
  if (r.state === 'queued') return h('span', { class: 'badge busy', text: 'Queued' });
  if (r.state === 'checking') return h('span', { class: 'badge busy', text: 'Reading' });
  if (r.state === 'google') return h('span', { class: 'badge busy', text: 'Google' });
  const s = STATUS[statusOf(r)];
  return h('span', { class: `badge ${s.cls}`, text: errorLabel(r), title: statusTip(r) });
}

function siteSub(r) {
  const bits = [];
  if (r.redirectedTo) bits.push(`→ ${r.redirectedTo}`);
  if (r.cms) bits.push(r.cms);
  if (r.totalPosts) bits.push(`${fmt(r.totalPosts)} posts`);
  if (periodCount(r)) bits.push(`${periodCount(r)} in ${periodLabel(r.period)}`);
  return bits.join(' · ');
}

function renderTable() {
  const list = visibleRows();
  const shown = list.slice(0, view.limit);
  $('tbody').replaceChildren(
    ...shown.map((r) =>
      h(
        'tr',
        { 'data-id': r.id, class: r.id === openId ? 'active' : null },
        h('td', {}, h('div', { class: 'site' }, ext(`https://${r.host}/`, r.domain, 'domain'), h('span', { class: 'sub', text: siteSub(r) }))),
        h('td', {}, lastCell(r)),
        h('td', {}, titleCell(r)),
        h('td', {}, categoryCell(r)),
        h('td', {}, authorCell(r)),
        h('td', {}, postIndexCell(r)),
        h('td', { class: 'num' }, siteIndexCell(r)),
        h('td', {}, statusCell(r))
      )
    )
  );

  for (const th of document.querySelectorAll('thead th')) {
    if (view.sort?.key === th.dataset.sort) th.setAttribute('aria-sort', view.sort.dir > 0 ? 'ascending' : 'descending');
    else th.removeAttribute('aria-sort');
  }

  const filtered = list.length !== rows.length;
  $('empty').hidden = list.length > 0;
  $('empty').querySelector('.steps').hidden = rows.length > 0;
  $('emptyTitle').textContent = rows.length ? 'No sites match these filters' : 'Check when any website last published';
  $('emptyText').textContent = rows.length ? 'Clear the search or pick another filter.' : 'See the newest post, its date, category and author, and whether Google has indexed it.';
  $('countInfo').textContent = rows.length ? `Showing ${fmt(shown.length)} of ${fmt(list.length)}${filtered ? ` filtered (${fmt(rows.length)} total)` : ''}` : '';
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
      h('div', { class: 'b-text' }, h('b', { text: 'Google is asking for a captcha' }), h('span', { text: 'Google checks are paused. Solve it in the Google tab and they continue automatically.' })),
      h('button', { type: 'button', class: 'btn sm', 'data-act': 'google-tab', text: 'Open Google tab' })
    );
    b.hidden = false;
    return;
  }
  if (run) {
    const parts = [];
    if (run.needFetch) parts.push(`Sites read ${fmt(run.done)} / ${fmt(run.total)}`);
    if (run.wantGoogle) parts.push(`Google ${fmt(run.gDone)} / ${fmt(run.gTotal)}`);
    const total = (run.needFetch ? run.total : 0) + run.gTotal;
    const done = (run.needFetch ? run.done : 0) + run.gDone;
    const perSite = (opts.siteIndex ? 1 : 0) + (opts.postIndex ? (opts.period ? PERIOD_INDEX_MAX : opts.posts) : 0);
    const left = run.wantGoogle ? (run.gTotal - run.gDone) * perSite * ((opts.googleDelay + 2600) / 1000) : ((run.total - run.done) / Math.max(1, opts.concurrency)) * 4;
    const eta = left > 90 ? ` · about ${Math.round(left / 60)} min left` : left > 5 ? ' · under 2 min left' : '';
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
      h('div', { class: 'b-text' }, h('b', { text: 'Allow website access to check blogs' }), h('span', { text: 'The extension needs permission to read the sites you check. Press Check and choose Allow.' }))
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

function postCard(p, i) {
  const approx = p.date && p.dateKind !== 'published';
  return h(
    'div',
    { class: 'p-card' },
    h('div', { class: 'p-head' }, h('span', { class: 'p-num', text: String(i + 1) }), ext(p.url, p.title || '(no title)', 'p-title'), indexBadge(p.index, p.noindex)),
    h(
      'div',
      { class: 'p-meta' },
      h('span', { class: p.date ? '' : 'none', title: approx ? 'Publish date not found: this is the last-updated date' : '' }, icon('cal'), p.date ? `${approx ? '~ ' : ''}${fmtDay(p.date)} · ${ago(p.date)}` : 'No date'),
      h('span', { class: p.author ? '' : 'none' }, icon('user'), p.author || 'Author not shown'),
      h('span', { class: p.categories?.length ? '' : 'none' }, icon('tag'), p.categories?.length ? p.categories.join(', ') : 'Category not shown')
    ),
    h('div', { class: 'p-url', text: p.url }),
    h(
      'div',
      { class: 'p-foot links' },
      h('a', { href: googleUrl(postQuery(p.url)), target: '_blank', rel: 'noopener noreferrer' }, 'Check in Google', icon('open')),
      p.noindex ? h('span', { class: 'p-note', text: 'Has a noindex tag' }) : null
    )
  );
}

function renderDrawer() {
  const r = rows.find((x) => x.id === openId);
  if (!r) return closeDrawer();
  $('drawerTitle').textContent = r.domain;
  $('drawerSub').textContent = siteSub(r) || r.host;

  const s = STATUS[statusOf(r)];
  const posts = r.posts || [];
  const gap = postingGap(posts);
  const pages = indexedPages(r.site);
  const t = indexTally(r);
  const d = encodeURIComponent(r.domain);

  const sections = [
    h(
      'div',
      { class: 'd-actions' },
      h('button', { type: 'button', class: 'btn sm', 'data-act': 'recheck', disabled: !!run }, icon('redo'), 'Re-check'),
      h('button', { type: 'button', class: 'btn sm', 'data-act': 'regoogle', disabled: !!run || !r.checkedAt }, icon('google'), 'Google only'),
      h('button', { type: 'button', class: 'btn sm', 'data-act': 'remove' }, icon('trash'), 'Remove')
    ),
    h(
      'section',
      { class: 'd-section' },
      h('h3', {}, 'Blog status · ', h('span', { class: `badge ${s.cls}`, text: errorLabel(r) })),
      h('p', { class: 'd-tip', text: statusTip(r) }),
      kv([
        ['Last post', latest(r)?.date ? `${fmtDay(latest(r).date)} (${ago(latest(r).date)})` : null],
        [r.period ? `Posts in ${periodLabel(r.period)}` : '', periodCount(r) ? h('span', { title: periodTip(r), text: `${periodCount(r)}${r.periodTotal > r.inPeriod ? ` (newest ${r.inPeriod} listed)` : r.more ? ' (older ones may be missing)' : ''}` }) : null],
        ['Posts about every', gap != null ? (gap < 1 ? 'day (or more often)' : `${gap} days`) : null],
        ['Posts in Google', t.checked ? `${t.indexed} of ${t.checked} checked` : null],
        ['Indexed pages', r.site ? (r.site.state === 'none' ? h('span', { class: 'v-bad', text: '0 (site not in Google)' }) : pages != null ? `${fmt(pages)} (Google's estimate)` : r.site.state === 'indexed' ? `${fmt(r.site.count)}+ (Google hid the total)` : 'Could not read') : null],
        ['Total posts', r.totalPosts ? fmt(r.totalPosts) : null],
        ['CMS', r.cms],
        ['Data from', r.source ? `${SOURCE_LABEL[r.source]}${r.source === 'sitemap' || r.source === 'page' ? ' (less exact)' : ''}` : null],
        ['Redirects to', r.redirectedTo],
        ['Checked', r.checkedAt ? new Date(r.checkedAt).toLocaleString() : 'Never'],
      ])
    ),
    posts.length
      ? h('div', { class: 'd-head' }, h('b', { text: r.period && r.inPeriod ? `${plural(posts.length, 'post')} from the last ${periodLabel(r.period)}` : posts.length === 1 ? 'Latest post' : `Latest ${posts.length} posts` }), h('span', { text: 'newest first' }))
      : null,
    posts.length
      ? h('div', { class: 'p-list' }, posts.map(postCard))
      : r.checkedAt
        ? h('div', { class: 'd-empty' }, h('b', { text: errorLabel(r) }), r.detail || 'No posts were found.', ' Open the site to check it yourself.')
        : null,
    r.extra ? h('section', { class: 'd-section extra' }, h('h3', { text: 'From your sheet' }), kv(Object.entries(r.extra))) : null,
    h(
      'section',
      { class: 'd-section' },
      h('h3', { text: 'Open' }),
      h(
        'div',
        { class: 'links' },
        [
          ['Visit site', `https://${r.host}/`],
          ['Google site:', `https://www.google.com/search?q=site%3A${d}`],
          ['Newest in Google', `https://www.google.com/search?q=site%3A${d}&tbs=qdr:m`],
          r.feedUrl ? ['RSS feed', r.feedUrl] : null,
        ]
          .filter(Boolean)
          .map(([label, url]) => h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, label, icon('open')))
      )
    ),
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

function exportXlsx(list, suffix) {
  download(blogXlsx(list, opts), `blog-check${suffix}_${stamp()}.xlsx`);
  toast(`Exported ${plural(list.length, 'site')} to Excel`);
}

function exportCsv(list) {
  download(new Blob([String.fromCharCode(0xfeff), blogCsv(list, opts)], { type: 'text/csv;charset=utf-8' }), `blog-check_${stamp()}.csv`);
  toast(`Exported ${plural(list.length, 'site')} to CSV`);
}

async function copyTable(list) {
  await navigator.clipboard.writeText(blogTsv(list, opts));
  toast(`Copied ${plural(list.length, 'row')}. Paste into Sheets or Excel`);
}

// ---------- settings ----------

function renderSettings() {
  for (const sw of document.querySelectorAll('.switch[data-opt]')) sw.checked = !!opts[sw.dataset.opt];
  for (const seg of document.querySelectorAll('.seg[data-opt]')) {
    for (const b of seg.querySelectorAll('button')) {
      b.setAttribute('role', 'radio');
      const on = seg.dataset.opt === 'posts' && opts.period ? false : String(opts[seg.dataset.opt]) === b.dataset.v;
      b.setAttribute('aria-checked', String(on));
    }
  }
}

function saveOpts() {
  chrome.storage.local.set({ [OPTS_KEY]: opts });
  renderSettings();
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
    globalThis.VefogixUsage.track(kind.startsWith('csv') ? 'blog-export-csv' : kind.startsWith('xlsx') ? 'blog-export-xlsx' : 'blog-copy', list.length);
    if (kind === 'xlsx-all') exportXlsx(list, '');
    else if (kind === 'xlsx-view') exportXlsx(list, '_filtered');
    else if (kind === 'csv-view') exportCsv(list);
    else copyTable(list).catch((err) => toast(`Could not copy: ${err.message}`));
  });

  $('settingsBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    toggle($('settingsPanel'));
  });
  $('settingsPanel').addEventListener('click', (e) => e.stopPropagation());
  for (const sw of document.querySelectorAll('.switch[data-opt]')) {
    sw.addEventListener('change', () => {
      opts[sw.dataset.opt] = sw.checked;
      saveOpts();
    });
  }
  for (const seg of document.querySelectorAll('.seg[data-opt]')) {
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      opts[seg.dataset.opt] = Number(b.dataset.v);
      if (seg.dataset.opt === 'posts') opts.period = 0; // a number of posts replaces the period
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
    if (act === 'audit') return importFromAudit();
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
    } else if (act === 'google') {
      if (run) return toast('Checks are already running');
      const checked = list.filter((r) => r.checkedAt);
      if (!checked.length) return toast('Check these sites first');
      startRun(checked, { onlyGoogle: true });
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
    view.filter = view.filter === key ? 'all' : key;
    view.limit = PAGE;
    render();
  });
  $('filterTag').addEventListener('click', () => {
    Object.assign(view, { filter: 'all', limit: PAGE });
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
    const firstDir = ['domain', 'title', 'category', 'author'].includes(key) ? 1 : -1;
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

  $('banner').addEventListener('click', (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'stop') stopRun();
    if (act === 'google-tab') google.focus();
  });

  $('drawerClose').addEventListener('click', closeDrawer);
  $('scrim').addEventListener('click', closeDrawer);
  $('drawerBody').addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    const r = rows.find((x) => x.id === openId);
    if (!act || !r) return;
    if (act === 'recheck' && !run) {
      if (await ensureAccess()) startRun([r]);
    } else if (act === 'regoogle' && !run) startRun([r], { onlyGoogle: true });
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
    // Options changed in the popup apply here too (the next run uses them).
    if (area === 'local' && changes[OPTS_KEY]?.newValue) {
      opts = { ...BLOG_DEFAULTS, ...changes[OPTS_KEY].newValue };
      renderSettings();
      if (!run) render();
    }
  });
  // Commands from the popup, which shows this list while the run goes on in this tab.
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return undefined;
    if (msg?.type === 'blog-stop') stopRun();
    else if (msg?.type === 'blog-google-tab') google.focus();
    else if (msg?.type === 'blog-clear') {
      stopRun();
      rows = [];
      if (openId) closeDrawer();
      save(true);
      render();
    } else if (msg?.type === 'blog-recheck') {
      const list = rows.filter((r) => (msg.domains || []).includes(r.domain));
      if (run || !list.length || !hasAccess) return undefined;
      startRun(list);
    } else return undefined;
    sendResponse({ ok: true });
    return undefined;
  });
  window.addEventListener('beforeunload', (e) => {
    flushSave();
    if (run) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  // "3 days ago" and Active / Slow labels move on while the tab sits in the background.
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
    if (hasAccess && pendingRun && !run) startRun(pendingRun.filter((r) => rows.includes(r)));
  };
  chrome.permissions.onAdded.addListener(refreshAccess);
  chrome.permissions.onRemoved.addListener(refreshAccess);
  await refreshAccess();
  const store = await chrome.storage.local.get([ROWS_KEY, OPTS_KEY]);
  opts = { ...BLOG_DEFAULTS, ...store[OPTS_KEY] };
  rows = (store[ROWS_KEY] || []).map((r) => ({ ...r, posts: r.posts || [], state: r.checkedAt ? 'done' : 'idle' }));
  chrome.storage.session.remove(RUN_KEY).catch(() => {}); // a run that died with a closed tab is over
  bind();
  renderSettings();
  renderAddMeta();
  render();
  await consumeInbox();
}

init();
