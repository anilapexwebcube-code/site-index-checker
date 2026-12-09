// Popup with three checks: the open tab, a pasted URL list and a whole-domain crawl.
// The check itself runs in the service worker (lib/bl-job.js), so closing the popup does not stop
// it; this page only starts it and draws `bl:job` from chrome.storage.session.

import { extractLinks, normalizeInput, urlKey } from '../lib/links.js';
import { FULL_KEY, JOB_KEY, rowsFromFull } from '../lib/bl-job.js';
import { buildXlsx, download, stamp } from '../lib/xlsx.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (u) => String(u || '').replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
const fmt = (n) => Number(n || 0).toLocaleString();
const ALL_URLS = { origins: ['<all_urls>'] };
const APP = chrome.runtime.getURL('brokenlinks/app.html');
const PREFS = 'bl:popup';
const MORE_STEP = 200; // rows drawn at a time; "Show more" draws the next ones
let limit = MORE_STEP;
const KIND_LABEL = { page: 'This page', urls: 'Check URLs', crawl: 'Crawl domain' };

let tab = null;
let job = null;
let prefs = { kind: 'page', urls: '', domain: '', maxPages: 500, suggest: true, indexCheck: true };
let filter = null;
let query = '';
let hasAccess = false;

const send = (msg) => chrome.runtime.sendMessage(msg).then((r) => r?.result);
const savePrefs = () => chrome.storage.local.set({ [PREFS]: prefs }).catch(() => {});

let toastTimer = 0;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').hidden = true), 2200);
}

// One URL per line (or space separated). Not split on commas: a URL may contain one.
const parseUrls = () => {
  const seen = new Set();
  const out = [];
  for (const part of prefs.urls.split(/\s+/)) {
    const url = normalizeInput(part);
    if (!url || seen.has(urlKey(url))) continue;
    seen.add(urlKey(url));
    out.push(url);
  }
  return out;
};

// ---------- drawing ----------

const STATS = [
  ['broken', 'Broken'],
  ['soft', 'Soft 404'],
  ['suggested', 'Suggested'],
  ['redirect', 'Redirect'],
  ['unverified', 'Unverified'],
  ['ok', 'OK'],
];

const fmtDay = (t) => (t ? new Date(t).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '');
const INDEX_TEXT = { indexed: 'Indexed', none: 'Not indexed', unknown: 'Index unknown', blocked: 'Index unknown', unchecked: '' };

function suggestionHtml(it) {
  if (!it.blog) return '';
  const s = it.suggestion;
  if (s) {
    const meta = [fmtDay(s.date), INDEX_TEXT[s.index], s.why.split(' · ').slice(1).join(' · ')].filter(Boolean).join(' · ');
    return `<div class="sug"><span class="lbl">New post to link instead</span><a href="${esc(s.url)}" target="_blank" rel="noopener" title="${esc(s.url)}">${esc(s.title || short(s.url))}</a><span class="meta" title="${esc(s.url)}">${esc(meta)}</span><button class="cp" data-copy="${esc(s.url)}" title="Copy this URL"><svg><use href="#i-copy"/></svg>Copy</button></div>`;
  }
  if (it.suggestNote) return `<div class="sug none"><span class="lbl">No suggestion</span><span class="meta">${esc(it.suggestNote)}</span></div>`;
  if (job?.running && job.options?.suggest) return `<div class="sug wait none"><span class="meta">Looking for a newer post after the check…</span></div>`;
  return '';
}

