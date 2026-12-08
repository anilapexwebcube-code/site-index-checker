import { checkPage, buildResult, normalizeUrl } from './check.js';
import { buildXlsx, download, stamp, readSpreadsheet } from '../lib/xlsx.js';

const { DFNF } = globalThis;
const ext = typeof chrome !== 'undefined' && !!chrome.runtime?.id;

const CONCURRENCY = 8;
const PER_HOST = 2;
const DEEP_CONCURRENCY = 3;
const PAGE_SIZE = 1000;
const STORE_KEY = 'dfnf:bulk';

const $ = (id) => document.getElementById(id);
const el = {
  target: $('target'), targetHelp: $('targetHelp'), urls: $('urls'), urlCount: $('urlCount'),
  run: $('run'), stop: $('stop'), file: $('file'), clear: $('clear'),
  results: $('results'), progress: $('progress'), bar: $('bar'), progressText: $('progressText'),
  cards: $('cards'), search: $('search'), retry: $('retry'), deep: $('deep'),
  copy: $('copy'), csv: $('csv'), xlsx: $('xlsx'),
  tbody: $('tbody'), empty: $('empty'), more: $('more'), toast: $('toast'), dropzone: $('dropzone'),
};

const state = {
  rows: [], // { id, url, target: {host, path, label} | null, state: 'pending' | 'running' | 'done', result }
  filter: 'all',
  query: '',
  running: false,
  stop: false,
  open: new Set(),
  limit: PAGE_SIZE,
  done: 0,
  total: 0,
};

// ---------- storage ----------

const store = {
  async get() {
    try {
      if (ext) return (await chrome.storage.local.get(STORE_KEY))[STORE_KEY] || null;
      return JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
    } catch {
      return null;
    }
  },
  async set(value) {
    try {
      if (ext) await chrome.storage.local.set({ [STORE_KEY]: value });
      else localStorage.setItem(STORE_KEY, JSON.stringify(value));
    } catch { /* storage full or unavailable: results stay on screen */ }
  },
};

let saveTimer = 0;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    store.set({
      target: el.target.value,
      urls: el.urls.value,
      rows: state.rows.map((r) => ({ ...r, state: r.state === 'running' ? 'pending' : r.state })),
    });
  }, 600);
}

// ---------- helpers ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shortUrl = (u) => String(u).replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');

let toastTimer = 0;
function toast(msg, ms = 3200) {
  el.toast.textContent = msg;
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.toast.hidden = true), ms);
}

const STATUS_LABEL = {
  dofollow: 'Dofollow', nofollow: 'Nofollow', mixed: 'Mixed', notfound: 'Link not found',
  blocked: 'Blocked', error: 'Error', scanned: 'Scanned', pending: 'Waiting', running: 'Checking',
};
const statusOf = (row) => (row.state === 'done' ? row.result.status : row.state);
const isFailed = (s) => s === 'error' || s === 'blocked';

/** What the rel column says for one matched link. */
function relText(m, pageNofollow) {
  if (m.relLabel) return m.relLabel;
  return pageNofollow ? 'page-level nofollow' : 'dofollow';
}

// ---------- input ----------

function parseTargetField() {
  const raw = el.target.value.trim();
  if (!raw) return null;
  const t = DFNF.parseTarget(raw);
  return t ? { ...t, label: t.host + t.path } : undefined; // undefined = typed but invalid
}

/** Textarea -> unique rows. A second value on a line is that page's own target. */
function parseInput() {
  const globalTarget = parseTargetField() || null;
  const rows = [];
  const seen = new Set();
  let invalid = 0;
  for (const line of el.urls.value.split(/\r?\n/)) {
    let parts = line.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 1 && parts[0].includes(',')) {
      const split = parts[0].split(',');
      if (split.length === 2 && DFNF.parseTarget(split[1])) parts = split;
    }
    if (!parts.length) continue;
    const url = normalizeUrl(parts[0].replace(/[,;]+$/, ''));
    if (!url) {
      invalid++;
      continue;
    }
    let target = globalTarget;
    if (parts[1]) {
      const t = DFNF.parseTarget(parts[1].replace(/[,;]+$/, ''));
      if (t) target = { ...t, label: t.host + t.path };
    }
    const key = url + '|' + (target ? target.label : '');
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ id: rows.length + 1, url, target, state: 'pending', result: null });
  }
  return { rows, invalid };
}

