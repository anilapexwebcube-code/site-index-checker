import { BIG_BATCH, ENGINES, MAX_ITEMS, parseList, tabTarget, withDefaults } from '../lib/parse.js';
import { buildXlsx, download, stamp } from '../lib/xlsx.js';
import '../lib/vefogix-usage.js';   // usage only → Vefogix Studio

globalThis.VefogixUsage.init('index-checker');
globalThis.VefogixUsage.track('open');

const $ = (id) => document.getElementById(id);
const STALE_MS = 20000;
const PREVIEW_ROWS = 100;

const STATUS = {
  queued: { group: 'pending', label: 'Queued', sub: 'Waiting to open' },
  opening: { group: 'pending', label: 'Opening', sub: 'Opening tab…' },
  loading: { group: 'pending', label: 'Checking', sub: 'Reading results…' },
  indexed: { group: 'indexed', label: 'Indexed' },
  none: { group: 'none', label: 'Not indexed', sub: 'No results for this site' },
  blocked: { group: 'review', label: 'Captcha', sub: 'Solve the captcha in the tab' },
  unknown: { group: 'review', label: 'Check tab', sub: 'Open the tab to see results' },
  error: { group: 'review', label: 'Failed', sub: "The tab couldn't be opened" },
  stopped: { group: 'idle', label: 'Not opened', sub: 'Stopped before opening' },
};

const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'indexed', label: 'Indexed' },
  { key: 'none', label: 'Not indexed' },
  { key: 'review', label: 'Review' },
];

let settings = withDefaults();
let results = { items: [], running: false, notice: null, progress: null };
const BUSTER_URL = 'https://chromewebstore.google.com/detail/buster-captcha-solver-for/mpbjkejclgfgadiemmefgebjfooflfhl';
let parsed = { items: [], invalid: [], dupes: 0 };
let windowId;
let tabs = [];
let filter = 'all';
const rows = new Map();

// ---------- helpers ----------

function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 2200);
}

/** Sends a command to the service worker. Resolves to null (after a toast) on failure. */
async function send(msg) {
  try {
    const res = await chrome.runtime.sendMessage(msg);
    if (!res?.ok) throw new Error(res?.error || 'No response');
    return res.result ?? 0;
  } catch (e) {
    toast(`Something went wrong: ${e.message}`);
    return null;
  }
}

const plural = (n, word, many = `${word}s`) => `${n.toLocaleString()} ${n === 1 ? word : many}`;

function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else node.setAttribute(k, v);
  }
  node.append(...children.filter((c) => c != null));
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

const queryNode = (target) => [h('span', { class: 'op', text: 'site:' }), target];

/** Two-step button: first click arms it, second click within a few seconds confirms. */
function armed(btn, onArm, onDisarm) {
  if (btn.dataset.armed) return true;
  btn.dataset.armed = '1';
  btn.classList.add('confirm');
  onArm();
  clearTimeout(btn.armTimer);
  btn.armTimer = setTimeout(() => disarm(btn, onDisarm), 4000);
  return false;
}

function disarm(btn, onDisarm) {
  clearTimeout(btn.armTimer);
  delete btn.dataset.armed;
  btn.classList.remove('confirm');
  onDisarm?.();
}

// ---------- views ----------

function showView(name) {
  for (const b of document.querySelectorAll('.tabs button')) b.setAttribute('aria-selected', String(b.dataset.view === name));
  $('view-check').hidden = name !== 'check';
  $('view-results').hidden = name !== 'results';
  $('foot-check').hidden = name !== 'check';
  $('foot-results').hidden = name !== 'results';
  if (name === 'check') $('input').focus();
}

// ---------- settings ----------