function render() {
  const kinds = ['page', 'urls', 'crawl'];
  $('ink').style.transform = `translateX(${kinds.indexOf(prefs.kind) * 100}%)`;
  const n0 = parseUrls().length;
  $('urlCount').textContent = n0 ? `${fmt(n0)} URL${n0 === 1 ? '' : 's'}` : '';
  for (const b of $('tabs').querySelectorAll('button')) {
    b.setAttribute('aria-selected', String(b.dataset.kind === prefs.kind));
    b.classList.toggle('busy', !!job?.running && job.kind === b.dataset.kind);
  }
  for (const p of document.querySelectorAll('.pane')) p.classList.toggle('on', p.dataset.pane === prefs.kind);
  for (const b of $('pages').children) b.classList.toggle('on', Number(b.dataset.v) === prefs.maxPages);
  $('optSuggest').checked = prefs.suggest;
  $('optIndex').checked = prefs.indexCheck;
  $('optIndex').disabled = !prefs.suggest;

  const running = !!job?.running;
  const mine = job && job.kind === prefs.kind;
  $('start').hidden = running && mine;
  $('stop').hidden = !(running && mine);
  // While its check runs, the inputs step aside so the results get the room.
  $('panel').classList.toggle('compact', running && mine);
  $('start').disabled = !hasAccess;
  $('startText').textContent = running && !mine ? `Stop "${KIND_LABEL[job.kind]}" and check` : { page: 'Check this page', urls: 'Check URLs', crawl: 'Start crawl' }[prefs.kind];

  $('results').hidden = !mine;
  if (!mine) return;

  // progress
  const p = job.progress || {};
  $('progress').hidden = !running;
  if (running) {
    let pct;
    let title;
    let text;
    if (job.phase === 'suggesting') {
      title = 'Finding newer posts';
      text = `${fmt(p.sites)} / ${fmt(p.sitesTotal)} sites`;
      pct = (p.sites / Math.max(1, p.sitesTotal)) * 100;
    } else if (job.kind === 'crawl') {
      title = `Crawling · ${fmt(p.pages)} / ${fmt(p.pagesTotal)} pages`;
      text = `${fmt(p.done)} / ${fmt(p.total)} URLs`;
      pct = ((p.pages / Math.max(1, p.pagesTotal)) * 0.5 + (p.done / Math.max(1, p.total)) * 0.5) * 100;
    } else {
      title = 'Checking links';
      text = `${fmt(p.done)} / ${fmt(p.total)}`;
      pct = (p.done / Math.max(1, p.total)) * 100;
    }
    $('pTitle').textContent = title;
    $('pText').textContent = text;
    $('bar').style.width = `${Math.min(100, pct)}%`;
    $('pLog').textContent = job.log || '';
  }
  $('captcha').hidden = !job.captcha;

  // stats
  const c = job.counts || {};
  const items = job.items || [];
  const suggested = items.filter((i) => i.suggestion).length;
  const n = { ...c, suggested };
  $('stats').innerHTML = STATS.map(([k, label]) => `<button class="stat${n[k] ? '' : ' zero'}${filter === k ? ' on' : ''}" data-f="${k}"><b>${fmt(n[k])}</b><span>${label}</span></button>`).join('');

  // list
  const shown = items.filter((i) => (!filter ? true : filter === 'suggested' ? !!i.suggestion : i.cat === filter)).filter((i) => !query || `${i.url} ${i.text} ${i.reason} ${i.suggestion?.url || ''} ${i.suggestion?.title || ''}`.toLowerCase().includes(query));
  const scrollTop = $('list').scrollTop;
  $('list').innerHTML =
    shown
      .slice(0, limit)
      .map((i) => {
      const code = i.cat === 'busy' ? '…' : i.cat === 'unchecked' ? '—' : i.dead ? 'DNS' : i.code || '—';
      const label = { broken: 'Broken', soft: 'Soft 404', redirect: 'Redirect', unverified: 'Unverified', unchecked: 'Not checked', ok: 'OK', busy: '' }[i.cat];
      const where = i.page && job.kind !== 'page' ? ` · on ${short(i.page)}` : '';
      const more = i.refs > 1 ? ` · ${fmt(i.refs)} links` : '';
      return `<li class="${i.cat}"><span class="code"><b>${esc(code)}</b><small>${esc(label)}</small></span><a href="${esc(i.url)}" target="_blank" rel="noopener" title="${esc(i.url)}">${esc(short(i.url))}</a><span class="why" title="${esc(i.reason)}">${esc(i.cat === 'busy' ? 'Checking…' : i.reason)}${i.finalUrl ? ` → ${esc(short(i.finalUrl))}` : ''}${i.dead && i.available ? ' · domain may be for sale' : ''}</span>${i.text || where ? `<span class="txt" title="${esc(i.page)}">${i.text ? `"${esc(i.text)}"` : ''}${esc(where + more)}</span>` : ''}${suggestionHtml(i)}</li>`;
    })
      .join('') +
    (shown.length > limit ? `<li class="more"><button type="button" class="ibtn" data-more>Show ${fmt(Math.min(MORE_STEP, shown.length - limit))} more (${fmt(shown.length - limit)} left)</button></li>` : '') +
    (job.total > items.length && !filter && !query ? `<li class="more"><span>${fmt(job.total - items.length)} more rows are in the Full checker and the Excel file.</span></li>` : '');
  $('list').scrollTop = scrollTop;
  $('empty').hidden = shown.length > 0;
  $('empty').textContent = running ? 'Results show up here as they come in…' : filter ? 'Nothing in this group.' : job.kind === 'crawl' ? 'No problems found.' : 'No links found.';
  const all = job.total || items.length;
  const totalText = job.kind === 'crawl' ? `${fmt(all)} with problems` : `${fmt(all)} URLs`;
  const unchecked = c.unchecked ? ` · ${fmt(c.unchecked)} not checked` : '';
  $('shown').textContent = (shown.length < all ? `${fmt(shown.length)} of ${totalText}` : totalText) + unchecked;
  $('copySug').disabled = !suggested;
  $('copySugText').textContent = `Copy suggested URLs${suggested ? ` (${fmt(new Set(items.filter((i) => i.suggestion).map((i) => i.suggestion.url)).size)})` : ''}`;
  $('xlsx').disabled = !items.length;
  $('copy').disabled = !items.length;
  $('highlight').hidden = job.kind !== 'page' || job.label !== tab?.url;
  $('highlight').disabled = running;
}