function updateInputHints() {
  const { rows, invalid } = parseInput();
  el.urlCount.textContent = rows.length ? `${rows.length.toLocaleString()} page${rows.length === 1 ? '' : 's'}${invalid ? ` · ${invalid} invalid line${invalid === 1 ? '' : 's'} skipped` : ''}` : '';
  const t = parseTargetField();
  el.targetHelp.className = 'help';
  if (t === undefined) {
    el.targetHelp.textContent = 'That does not look like a domain. Example: example.com';
    el.targetHelp.classList.add('bad');
  } else if (t) {
    el.targetHelp.textContent = t.path
      ? `Looking for links to ${t.host}${t.path} (other links to ${t.host} are reported if that exact URL is not linked).`
      : `Looking for links to ${t.host} and its subdomains.`;
    el.targetHelp.classList.add('ok');
  } else {
    el.targetHelp.textContent = 'Leave empty to only count dofollow / nofollow outbound links on each page.';
  }
}

async function importFile(file) {
  if (!file) return;
  try {
    let rows;
    if (/\.txt$/i.test(file.name)) rows = (await file.text()).split(/\r?\n/).map((l) => [l]);
    else rows = await readSpreadsheet(file);
    // The URL column is the one with the most URL-looking cells.
    const score = [];
    for (const r of rows) r.forEach((c, i) => (score[i] = (score[i] || 0) + (/^https?:\/\/\S+$/i.test(String(c).trim()) ? 1 : 0)));
    let col = score.indexOf(Math.max(0, ...score.filter((n) => n != null)));
    if (col < 0 || !score[col]) col = 0;
    const urls = rows.map((r) => String(r[col] ?? '').trim()).filter((v) => normalizeUrl(v) && /[./]/.test(v) && !/\s/.test(v));
    if (!urls.length) return toast('No URLs found in that file.');
    const existing = el.urls.value.trim();
    el.urls.value = (existing ? existing + '\n' : '') + urls.join('\n');
    updateInputHints();
    save();
    toast(`Imported ${urls.length.toLocaleString()} URLs from ${file.name}`);
  } catch {
    toast('Could not read that file. Use .csv, .xlsx or .txt');
  }
}

// ---------- running ----------

async function ensurePermission() {
  if (!ext) return true;
  try {
    const perm = { origins: ['<all_urls>'] };
    if (await chrome.permissions.contains(perm)) return true;
    return await chrome.permissions.request(perm);
  } catch {
    return false;
  }
}

function setRunning(on) {
  state.running = on;
  el.run.disabled = on;
  el.stop.hidden = !on;
  el.progress.hidden = !on;
  renderToolbar();
}

function progress() {
  const pct = state.total ? (state.done / state.total) * 100 : 0;
  el.bar.style.width = pct + '%';
  el.progressText.textContent = `${state.done.toLocaleString()} / ${state.total.toLocaleString()} checked`;
  document.title = state.running ? `${Math.floor(pct)}% · Dofollow Nofollow Checker` : 'Dofollow Nofollow Checker';
}

/** Runs worker(row) over rows, max `limit` at once and PER_HOST per website. */
async function runQueue(rows, limit, worker) {
  const queue = rows.slice();
  const active = new Map();
  state.done = 0;
  state.total = rows.length;
  state.stop = false;
  setRunning(true);
  progress();

  const next = () => {
    for (let i = 0; i < queue.length; i++) {
      const host = new URL(queue[i].url).hostname;
      if ((active.get(host) || 0) < PER_HOST) {
        active.set(host, (active.get(host) || 0) + 1);
        return { row: queue.splice(i, 1)[0], host };
      }
    }
    return null;
  };

  const lane = async () => {
    while (queue.length && !state.stop) {
      const job = next();
      if (!job) {
        await sleep(120);
        continue;
      }
      const { row, host } = job;
      row.state = 'running';
      updateRow(row);
      try {
        row.result = await worker(row);
      } catch {
        row.result = { status: 'error', notes: ['Unexpected error while checking'], matches: [] };
      }
      row.state = 'done';
      active.set(host, active.get(host) - 1);
      state.done++;
      updateRow(row);
      progress();
      save();
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, rows.length) }, lane));
  for (const r of rows) if (r.state === 'running') r.state = 'pending';
  setRunning(false);
  progress();
  render();
  save();
}