function renderSettings() {
  for (const seg of document.querySelectorAll('.seg')) {
    for (const b of seg.querySelectorAll('button')) {
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(String(settings[seg.dataset.key]) === b.dataset.v));
    }
  }
  for (const sw of document.querySelectorAll('.switch')) sw.checked = !!settings[sw.dataset.key];

  const parts = [ENGINES[settings.engine].name];
  if (settings.stripWww) parts.push('no www');
  if (settings.domainOnly) parts.push('root only');
  parts.push(settings.delay ? `${settings.delay / 1000}s delay` : 'no delay');
  if (settings.newWindow) parts.push('new window');
  else if (settings.group) parts.push('grouped');
  if (settings.buster && settings.engine === 'google') parts.push('Buster');
  $('optSummary').textContent = parts.join(' · ');
}

async function saveSetting(key, value) {
  settings = withDefaults({ ...settings, [key]: value });
  renderSettings();
  renderInput();
  renderQuick();
  await chrome.storage.local.set({ settings });
}

// ---------- input & preview ----------

function renderInput() {
  const text = $('input').value;
  parsed = parseList(text, settings);
  const { items, invalid, dupes } = parsed;
  const n = items.length;

  $('clearInput').hidden = !text.trim();

  const meta = $('meta');
  meta.replaceChildren();
  if (!text.trim()) {
    meta.append(h('span', { class: 'muted' }, 'Paste a list. ', h('code', { text: 'site:' }), ' is added for you.'));
  } else {
    meta.append(h('span', { class: `chip ${n ? 'ok' : 'dim'}`, text: `${plural(n, 'site')} ready` }));
    if (dupes) meta.append(h('span', { class: 'chip dim', text: `${plural(dupes, 'duplicate')} removed` }));
    if (invalid.length) meta.append(h('span', { class: 'chip bad', text: `${plural(invalid.length, 'invalid entry', 'invalid entries')} skipped` }));
    if (n > MAX_ITEMS) meta.append(h('span', { class: 'chip warn', text: `First ${MAX_ITEMS} will open` }));
  }

  const preview = $('preview');
  preview.replaceChildren();
  preview.hidden = !(n || invalid.length);
  let shown = 0;
  for (const bad of invalid) {
    if (shown++ >= PREVIEW_ROWS) break;
    preview.append(
      h('li', { class: 'bad', title: 'Not a valid domain or URL' }, h('span', { class: 'n', text: '✕' }), h('span', { class: 'q', text: bad }), h('span', { class: 'tag', text: 'invalid' }))
    );
  }
  items.forEach((target, i) => {
    if (shown++ >= PREVIEW_ROWS) return;
    preview.append(h('li', { title: `site:${target}` }, h('span', { class: 'n', text: String(i + 1) }), h('span', { class: 'q' }, ...queryNode(target))));
  });
  const hiddenCount = invalid.length + n - PREVIEW_ROWS;
  if (hiddenCount > 0) preview.append(h('li', { class: 'more', text: `+ ${hiddenCount.toLocaleString()} more` }));

  const btn = $('openBtn');
  disarm(btn);
  btn.disabled = !n;
  $('openLabel').textContent = n ? `Open ${plural(Math.min(n, MAX_ITEMS), 'tab')}` : 'Open tabs';
}

async function openTabs() {
  const btn = $('openBtn');
  const targets = parsed.items.slice(0, MAX_ITEMS);
  if (!targets.length) return;
  if (targets.length > BIG_BATCH) {
    const go = armed(btn, () => ($('openLabel').textContent = `Open all ${targets.length} tabs? Click again`), () => renderInput());
    if (!go) return;
  }
  disarm(btn);
  btn.disabled = true;
  try {
    const n = await send({ type: 'open', targets, windowId });
    if (n == null) return;
    toast(`Opening ${plural(n, 'tab')}…`);
    filter = 'all';
    showView('results');
  } finally {
    renderInput();
  }
}

// ---------- quick actions ----------

function uniqueTargets(list) {
  return [...new Set(list.map((t) => tabTarget(t.url || t.pendingUrl, settings)).filter(Boolean))];
}