// ---------- starting ----------

async function readPage() {
  const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => ({ html: document.documentElement.outerHTML, url: location.href }) });
  return r?.result;
}

async function start() {
  if (!hasAccess) return;
  const opts = { suggest: prefs.suggest, indexCheck: prefs.suggest && prefs.indexCheck };
  let msg;
  if (prefs.kind === 'page') {
    if (!tab || !/^https?:/i.test(tab.url || '')) return toast('Open a website tab first.');
    let page;
    try {
      page = await readPage();
    } catch {
      return toast('This page cannot be read.');
    }
    // Every link occurrence goes to the check (the full page lists each); same-page #links are not URLs to check.
    const data = extractLinks(page.html, page.url);
    const links = data.links.filter((l) => !l.self && l.kind !== 'anchor');
    if (!links.length) return toast('No links on this page.');
    msg = { kind: 'page', label: tab.url, page: page.url, title: data.title, links };
  } else if (prefs.kind === 'urls') {
    const inputs = parseUrls();
    if (!inputs.length) {
      $('urls').focus();
      return toast('Paste at least one URL.');
    }
    msg = { kind: 'urls', label: `${inputs.length} URLs`, inputs };
  } else {
    const url = normalizeInput(prefs.domain);
    if (!url) {
      $('domain').focus();
      return toast('Type a domain to crawl.');
    }
    msg = { kind: 'crawl', label: new URL(url).hostname, inputs: [url], maxPages: prefs.maxPages };
  }
  filter = null;
  await send({ type: 'bl-start', ...msg, ...opts });
}

// ---------- copying and highlighting ----------

async function copy(text, done) {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    toast('Copy failed.');
  }
}

/** Every row of the check: the popup list can be cut short, the saved full copy never is. */
async function allRows(withOk = false) {
  const cut = job && job.total > (job.items || []).length;
  if (job && (cut || (withOk && job.kind === 'crawl'))) {
    const full = (await chrome.storage.local.get(FULL_KEY).catch(() => ({})))[FULL_KEY];
    if (full?.fromPopup === job.id) return rowsFromFull(full).filter((r) => withOk || job.kind !== 'crawl' || r.cat !== 'ok');
  }
  return job?.items || [];
}

