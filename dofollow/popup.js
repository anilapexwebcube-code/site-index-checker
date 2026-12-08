// Popup: every link on the current tab, read once when the popup opens. Nothing is injected
// into any page until the user opens this popup (activeTab), so normal browsing is untouched.

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const MAX_SHOWN = 500;

const view = { type: 'all', scope: 'all', query: '' };
let tab = null;
let links = [];
let shown = [];

function message(text) {
  $('message').textContent = text;
  $('message').hidden = false;
  $('content').hidden = true;
}

function sameSite(a, b) {
  return a === b || a.endsWith('.' + b) || b.endsWith('.' + a);
}

function render() {
  shown = links.filter(
    (l) =>
      (view.type === 'all' || (view.type === 'follow') === l.follow) &&
      (view.scope === 'all' || (view.scope === 'external') === l.external) &&
      (!view.query || (l.text + ' ' + l.href + ' ' + l.rel).toLowerCase().includes(view.query)),
  );
  $('list').innerHTML = shown
    .slice(0, MAX_SHOWN)
    .map(
      (l) =>
        `<li class="${l.follow ? 'df' : 'nf'}"><span class="tag ${l.follow ? 'df' : 'nf'}">${l.follow ? 'DF' : 'NF'}</span>` +
        `<span class="text" title="${esc(l.text)}">${l.text ? esc(l.text) : `<i>${l.image ? '(image link)' : '(no text)'}</i>`}${l.rel ? `<em>rel="${esc(l.rel)}"</em>` : ''}</span>` +
        `<a href="${esc(l.href)}" target="_blank" rel="noopener" title="${esc(l.href)}">${esc(l.href.replace(/^https?:\/\/(www\.)?/, ''))}</a></li>`,
    )
    .join('');
  $('list').hidden = !shown.length;
  $('empty').hidden = shown.length > 0;
  $('shown').textContent = `${shown.length.toLocaleString()} link${shown.length === 1 ? '' : 's'}`;
  for (const seg of ['Type', 'Scope']) {
    for (const b of $('seg' + seg).children) b.classList.toggle('on', b.dataset.v === view[seg.toLowerCase()]);
  }
}

function toDelimited(sep) {
  const q = (v) => {
    const s = String(v ?? '');
    return sep === ',' ? (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s) : s.replace(/[\t\r\n]+/g, ' ');
  };
  const rows = [['Type', 'Scope', 'Anchor text', 'URL', 'rel']];
  for (const l of shown) rows.push([l.follow ? 'Dofollow' : 'Nofollow', l.external ? 'External' : 'Internal', l.text || (l.image ? '(image link)' : ''), l.href, l.rel]);
  return rows.map((r) => r.map(q).join(sep)).join('\r\n');
}

async function scan() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !/^https?:/i.test(tab.url || '')) return message('Open a website tab to see its dofollow and nofollow links. For a list of backlink pages, use the Bulk checker.');
  let data;
  try {
    const res = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['dofollow/core.js', 'dofollow/scan.js'] });
    data = res[0].result;
  } catch {
    return message('Chrome does not allow extensions to read this page.');
  }
  if (!data) return message('Could not read this page. Reload it and try again.');

  const pageHost = new URL(data.url).hostname.replace(/^www\./, '');
  $('host').textContent = pageHost;
  links = data.links.map((l) => ({
    ...l,
    follow: !data.page.nofollow && !l.nofollow && !l.sponsored && !l.ugc,
    external: !sameSite(l.host, pageHost),
  }));

  const warn = [];
  if (data.page.nofollow) warn.push('This page has a robots "nofollow" meta tag: every link on it is nofollow.');
  if (data.page.noindex) warn.push('This page is "noindex": its links pass no value.');
  $('banner').textContent = warn.join(' ');
  $('banner').hidden = !warn.length;

  $('nFollow').textContent = links.filter((l) => l.follow).length;
  $('nNofollow').textContent = links.filter((l) => !l.follow).length;
  $('nExternal').textContent = links.filter((l) => l.external).length;
  $('nInternal').textContent = links.filter((l) => !l.external).length;
  $('content').hidden = false;
  render();
}

$('bulk').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('dofollow/app.html') });
  window.close();
});
for (const seg of ['Type', 'Scope']) {
  $('seg' + seg).addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    view[seg.toLowerCase()] = b.dataset.v;
    render();
  });
}
document.querySelector('.stats').addEventListener('click', (e) => {
  const b = e.target.closest('.stat');
  if (!b) return;
  view.type = b.dataset.type || 'all';
  view.scope = b.dataset.scope || 'all';
  render();
});
$('search').addEventListener('input', () => {
  view.query = $('search').value.trim().toLowerCase();
  render();
});
// ---------- on-page DO / NO badges (content/overlay.js reacts to this setting live) ----------

const OVERLAY_KEY = 'dfnf:overlay';
const ALL_SITES = { origins: ['<all_urls>'] };
let overlay = { enabled: false, show: 'all', scope: 'all' };
let granted = false; // access to websites, asked once when badges are first switched on

function renderOverlay() {
  const on = overlay.enabled && granted;
  $('enabled').checked = on;
  $('opts').classList.toggle('off', !on);
  $('switchHint').textContent = overlay.enabled && !granted
    ? 'Allow access to websites to show the badges'
    : 'On every website, right on the link · Alt+Shift+D';
  for (const b of $('optShow').children) b.classList.toggle('on', b.dataset.v === overlay.show);
  for (const b of $('optScope').children) b.classList.toggle('on', b.dataset.v === overlay.scope);
}
function setOverlay(patch) {
  overlay = { ...overlay, ...patch };
  renderOverlay();
  return chrome.storage.local.set({ [OVERLAY_KEY]: overlay });
}
Promise.all([chrome.storage.local.get(OVERLAY_KEY), chrome.permissions.contains(ALL_SITES)]).then(([s, ok]) => {
  overlay = { ...overlay, ...(s[OVERLAY_KEY] || {}) };
  granted = ok;
  renderOverlay();
});
$('enabled').addEventListener('change', async () => {
  if (!$('enabled').checked) return setOverlay({ enabled: false });
  // Save first: Chrome may close this popup while its permission prompt is open, and the
  // background worker finishes the job (registers the badge script) once access is granted.
  setOverlay({ enabled: true });
  if (!granted) {
    try {
      granted = await chrome.permissions.request(ALL_SITES);
    } catch {
      granted = false;
    }
    if (!granted) await setOverlay({ enabled: false });
    renderOverlay();
  }
});
$('optShow').addEventListener('click', (e) => e.target.dataset.v && setOverlay({ show: e.target.dataset.v }));
$('optScope').addEventListener('click', (e) => e.target.dataset.v && setOverlay({ scope: e.target.dataset.v }));
$('copy').addEventListener('click', async () => {
  await navigator.clipboard.writeText(toDelimited('\t'));
  $('copy').textContent = 'Copied';
  setTimeout(() => ($('copy').textContent = 'Copy'), 1200);
});
$('csv').addEventListener('click', () => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + toDelimited(',')], { type: 'text/csv;charset=utf-8' }));
  a.download = `links_${$('host').textContent}.csv`;
  a.click();
});

scan();