async function start() {
  if (state.running) return;
  if (parseTargetField() === undefined) {
    el.target.focus();
    return toast('Fix the website field first (example: example.com)');
  }
  const { rows } = parseInput();
  if (!rows.length) {
    el.urls.focus();
    return toast('Paste at least one page URL to check.');
  }
  if (!(await ensurePermission())) return toast('Permission is needed to load the pages in the background. Click "Check links" again and allow it.', 6000);

  state.rows = rows;
  state.open.clear();
  state.filter = 'all';
  state.limit = PAGE_SIZE;
  el.results.hidden = false;
  render();
  const started = performance.now();
  await runQueue(rows, CONCURRENCY, (row) => checkPage(row.url, row.target));
  if (!state.stop) toast(`Done: ${rows.length.toLocaleString()} pages in ${((performance.now() - started) / 1000).toFixed(1)}s`);
}

async function retryFailed() {
  const rows = state.rows.filter((r) => r.state !== 'done' || isFailed(r.result.status));
  if (!rows.length || state.running) return;
  if (!(await ensurePermission())) return;
  for (const r of rows) r.state = 'pending';
  render();
  await runQueue(rows, CONCURRENCY, (row) => checkPage(row.url, row.target));
}

// ---------- deep check: read the rendered page in a minimized window ----------

const deepCandidates = () => state.rows.filter((r) => r.state === 'done' && (isFailed(r.result.status) || r.result.status === 'notfound'));

async function waitForTab(tabId, timeoutMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === 'complete') return true;
    await sleep(400);
  }
  return false;
}

async function scanTab(tabId) {
  const res = await chrome.scripting.executeScript({ target: { tabId }, files: ['dofollow/core.js', 'dofollow/scan.js'] });
  return res && res[0] ? res[0].result : null;
}

async function deepCheckRow(row, windowId) {
  let tab;
  try {
    tab = await chrome.tabs.create({ windowId, url: row.url, active: false });
    await waitForTab(tab.id, 30000);
    await sleep(1500);
    let data = await scanTab(tab.id);
    // Bot-protection interstitials usually clear by themselves within a few seconds.
    for (let i = 0; i < 6 && data && /just a moment|checking your browser|verif/i.test(data.page.title) && data.links.length < 15; i++) {
      await sleep(2500);
      await waitForTab(tab.id, 10000);
      data = await scanTab(tab.id);
    }
    if (!data) throw new Error('no data');
    const result = buildResult(data, row.target, { http: null, finalUrl: data.url, url: row.url, xRobots: '', method: 'rendered' });
    result.notes.push('Read from the rendered page');
    return result;
  } catch {
    const prev = row.result || {};
    return { ...prev, status: 'error', matches: [], method: 'rendered', notes: ['Could not open the page in a browser tab either'] };
  } finally {
    if (tab) chrome.tabs.remove(tab.id).catch(() => {});
  }
}

async function deepCheck() {
  const rows = deepCandidates();
  if (!rows.length || state.running || !ext) return;
  if (!(await ensurePermission())) return;
  let win;
  try {
    win = await chrome.windows.create({ url: 'about:blank', state: 'minimized' });
  } catch {
    return toast('Could not open the background window.');
  }
  for (const r of rows) r.state = 'pending';
  render();
  try {
    await runQueue(rows, DEEP_CONCURRENCY, (row) => deepCheckRow(row, win.id));
  } finally {
    chrome.windows.remove(win.id).catch(() => {});
  }
}

// ---------- rendering ----------

function counts() {
  const c = { all: state.rows.length, dofollow: 0, nofollow: 0, mixed: 0, notfound: 0, failed: 0, scanned: 0 };
  for (const r of state.rows) {
    if (r.state !== 'done') continue;
    const s = r.result.status;
    if (isFailed(s)) c.failed++;
    else c[s]++;
  }
  return c;
}

function matchesFilter(row) {
  const s = statusOf(row);
  if (state.filter !== 'all') {
    if (state.filter === 'failed' ? !isFailed(s) : s !== state.filter) return false;
  }
  if (!state.query) return true;
  const r = row.result;
  const hay = [row.url, row.target?.label, STATUS_LABEL[s], r?.notes?.join(' '), ...(r?.matches || []).flatMap((m) => [m.text, m.href, m.rel])]
    .join(' ')
    .toLowerCase();
  return hay.includes(state.query);
}

function renderCards() {
  const c = counts();
  const defs = [['all', 'All pages'], ['dofollow', 'Dofollow'], ['nofollow', 'Nofollow'], ['mixed', 'Mixed'], ['notfound', 'Link not found'], ['scanned', 'Scanned'], ['failed', 'Could not check']];
  const hasTarget = state.rows.some((r) => r.target);
  el.cards.innerHTML = defs
    .filter(([k]) => k === 'all' || c[k] > 0 || (hasTarget && ['dofollow', 'nofollow', 'notfound'].includes(k)))
    .map(([k, label]) => `<button class="stat${state.filter === k ? ' active' : ''}" data-f="${k}"><b>${c[k].toLocaleString()}</b><span>${label}</span></button>`)
    .join('');
}