const CAT_TEXT = { broken: 'Broken', soft: 'Soft 404', redirect: 'Redirect', unverified: 'Unverified', unchecked: 'Not checked', ok: 'OK', busy: 'Checking' };
const CAT_STYLE = { broken: 'bad', soft: 'warn', redirect: 'warn', ok: 'good', unverified: 'muted', unchecked: 'muted' };

async function copySuggestions() {
  const urls = [...new Set((await allRows()).filter((i) => i.suggestion).map((i) => i.suggestion.url))];
  if (urls.length) copy(urls.join('\n'), `Copied ${urls.length} suggested URL${urls.length === 1 ? '' : 's'}.`);
}

async function copyTable() {
  const head = ['Status', 'HTTP', 'Broken / checked URL', 'Problem', 'Anchor text', 'Found on', 'Suggested new post', 'Post title', 'Post date', 'Google index'];
  const rows = (await allRows())
    .filter((i) => !filter || (filter === 'suggested' ? !!i.suggestion : i.cat === filter))
    .map((i) => [CAT_TEXT[i.cat] || '', i.dead ? 'DNS' : i.code ?? '', i.url, i.reason, i.text, i.page, i.suggestion?.url || i.suggestNote || '', i.suggestion?.title || '', i.suggestion ? fmtDay(i.suggestion.date) : '', i.suggestion ? INDEX_TEXT[i.suggestion.index] : '']);
  copy([head, ...rows].map((r) => r.map((v) => String(v ?? '').replace(/[\t\r\n]+/g, ' ')).join('\t')).join('\n'), `Copied ${rows.length} rows. Paste into Google Sheets or Excel.`);
}


