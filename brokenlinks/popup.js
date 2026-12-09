// Popup: checks every link on the current tab. The links are read from the page as the user sees
// it (so links added by scripts count too), then each unique URL is checked from the browser.
// Results are kept for the browser session, so reopening the popup does not check again.

import { CAT, createChecker, extractLinks, isProblem, urlKey } from '../lib/links.js';
import { chainOf, startRedirectLog } from '../lib/redirect-log.js';
import '../lib/vefogix-usage.js'; // usage only (a check ran, how many) → Vefogix Studio

globalThis.VefogixUsage?.init?.('index-checker');

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (u) => String(u || '').replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
const ALL_URLS = { origins: ['<all_urls>'] };
const APP = chrome.runtime.getURL('brokenlinks/app.html');
const MAX_SHOWN = 400;

let tab = null;
let items = []; // [{ url, kind, text, result }]
let filter = null;
let query = '';
let running = false;

function message(text) {
  $('message').textContent = text;
  $('message').hidden = false;
  $('content').hidden = true;
  $('access').hidden = true;
}

const openApp = (hash) => chrome.tabs.create({ url: `${APP}${hash ? `#${hash}` : ''}` }).then(() => window.close());

const catOf = (i) => (!i.result ? 'busy' : i.result.cat === 'blocked' || i.result.cat === 'error' ? 'unverified' : i.result.cat);
const STATS = [
  ['broken', 'Broken'],
  ['soft', 'Soft 404'],
  ['redirect', 'Redirect'],
  ['unverified', 'Unverified'],
  ['ok', 'OK'],
];

function render() {
  const n = {};
  for (const i of items) n[catOf(i)] = (n[catOf(i)] || 0) + 1;
  $('stats').innerHTML = STATS.map(([k, label]) => `<button class="stat${n[k] ? '' : ' zero'}${filter === k ? ' on' : ''}" data-f="${k}" title="${esc(label)}"><b>${n[k] || 0}</b><span>${label}</span></button>`).join('');

  const order = (i) => (i.result ? CAT[i.result.cat]?.order ?? 9 : 8);
  const shown = items
    .filter((i) => (!filter ? true : catOf(i) === filter))
    .filter((i) => !query || `${i.url} ${i.text} ${i.result?.reason || ''}`.toLowerCase().includes(query))
    .sort((a, b) => order(a) - order(b));
  $('list').innerHTML = shown
    .slice(0, MAX_SHOWN)
    .map((i) => {
      const r = i.result;
      const cat = r ? (r.cat === 'blocked' || r.cat === 'error' ? 'unverified' : r.cat) : 'busy';
      return `<li class="${cat}"><span class="code">${r ? esc(r.dead ? 'DNS' : r.code || '—') : '…'}</span><a href="${esc(i.url)}" target="_blank" rel="noopener" title="${esc(i.url)}">${esc(short(i.url))}</a><span class="why" title="${esc(r?.reason || '')}">${esc(r ? r.reason : 'Checking…')}${r?.finalUrl && urlKey(r.finalUrl) !== urlKey(i.url) ? ` → ${esc(short(r.finalUrl))}` : ''}</span>${i.text ? `<span class="txt">${esc(i.text)}${i.count > 1 ? ` · ${i.count} times` : ''}</span>` : ''}</li>`;
    })
    .join('');
  $('empty').hidden = shown.length > 0;
  $('empty').textContent = running ? 'Checking…' : filter ? 'Nothing in this group.' : 'No links found on this page.';
  $('shown').textContent = `${shown.length} of ${items.length} URLs`;
  $('highlight').disabled = running || !items.length;
  $('again').disabled = running;

  const done = items.filter((i) => i.result).length;
  $('progress').hidden = !running;
  $('pText').textContent = `${done} / ${items.length}`;
  $('bar').style.width = `${(done / Math.max(1, items.length)) * 100}%`;
}

async function readPage() {
  const [r] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: () => ({ html: document.documentElement.outerHTML, url: location.href }),
  });
  return r?.result;
}

async function check(force = false) {
  const key = `bl:pop:${urlKey(tab.url)}`;
  if (!force) {
    const saved = (await chrome.storage.session.get(key).catch(() => ({})))[key];
    if (saved && Date.now() - saved.at < 30 * 60 * 1000) {
      items = saved.items;
      $('content').hidden = false;
      return render();
    }
  }
  let page;
  try {
    page = await readPage();
  } catch {
    return message('This page cannot be read (a browser or store page). Open a website, or use the Bulk checker.');
  }
  const data = extractLinks(page.html, page.url);
  const byUrl = new Map();
  for (const l of data.links) {
    if (l.self || l.kind === 'anchor') continue;
    const k = urlKey(l.url);
    const cur = byUrl.get(k);
    if (cur) cur.count += l.n || 1;
    else byUrl.set(k, { url: l.url, kind: l.kind, text: l.text || '', count: l.n || 1, result: null });
  }
  items = [...byUrl.values()];
  running = true;
  filter = null;
  $('content').hidden = false;
  render();
  globalThis.VefogixUsage?.track?.('broken-popup', items.length);

  const checker = createChecker({ concurrency: 16, perHost: 4, timeout: 15000, deadDomains: true, chainOf });
  let timer = 0;
  const later = () => (timer ||= setTimeout(() => ((timer = 0), render()), 200));
  await Promise.all(
    items.map(async (i) => {
      i.result = (await checker.check(i.url, i.kind)) || { cat: 'error', reason: 'Not checked' };
      later();
    })
  );
  running = false;
  const bad = items.filter((i) => isProblem(i.result.cat)).length;
  if (bad) filter = items.some((i) => i.result.cat === 'broken') ? 'broken' : 'soft';
  render();
  chrome.storage.session.set({ [key]: { at: Date.now(), items } }).catch(() => {});
}