function renderToolbar() {
  const failed = state.rows.filter((r) => r.state !== 'done' || isFailed(r.result.status)).length;
  el.retry.hidden = state.running || !failed;
  el.retry.textContent = `Retry failed (${failed})`;
  const deep = ext ? deepCandidates().length : 0;
  el.deep.hidden = state.running || !deep;
  el.deep.textContent = `Deep check (${deep})`;
  for (const b of [el.copy, el.csv, el.xlsx]) b.disabled = !state.rows.some((r) => r.state === 'done');
}

function rowCells(row, index) {
  const s = statusOf(row);
  const r = row.result;
  const page = `<a href="${esc(row.url)}" target="_blank" rel="noopener" title="${esc(r?.title || row.url)}">${esc(shortUrl(row.url))}</a>`;
  const badge = `<span class="badge ${s}">${STATUS_LABEL[s]}</span>`;
  let rel = '<span class="muted">–</span>';
  let anchor = rel;
  let href = rel;
  let notes = '';
  if (row.state === 'done') {
    const m = r.matches[0];
    if (m) {
      const more = r.matches.length > 1 ? `<span class="more-tag">+${r.matches.length - 1} more</span>` : '';
      const rels = [...new Set(r.matches.map((x) => relText(x, r.pageNofollow)))].join(', ');
      rel = `<span class="rel">${esc(rels)}</span>`;
      anchor = (m.text ? esc(m.text) : `<span class="muted">${m.image ? '(image link)' : '(no text)'}</span>`) + more;
      href = `<a href="${esc(m.href)}" target="_blank" rel="noopener" title="${esc(m.href)}">${esc(shortUrl(m.href))}</a>`;
    }
    const n = [...(r.notes || [])];
    if (s === 'scanned') n.unshift(`External links: ${r.extFollow} dofollow, ${r.extNofollow} nofollow`);
    notes = esc(n.join(' · '));
  }
  return (
    `<td class="c-n">${index}</td><td class="c-page">${page}</td><td class="c-status">${badge}</td>` +
    `<td class="c-rel">${rel}</td><td class="c-anchor">${anchor}</td><td class="c-href">${href}</td>` +
    `<td class="c-http">${r?.http ?? '<span class="muted">–</span>'}</td><td class="c-notes" title="${notes}">${notes}</td>`
  );
}

function detailHtml(row) {
  const r = row.result;
  if (!r) return '';
  const links = r.matches.length
    ? `<h4>${r.matches.length} link${r.matches.length === 1 ? '' : 's'} to ${esc(row.target?.label || '')}</h4><ul>` +
      r.matches
        .map((m) => `<li><span class="badge ${m.follow ? 'dofollow' : 'nofollow'}">${m.follow ? 'Dofollow' : 'Nofollow'}</span><span class="rel">${esc(m.rel ? `rel="${m.rel}"` : 'no rel')}</span><span title="${esc(m.text)}">${m.text ? esc(m.text) : `<span class="muted">${m.image ? '(image link)' : '(no text)'}</span>`}</span><a href="${esc(m.href)}" target="_blank" rel="noopener">${esc(m.href)}</a></li>`)
        .join('') +
      '</ul>'
    : '';
  const facts = [
    ['Target', row.target ? row.target.label : 'none (outbound link count only)'],
    ['Page title', r.title],
    ['Final URL', r.redirected ? r.finalUrl : ''],
    ['Robots', r.robots || (r.totalLinks != null ? 'no robots directives (index, follow)' : '')],
    ['Links on page', r.totalLinks != null ? `${r.totalLinks} total · external: ${r.extFollow} dofollow, ${r.extNofollow} nofollow` : ''],
    ['Checked with', r.method === 'rendered' ? 'Rendered page (browser tab)' : 'Background fetch (page HTML)'],
    ['Notes', (r.notes || []).join(' · ')],
  ].filter(([, v]) => v);
  return `<td colspan="8" class="detail">${links}<dl class="facts">${facts.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join('')}</dl></td>`;
}