function renderQuick() {
  const selected = uniqueTargets(tabs.filter((t) => t.highlighted));
  const all = uniqueTargets(tabs.filter((t) => !t.pinned));

  const thisBtn = $('thisTab');
  thisBtn.disabled = !selected.length;
  if (selected.length > 1) {
    $('thisTabLabel').textContent = `${selected.length} selected tabs`;
    $('thisTabHint').textContent = 'Reload as site: search';
  } else {
    $('thisTabLabel').textContent = 'This tab';
    $('thisTabHint').textContent = selected.length ? `site:${selected[0]}` : 'Not a website';
  }
  thisBtn.title = selected.length ? `Reload as: ${selected.map((t) => `site:${t}`).join(', ')}` : 'This page cannot be checked';

  const allBtn = $('allTabs');
  if (allBtn.dataset.armed) return;
  allBtn.disabled = !all.length;
  allBtn.dataset.count = String(all.length);
  $('allTabsLabel').textContent = 'All tabs';
  $('allTabsHint').textContent = all.length ? `${plural(all.length, 'site')} in this window` : 'No websites open';
  allBtn.title = 'Reload every website tab in this window as a site: search (pinned tabs are skipped)';
}

async function convert(scope) {
  const n = await send({ type: 'convert', scope, windowId });
  if (n == null) return;
  if (!n) {
    toast('Nothing to check on this page');
    return;
  }
  toast(`Checking ${plural(n, 'tab')}…`);
  filter = 'all';
  showView('results');
  await loadTabs();
}

async function loadTabs() {
  tabs = await chrome.tabs.query({ windowId });
  renderQuick();
}

function reloadTabsSoon() {
  clearTimeout(reloadTabsSoon.timer);
  reloadTabsSoon.timer = setTimeout(loadTabs, 150);
}

// ---------- results ----------

function display(it) {
  const stale = it.state === 'loading' && Date.now() - (it.at || 0) > STALE_MS;
  const key = stale ? 'unknown' : STATUS[it.state] ? it.state : 'unknown';
  const st = STATUS[key];
  let sub = st.sub;
  if (key === 'indexed') {
    sub = it.total
      ? `About ${plural(it.total, 'result')}`
      : it.count
        ? `${it.count}${it.more ? '+' : ''} ${it.count === 1 && !it.more ? 'result' : 'results'} on page 1`
        : 'Results found';
  }
  const closed = it.tabId == null && !['queued', 'opening', 'stopped', 'error'].includes(key);
  const engine = ENGINES[it.engine]?.name || 'Google';
  return { ...st, sub: `${engine} · ${sub}${closed ? ' · tab closed' : ''}` };
}

function makeRow(id) {
  const li = h(
    'li',
    { class: 'res', 'data-id': id, tabindex: '0' },
    h('span', { class: 'dot' }),
    h('div', { class: 'res-main' }, h('span', { class: 'res-q' }), h('span', { class: 'res-sub' })),
    h(
      'div',
      { class: 'res-actions' },
      h('button', { type: 'button', class: 'icon-btn', 'data-act': 'recheck', title: 'Check again', 'aria-label': 'Check again' }, icon('redo'))
    ),
    h('span', { class: 'badge' })
  );
  return li;
}

function fillRow(li, it, d) {
  li.className = `res s-${d.group}`;
  li.title = `site:${it.target}\nClick to ${it.tabId != null ? 'open the tab' : 'open it again'}`;
  const q = li.querySelector('.res-q');
  if (q.dataset.target !== it.target) {
    q.dataset.target = it.target;
    q.replaceChildren(...queryNode(it.target));
  }
  li.querySelector('.res-sub').textContent = d.sub;
  li.querySelector('.badge').textContent = d.label;
}