/** Outline links on the page itself: red broken, orange soft 404 / redirect, green OK. */
async function highlight() {
  const map = {};
  for (const i of items) if (i.result) map[urlKey(i.url)] = { cat: i.result.cat, why: `${i.result.code || ''} ${i.result.reason}`.trim() };
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [map],
    func: (map) => {
      const key = (u) => {
        try {
          // Same as urlKey() in lib/links.js.
          const x = new URL(u, location.href);
          return `${x.protocol}//${x.hostname.toLowerCase().replace(/^www\d{0,3}\./, '')}${x.port ? `:${x.port}` : ''}${x.pathname.replace(/\/+$/, '') || '/'}${x.search}`.toLowerCase();
        } catch {
          return '';
        }
      };
      const COLORS = { broken: '#dc2626', soft: '#ea580c', redirect: '#d97706', ok: '#16a34a', blocked: '#64748b', error: '#64748b' };
      const counts = {};
      document.getElementById('__vs_bl_panel')?.remove();
      for (const el of document.querySelectorAll('[data-vs-bl]')) {
        el.style.outline = '';
        el.removeAttribute('data-vs-bl');
      }
      const lookup = (u) => map[key(u)] || null;
      for (const el of document.querySelectorAll('a[href], img[src], area[href]')) {
        const hit = lookup(el.getAttribute('href') || el.currentSrc || el.getAttribute('src'));
        if (!hit) continue;
        el.dataset.vsBl = hit.cat;
        el.style.outline = `2px ${hit.cat === 'ok' ? 'dotted' : 'solid'} ${COLORS[hit.cat] || '#64748b'}`;
        el.style.outlineOffset = '1px';
        if (hit.cat !== 'ok') el.title = `${hit.why}${el.title ? ` · ${el.title}` : ''}`;
        counts[hit.cat] = (counts[hit.cat] || 0) + 1;
      }
      const panel = document.createElement('div');
      panel.id = '__vs_bl_panel';
      panel.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483647;background:#111827;color:#fff;font:600 12px/1.5 system-ui,sans-serif;padding:10px 12px;border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.35);display:flex;gap:10px;align-items:center';
      const chip = (c, label) => `<span style="display:inline-flex;align-items:center;gap:5px"><i style="width:10px;height:10px;border-radius:3px;background:${COLORS[c]}"></i>${counts[c] || 0} ${label}</span>`;
      panel.innerHTML = `${chip('broken', 'broken')}${chip('soft', 'soft 404')}${chip('redirect', 'redirect')}${chip('ok', 'ok')}<button style="all:unset;cursor:pointer;margin-left:4px;opacity:.7" title="Remove">✕</button>`;
      panel.querySelector('button').onclick = () => {
        panel.remove();
        for (const el of document.querySelectorAll('[data-vs-bl]')) {
          el.style.outline = '';
          el.removeAttribute('data-vs-bl');
        }
      };
      document.body.appendChild(panel);
      document.querySelector('[data-vs-bl="broken"],[data-vs-bl="soft"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    },
  });
  window.close();
}

function bind() {
  $('bulk').addEventListener('click', () => openApp(''));
  $('crawl').addEventListener('click', () => openApp(`mode=crawl&input=${encodeURIComponent(new URL(tab.url).origin)}&run=1`));
  $('full').addEventListener('click', () => openApp(`mode=pages&input=${encodeURIComponent(tab.url)}&run=1`));
  $('again').addEventListener('click', () => check(true));
  $('highlight').addEventListener('click', highlight);
  $('stats').addEventListener('click', (e) => {
    const b = e.target.closest('.stat');
    if (!b) return;
    filter = filter === b.dataset.f ? null : b.dataset.f;
    render();
  });
  $('search').addEventListener('input', () => {
    query = $('search').value.trim().toLowerCase();
    render();
  });
  $('copy').addEventListener('click', async () => {
    const rows = [['Status', 'HTTP', 'URL', 'Problem / result', 'Anchor text']];
    for (const i of items) if (!filter || catOf(i) === filter) rows.push([i.result ? CAT[i.result.cat]?.label : '', i.result?.code ?? '', i.url, i.result?.reason || '', i.text]);
    await navigator.clipboard.writeText(rows.map((r) => r.map((v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n'));
    $('copy').textContent = 'Copied';
    setTimeout(() => ($('copy').textContent = 'Copy'), 1500);
  });
  $('allow').addEventListener('click', async () => {
    const ok = await chrome.permissions.request(ALL_URLS).catch(() => false);
    if (!ok) return;
    $('access').hidden = true;
    startRedirectLog();
    check();
  });
}

(async () => {
  bind();
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !/^https?:/i.test(tab.url || '')) return message('Open a website tab to check the links on it. To crawl a whole site or check a list of URLs, use the Bulk checker.');
  $('host').textContent = short(tab.url);
  if (!(await chrome.permissions.contains(ALL_URLS))) {
    $('access').hidden = false;
    return;
  }
  startRedirectLog();
  check();
})();