let visible = [];
function renderTable() {
  visible = state.rows.filter(matchesFilter);
  const shown = visible.slice(0, state.limit);
  el.tbody.innerHTML = shown
    .map((row) => {
      const open = state.open.has(row.id);
      return `<tr class="row${open ? ' open' : ''}" data-id="${row.id}">${rowCells(row, row.id)}</tr>` + (open ? `<tr class="detail" data-detail="${row.id}">${detailHtml(row)}</tr>` : '');
    })
    .join('');
  el.empty.hidden = visible.length > 0;
  el.more.hidden = visible.length <= state.limit;
  el.more.textContent = `Show ${Math.min(PAGE_SIZE, visible.length - state.limit).toLocaleString()} more (${(visible.length - state.limit).toLocaleString()} hidden)`;
}

function render() {
  renderCards();
  renderToolbar();
  renderTable();
}

let frame = 0;
let fullTimer = 0;
/** Cheap in-place update while a run is in progress. */
function updateRow(row) {
  const tr = el.tbody.querySelector(`tr.row[data-id="${row.id}"]`);
  const filtered = state.filter !== 'all' || state.query;
  if (tr && !filtered) {
    tr.innerHTML = rowCells(row, row.id);
    const detail = el.tbody.querySelector(`tr[data-detail="${row.id}"]`);
    if (detail) detail.innerHTML = detailHtml(row);
  } else if (filtered && !fullTimer) {
    fullTimer = setTimeout(() => {
      fullTimer = 0;
      renderTable();
    }, 300);
  }
  if (!frame) {
    frame = requestAnimationFrame(() => {
      frame = 0;
      renderCards();
    });
  }
}

// ---------- export ----------

const COLUMNS = [
  ['Page URL', 50], ['Target', 24], ['Link type', 16], ['rel', 20], ['Anchor text', 34], ['Linked URL', 46],
  ['Links found', 12], ['HTTP', 8], ['Page noindex', 13], ['Page-level nofollow', 18], ['Robots directives', 30],
  ['Final URL (if redirected)', 40], ['External dofollow links', 20], ['External nofollow links', 20], ['Checked with', 16], ['Notes', 60],
];

function exportRows(rows) {
  return rows
    .filter((r) => r.state === 'done')
    .map((row) => {
      const r = row.result;
      const ms = r.matches || [];
      return {
        status: r.status,
        url: row.url,
        cells: [
          row.url,
          row.target ? row.target.label : '',
          STATUS_LABEL[r.status],
          [...new Set(ms.map((m) => relText(m, r.pageNofollow)))].join(', '),
          ms.map((m) => m.text || (m.image ? '(image link)' : '(no text)')).join(' | '),
          ms.map((m) => m.href).join(' | '),
          row.target && r.totalLinks != null ? ms.length : '',
          r.http ?? '',
          r.totalLinks != null ? (r.noindex ? 'Yes' : 'No') : '',
          r.totalLinks != null ? (r.pageNofollow ? 'Yes' : 'No') : '',
          r.robots || '',
          r.redirected ? r.finalUrl : '',
          r.extFollow ?? '',
          r.extNofollow ?? '',
          r.method === 'rendered' ? 'Rendered page' : 'Page HTML',
          (r.notes || []).join(' · '),
        ],
      };
    });
}

const exportScope = () => (state.filter !== 'all' || state.query ? visible : state.rows);

function toDelimited(sep) {
  const q = (v) => {
    const s = String(v ?? '');
    return sep === ',' ? (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s) : s.replace(/[\t\r\n]+/g, ' ');
  };
  const lines = [COLUMNS.map(([h]) => q(h)).join(sep)];
  for (const r of exportRows(exportScope())) lines.push(r.cells.map(q).join(sep));
  return lines.join('\r\n');
}

function exportXlsx() {
  const rows = exportRows(exportScope());
  const style = { dofollow: 'good', nofollow: 'bad', mixed: 'warn', notfound: 'warn', blocked: 'muted', error: 'muted' };
  const sheet = {
    name: 'Backlinks',
    columns: COLUMNS.map(([header, width]) => ({ header, width })),
    rows: rows.map((r) => r.cells.map((v, i) => (i === 0 ? { v, href: r.url } : i === 2 ? { v, style: style[r.status] } : v))),
  };
  const c = counts();
  const summary = {
    name: 'Summary',
    columns: [{ header: 'Result', width: 24 }, { header: 'Pages', width: 12 }],
    rows: [
      [{ v: 'Dofollow', style: 'good' }, c.dofollow], [{ v: 'Nofollow', style: 'bad' }, c.nofollow], [{ v: 'Mixed', style: 'warn' }, c.mixed],
      [{ v: 'Link not found', style: 'warn' }, c.notfound], ['Scanned (no target)', c.scanned], ['Could not check', c.failed], ['Total', c.all],
    ],
  };
  download(buildXlsx([sheet, summary]), `dofollow-nofollow-check_${stamp()}.xlsx`);
}