function renderResults() {
  const list = results.items.map((it) => ({ it, d: display(it) }));
  const counts = { all: list.length, indexed: 0, none: 0, review: 0, pending: 0, idle: 0 };
  for (const { d } of list) counts[d.group]++;

  const pill = $('resCount');
  pill.hidden = !list.length;
  pill.textContent = String(list.length);

  if (filter !== 'all' && !counts[filter]) filter = 'all';

  // filters
  const bar = $('filters');
  bar.replaceChildren();
  bar.hidden = !list.length;
  for (const f of FILTERS) {
    if (f.key !== 'all' && !counts[f.key]) continue;
    bar.append(
      h(
        'button',
        { type: 'button', role: 'tab', 'data-filter': f.key, 'aria-selected': String(filter === f.key) },
        f.key === 'all' ? null : h('span', { class: `dot s-${f.key}` }),
        `${f.label} `,
        h('b', { text: counts[f.key].toLocaleString() })
      )
    );
  }

  // rows (keyed, so existing rows don't flicker or re-animate)
  const visible = list.filter(({ d }) => filter === 'all' || d.group === filter);
  const ul = $('results');
  const keep = new Set();
  let prev = null;
  for (const { it, d } of visible) {
    let li = rows.get(it.id);
    if (!li) rows.set(it.id, (li = makeRow(it.id)));
    fillRow(li, it, d);
    keep.add(it.id);
    const ref = prev ? prev.nextSibling : ul.firstChild;
    if (li !== ref) ul.insertBefore(li, ref);
    prev = li;
  }
  for (const [id, li] of rows) {
    if (!keep.has(id)) {
      li.remove();
      rows.delete(id);
    }
  }
  $('empty').hidden = list.length > 0;

  renderBanner(counts);

  // footer
  const withTabs = visible.filter(({ it }) => it.tabId != null).length;
  $('closeLabel').textContent = withTabs ? `Close ${withTabs.toLocaleString()}` : 'Close';
  $('closeBtn').title = withTabs ? `Close ${plural(withTabs, 'result tab')}` : 'No open result tabs';
  $('excelBtn').disabled = !visible.length;
  $('closeBtn').disabled = !withTabs;
  $('copyBtn').disabled = !visible.length;
  $('clearBtn').disabled = !list.length;
}

function renderBanner(counts) {
  const banner = $('banner');
  banner.replaceChildren();
  banner.className = 'banner';
  banner.hidden = true;

  if (results.notice === 'blocked') {
    const blocked = results.items.find((i) => i.state === 'blocked');
    const c = blocked?.captcha || {};
    // what Buster is doing about it (Options → Auto-solve Google's captcha)
    const text =
      c.state === 'solving' ? `Buster is solving it (try ${c.tries} of 2) - the queue goes on by itself.`
      : c.state === 'solved' ? 'Buster solved it - going on…'
      : c.state === 'manual' ? 'Buster couldn’t solve it in 2 tries. Solve it in the tab, then resume.'
      : c.state === 'nobuster' ? 'Queue paused. Solve it in the tab, then resume - or add Buster to solve captchas by itself.'
      : 'Queue paused. Solve it in the tab, then resume.';
    banner.classList.add('warn');
    banner.append(
      icon('warn'),
      h('div', { class: 'b-text' }, h('b', { text: 'Google is asking for a captcha' }), h('span', { text }))
    );
    if (c.state === 'nobuster') banner.append(h('button', { type: 'button', class: 'btn-sm', 'data-act': 'get-buster', text: 'Get Buster' }));
    if (blocked) banner.append(h('button', { type: 'button', class: 'btn-sm', 'data-act': 'focus', 'data-id': blocked.id, text: 'Open' }));
    if (counts.idle) banner.append(h('button', { type: 'button', class: 'btn-sm accent', 'data-act': 'resume', text: 'Resume' }));
    banner.hidden = false;
    return;
  }

  if (results.running) {
    const p = results.progress || { done: 0, total: 0 };
    const total = Math.max(p.total, p.done, 1);
    const done = Math.min(p.done, total);
    const bar = h('div', { class: 'bar' }, h('i'));
    bar.firstChild.style.width = `${Math.round((done / total) * 100)}%`;
    banner.append(
      h('div', { class: 'b-text' }, h('b', { text: `Opening tabs · ${done} of ${total}` }), bar),
      h('button', { type: 'button', class: 'btn-sm', 'data-act': 'stop', text: 'Stop' })
    );
    banner.hidden = false;
    return;
  }

  if (counts.idle) {
    banner.append(
      h('div', { class: 'b-text' }, h('b', { text: `${plural(counts.idle, 'tab')} not opened yet` }), h('span', { class: 'muted', text: 'The queue was stopped.' })),
      h('button', { type: 'button', class: 'btn-sm accent', 'data-act': 'resume', text: 'Resume' })
    );
    banner.hidden = false;
  }
}