async function exportXlsx() {
  // Excel holds every URL, working ones of a crawl too.
  const items = await allRows(true);
  if (!items.length) return;
  const link = (u) => (u ? { v: u, href: u } : '');
  const idx = (s) => ({ v: INDEX_TEXT[s.index] || 'Not checked', style: s.index === 'indexed' ? 'good' : s.index === 'none' ? 'bad' : 'muted' });
  const sheet = (name, cols, rows) => ({ name, columns: cols.map(([header, width]) => ({ header, width })), rows });
  const c = job.counts || {};
  const sugs = items.filter((i) => i.suggestion);
  const summary = [
    ['Check', KIND_LABEL[job.kind]],
    ['Input', job.label],
    ['Finished', job.finishedAt ? new Date(job.finishedAt).toLocaleString() : 'Still running'],
    ['', ''],
    [{ v: 'Broken', style: 'bad' }, c.broken || 0],
    [{ v: 'Soft 404', style: 'warn' }, c.soft || 0],
    [{ v: 'Suggested new posts', style: 'good' }, sugs.length],
    [{ v: 'Redirect', style: 'warn' }, c.redirect || 0],
    ['Unverified', c.unverified || 0],
    ['Not checked (stopped)', c.unchecked || 0],
    [{ v: 'OK', style: 'good' }, c.ok || 0],
  ];
  const resultCols = [['Status', 12], ['HTTP', 7], ['URL', 55], ['Problem / result', 42], ['Final URL', 40], ['Anchor text', 28], ['Found on page', 46], ['Links to it', 10], ['Suggested new post', 50], ['Post title', 40], ['Post date', 13], ['Google index', 13], ['Why this post', 34]];
  const resultRows = items.map((i) => [
    { v: CAT_TEXT[i.cat] || i.cat, style: CAT_STYLE[i.cat] },
    i.dead ? 'DNS' : i.code ?? '',
    link(i.url),
    i.reason + (i.dead && i.available ? ' (domain may be for sale)' : ''),
    link(i.finalUrl),
    i.text || '',
    link(i.page),
    i.refs || '',
    i.suggestion ? link(i.suggestion.url) : i.blog ? i.suggestNote || '' : '',
    i.suggestion?.title || '',
    i.suggestion ? fmtDay(i.suggestion.date) : '',
    i.suggestion ? idx(i.suggestion) : '',
    i.suggestion?.why || '',
  ]);
  const sugCols = [['Broken URL', 55], ['HTTP', 7], ['Anchor text', 28], ['Found on page', 46], ['Suggested new post', 55], ['Post title', 44], ['Post date', 13], ['Google index', 13], ['Why this post', 34]];
  const sugRows = sugs.map((i) => [link(i.url), i.code ?? '', i.text || '', link(i.page), link(i.suggestion.url), i.suggestion.title, fmtDay(i.suggestion.date), idx(i.suggestion), i.suggestion.why]);
  const sheets = [sheet('Summary', [['Metric', 26], ['Value', 50]], summary)];
  if (sugRows.length) sheets.push(sheet('Suggested posts', sugCols, sugRows));
  sheets.push(sheet('Results', resultCols, resultRows));
  const name = String(job.label || 'check').replace(/^https?:\/\//, '').replace(/[^\w.-]+/g, '-').slice(0, 40);
  download(buildXlsx(sheets), `broken-links_${name}_${stamp()}.xlsx`);
  toast('Excel file downloaded.');
}

async function clearResults() {
  if (job?.running && !confirm('A check is running. Stop it and clear the results?')) return;
  await send({ type: 'bl-clear' });
  job = null;
  filter = null;
  query = '';
  $('search').value = '';
  if (prefs.kind === 'urls') {
    prefs.urls = '';
    $('urls').value = '';
    savePrefs();
  }
  render();
  toast('Cleared.');
}

/** Outline links on the page itself: red broken, orange soft 404 / redirect, green OK. */
async function highlight() {
  const map = {};
  for (const i of job?.items || []) if (i.cat !== 'busy') map[urlKey(i.url)] = { cat: i.cat, why: `${i.code || ''} ${i.reason}`.trim() };
  await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    args: [map],
    func: (map) => {
      // Same as urlKey() in lib/links.js.
      const key = (u) => {
        try {
          const x = new URL(u, location.href);
          return `${x.protocol}//${x.hostname.toLowerCase().replace(/^www\d{0,3}\./, '')}${x.port ? `:${x.port}` : ''}${x.pathname.replace(/\/+$/, '') || '/'}${x.search}`.toLowerCase();
        } catch {
          return '';
        }
      };
      const COLORS = { broken: '#dc2626', soft: '#ea580c', redirect: '#d97706', ok: '#16a34a', unverified: '#64748b' };
      const clear = () => {
        for (const el of document.querySelectorAll('[data-vs-bl]')) {
          el.style.outline = '';
          el.removeAttribute('data-vs-bl');
        }
      };
      document.getElementById('__vs_bl_panel')?.remove();
      clear();
      const counts = {};
      for (const el of document.querySelectorAll('a[href], img[src], area[href]')) {
        const hit = map[key(el.getAttribute('href') || el.currentSrc || el.getAttribute('src'))];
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
        clear();
      };
      document.body.appendChild(panel);
      document.querySelector('[data-vs-bl="broken"],[data-vs-bl="soft"]')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    },
  });
  window.close();
}

// ---------- events ----------