// ---------- events ----------

el.run.addEventListener('click', start);
el.stop.addEventListener('click', () => {
  state.stop = true;
  el.progressText.textContent = 'Stopping…';
});
el.retry.addEventListener('click', retryFailed);
el.deep.addEventListener('click', deepCheck);
el.urls.addEventListener('input', () => {
  updateInputHints();
  save();
});
el.target.addEventListener('input', () => {
  updateInputHints();
  save();
});
el.target.addEventListener('keydown', (e) => e.key === 'Enter' && start());
el.urls.addEventListener('keydown', (e) => e.key === 'Enter' && (e.ctrlKey || e.metaKey) && start());
el.file.addEventListener('change', () => {
  importFile(el.file.files[0]);
  el.file.value = '';
});
el.clear.addEventListener('click', () => {
  if (state.running) return toast('Stop the current check first.');
  el.urls.value = '';
  state.rows = [];
  state.open.clear();
  el.results.hidden = true;
  updateInputHints();
  save();
  el.urls.focus();
});
el.search.addEventListener('input', () => {
  state.query = el.search.value.trim().toLowerCase();
  state.limit = PAGE_SIZE;
  renderTable();
});
el.cards.addEventListener('click', (e) => {
  const b = e.target.closest('.stat');
  if (!b) return;
  state.filter = b.dataset.f;
  state.limit = PAGE_SIZE;
  renderCards();
  renderTable();
});
el.more.addEventListener('click', () => {
  state.limit += PAGE_SIZE;
  renderTable();
});
el.tbody.addEventListener('click', (e) => {
  if (e.target.closest('a')) return;
  const tr = e.target.closest('tr.row');
  if (!tr || getSelection().toString()) return;
  const id = Number(tr.dataset.id);
  const row = state.rows.find((r) => r.id === id);
  if (!row || row.state !== 'done') return;
  if (state.open.has(id)) {
    state.open.delete(id);
    tr.classList.remove('open');
    tr.nextElementSibling?.matches(`[data-detail="${id}"]`) && tr.nextElementSibling.remove();
  } else {
    state.open.add(id);
    tr.classList.add('open');
    tr.insertAdjacentHTML('afterend', `<tr class="detail" data-detail="${id}">${detailHtml(row)}</tr>`);
  }
});
el.copy.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(toDelimited('\t'));
    toast('Copied. Paste into Google Sheets or Excel.');
  } catch {
    toast('Copy failed. Use CSV or Excel export instead.');
  }
});
el.csv.addEventListener('click', () => download(new Blob(['﻿' + toDelimited(',')], { type: 'text/csv;charset=utf-8' }), `dofollow-nofollow-check_${stamp()}.csv`));
el.xlsx.addEventListener('click', exportXlsx);

let dragDepth = 0;
addEventListener('dragenter', (e) => {
  if (![...(e.dataTransfer?.types || [])].includes('Files')) return;
  dragDepth++;
  el.dropzone.hidden = false;
});
addEventListener('dragleave', () => {
  if (--dragDepth <= 0) {
    dragDepth = 0;
    el.dropzone.hidden = true;
  }
});
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  el.dropzone.hidden = true;
  importFile(e.dataTransfer?.files?.[0]);
});
addEventListener('beforeunload', (e) => {
  if (state.running) e.preventDefault();
});

// ---------- boot ----------

(async () => {
  const saved = await store.get();
  // The popup can hand over a target and URLs through the address (app.html#target=…).
  const hash = new URLSearchParams(location.hash.slice(1));
  if (saved) {
    el.target.value = saved.target || '';
    el.urls.value = saved.urls || '';
    state.rows = Array.isArray(saved.rows) ? saved.rows : [];
  }
  if (hash.get('url')) {
    const u = hash.get('url');
    if (!el.urls.value.split(/\r?\n/).some((l) => l.trim() === u)) el.urls.value = (el.urls.value.trim() ? el.urls.value.trim() + '\n' : '') + u;
    history.replaceState(null, '', location.pathname);
  }
  updateInputHints();
  if (state.rows.length) {
    el.results.hidden = false;
    render();
  }
  (el.target.value ? el.urls : el.target).focus();
})();