function visibleItems() {
  return results.items.filter((it) => filter === 'all' || display(it).group === filter);
}

async function copyResults() {
  const items = visibleItems();
  const lines = [['Site', 'Status', 'Results', 'Engine'].join('\t')];
  for (const it of items) {
    const d = display(it);
    const n = it.state === 'indexed' ? (it.total ?? (it.count != null ? `${it.count}${it.more ? '+' : ''}` : '')) : it.state === 'none' ? 0 : '';
    lines.push([it.target, d.label, n, ENGINES[it.engine]?.name || ''].join('\t'));
  }
  const text = lines.join('\n');
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = h('textarea');
    ta.value = text;
    document.body.append(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  }
  toast(`Copied ${plural(items.length, 'row')}. Paste into Excel or Sheets`);
}

function exportExcel() {
  const items = visibleItems();
  if (!items.length) return;
  globalThis.VefogixUsage.track('export-xlsx', items.length);
  const style = { indexed: 'good', none: 'bad', blocked: 'warn', unknown: 'warn', error: 'bad' };
  const rows = items.map((it) => {
    const d = display(it);
    const results = it.state === 'indexed' ? (it.total ?? (it.count != null ? (it.more ? `${it.count}+` : it.count) : '')) : it.state === 'none' ? 0 : '';
    return [
      { v: it.target, href: `https://${it.target}` },
      { v: d.label, style: style[it.state] },
      results,
      ENGINES[it.engine]?.name || '',
      { v: `site:${it.target}`, href: ENGINES[it.engine]?.url(`site:${it.target}`) },
      it.at ? new Date(it.at).toLocaleString() : '',
    ];
  });
  const blob = buildXlsx([
    {
      name: 'Index check',
      columns: [
        { header: 'Site', width: 36 },
        { header: 'Status', width: 14 },
        { header: 'Indexed results', width: 16 },
        { header: 'Engine', width: 10 },
        { header: 'Search', width: 40 },
        { header: 'Checked at', width: 20 },
      ],
      rows,
    },
  ]);
  download(blob, `index-check_${stamp()}.xlsx`);
  toast(`Saved ${plural(items.length, 'row')} to Excel`);
}

/** Hands sites to the audit dashboard and closes the popup. */
async function openDashboard(hosts = [], run = false) {
  if ((await send({ type: 'open-dashboard', hosts, run })) != null) window.close();
}

// ---------- events ----------