function bind() {
  $('bulk').addEventListener('click', async () => {
    // Results of the popup's check open as they are in the full page (no second check).
    if (job?.items?.length || job?.running) {
      await chrome.runtime.sendMessage({ type: 'bl-sync' }).catch(() => {});
      return chrome.tabs.create({ url: `${APP}#from=popup` }).then(() => window.close());
    }
    const hash = prefs.kind === 'crawl' && prefs.domain ? `#mode=crawl&input=${encodeURIComponent(prefs.domain)}` : prefs.kind === 'urls' && prefs.urls.trim() ? `#mode=urls&input=${encodeURIComponent(prefs.urls)}` : tab && /^https?:/.test(tab.url || '') ? `#mode=pages&input=${encodeURIComponent(tab.url)}` : '';
    chrome.tabs.create({ url: APP + hash }).then(() => window.close());
  });
  $('tabs').addEventListener('click', (e) => {
    if (e.target.closest('.ink')) return;
    const b = e.target.closest('button[data-kind]');
    if (!b) return;
    prefs.kind = b.dataset.kind;
    limit = MORE_STEP;
    filter = null;
    savePrefs();
    render();
    if (prefs.kind === 'urls') $('urls').focus();
    if (prefs.kind === 'crawl') $('domain').focus();
  });
  $('urls').addEventListener('input', () => {
    prefs.urls = $('urls').value;
    savePrefs();
    render();
  });
  $('domain').addEventListener('input', () => {
    prefs.domain = $('domain').value.trim();
    savePrefs();
  });
  for (const el of [$('urls'), $('domain')]) {
    el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (el.id === 'domain' || e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        start();
      }
    });
  }
  $('pages').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    prefs.maxPages = Number(b.dataset.v);
    savePrefs();
    render();
  });
  $('optSuggest').addEventListener('change', () => {
    prefs.suggest = $('optSuggest').checked;
    savePrefs();
    render();
  });
  $('optIndex').addEventListener('change', () => {
    prefs.indexCheck = $('optIndex').checked;
    savePrefs();
  });
  $('start').addEventListener('click', start);
  $('stop').addEventListener('click', () => send({ type: 'bl-stop' }));
  $('solve').addEventListener('click', () => send({ type: 'bl-google' }));
  $('stats').addEventListener('click', (e) => {
    const b = e.target.closest('.stat');
    if (!b) return;
    filter = filter === b.dataset.f ? null : b.dataset.f;
    limit = MORE_STEP;
    render();
  });
  $('search').addEventListener('input', () => {
    query = $('search').value.trim().toLowerCase();
    limit = MORE_STEP;
    render();
  });
  $('list').addEventListener('click', (e) => {
    if (e.target.closest('[data-more]')) {
      limit += MORE_STEP;
      render();
      return;
    }
    const b = e.target.closest('[data-copy]');
    if (b) copy(b.dataset.copy, 'Suggested URL copied.');
  });
  $('copySug').addEventListener('click', copySuggestions);
  $('copy').addEventListener('click', copyTable);
  $('xlsx').addEventListener('click', exportXlsx);
  $('clear').addEventListener('click', clearResults);
  $('highlight').addEventListener('click', highlight);
  $('allow').addEventListener('click', async () => {
    hasAccess = await chrome.permissions.request(ALL_URLS).catch(() => false);
    $('access').hidden = hasAccess;
    render();
    if (hasAccess && prefs.kind === 'page') start();
  });
  chrome.storage.session.onChanged.addListener((changes) => {
    if (!changes[JOB_KEY]) return;
    job = changes[JOB_KEY].newValue || null;
    render();
  });
}

(async () => {
  const [saved, session] = await Promise.all([chrome.storage.local.get(PREFS).catch(() => ({})), chrome.storage.session.get(JOB_KEY).catch(() => ({}))]);
  prefs = { ...prefs, ...(saved[PREFS] || {}) };
  job = session[JOB_KEY] || null;
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const web = tab && /^https?:/i.test(tab.url || '');
  $('host').textContent = web ? short(tab.url) : 'Vefogix Studio';
  if (web && !prefs.domain) prefs.domain = new URL(tab.url).hostname.replace(/^www\./, '');
  $('urls').value = prefs.urls;
  $('domain').value = prefs.domain;
  if (!web) $('pageHint').textContent = 'Open a website tab to check the links on it.';
  hasAccess = await chrome.permissions.contains(ALL_URLS);
  $('access').hidden = hasAccess;

  // Show the check that is running (or just finished); otherwise check the open page.
  const recent = job && (job.running || Date.now() - (job.finishedAt || 0) < 30 * 60 * 1000);
  if (recent && (job.kind !== 'page' || job.label === tab?.url || job.running)) prefs.kind = job.kind;
  bind();
  render();
  const pageDone = job?.kind === 'page' && job.label === tab?.url && recent;
  if (hasAccess && web && prefs.kind === 'page' && !job?.running && !pageDone) start();
})();