function bind() {
  for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => showView(b.dataset.view));

  const input = $('input');
  input.addEventListener('input', () => {
    renderInput();
    clearTimeout(bind.saveTimer);
    bind.saveTimer = setTimeout(() => chrome.storage.local.set({ draft: input.value }), 250);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      openTabs();
    }
  });
  $('clearInput').addEventListener('click', () => {
    input.value = '';
    renderInput();
    chrome.storage.local.set({ draft: '' });
    input.focus();
  });
  $('openBtn').addEventListener('click', openTabs);

  for (const seg of document.querySelectorAll('.seg')) {
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const v = seg.dataset.key === 'delay' ? Number(b.dataset.v) : b.dataset.v;
      saveSetting(seg.dataset.key, v);
    });
  }
  for (const sw of document.querySelectorAll('.switch')) sw.addEventListener('change', () => saveSetting(sw.dataset.key, sw.checked));
  $('options').addEventListener('toggle', (e) => chrome.storage.local.set({ optionsOpen: e.target.open }));

  $('thisTab').addEventListener('click', () => convert('selected'));
  $('allTabs').addEventListener('click', () => {
    const btn = $('allTabs');
    const n = Number(btn.dataset.count || 0);
    if (n > 1) {
      const go = armed(
        btn,
        () => {
          $('allTabsLabel').textContent = `Reload ${n} tabs?`;
          $('allTabsHint').textContent = 'Click again to confirm';
        },
        renderQuick
      );
      if (!go) return;
    }
    disarm(btn, renderQuick);
    convert('all');
  });

  $('filters').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-filter]');
    if (!b) return;
    filter = b.dataset.filter;
    renderResults();
  });

  $('results').addEventListener('click', (e) => {
    const li = e.target.closest('.res');
    if (!li) return;
    const act = e.target.closest('[data-act]')?.dataset.act;
    send({ type: act === 'recheck' ? 'recheck' : 'focus', id: li.dataset.id });
  });
  $('results').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.matches('.res')) send({ type: 'focus', id: e.target.dataset.id });
  });

  $('banner').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'focus') send({ type: 'focus', id: b.dataset.id });
    else if (b.dataset.act === 'get-buster') chrome.tabs.create({ url: BUSTER_URL });
    else send({ type: b.dataset.act });
  });

  $('copyBtn').addEventListener('click', copyResults);
  $('excelBtn').addEventListener('click', exportExcel);
  $('dashBtn').addEventListener('click', () => openDashboard());
  $('auditBtn').addEventListener('click', () => {
    const { items } = parseList($('input').value, { stripWww: false, domainOnly: true });
    openDashboard(items.map((t) => t.replace(/^\*\./, '')).slice(0, 5000), true);
  });
  $('closeBtn').addEventListener('click', async () => {
    const n = await send({ type: 'close-tabs', ids: visibleItems().map((i) => i.id) });
    if (n == null) return;
    toast(`Closed ${plural(n, 'tab')}`);
    loadTabs();
  });
  $('clearBtn').addEventListener('click', async () => {
    if ((await send({ type: 'clear' })) == null) return;
    filter = 'all';
    toast('Results cleared');
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes.results) {
      results = { items: [], ...changes.results.newValue };
      renderResults();
    }
  });
  chrome.tabs.onUpdated.addListener((_, info) => info.url && reloadTabsSoon());
  chrome.tabs.onHighlighted.addListener(reloadTabsSoon);
  chrome.tabs.onCreated.addListener(reloadTabsSoon);
  chrome.tabs.onRemoved.addListener(reloadTabsSoon);

  // Turn long-running "Checking" rows into "Check tab" without waiting for a change.
  setInterval(() => {
    if (results.items.some((i) => i.state === 'loading')) renderResults();
  }, 3000);
}

// ---------- start ----------

async function init() {
  const [local, session, win] = await Promise.all([
    chrome.storage.local.get(['settings', 'draft', 'optionsOpen']),
    chrome.storage.session.get('results'),
    chrome.windows.getCurrent(),
  ]);
  settings = withDefaults(local.settings);
  results = { items: [], ...session.results };
  windowId = win.id;

  if (!$('input').value) $('input').value = local.draft || ''; // never clobber text typed during start-up
  $('options').open = !!local.optionsOpen;

  bind();
  renderSettings();
  renderInput();
  renderResults();
  await loadTabs();
  showView(results.running || results.notice ? 'results' : 'check');
}

init();
