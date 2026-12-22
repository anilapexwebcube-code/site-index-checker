import { BIG_BATCH, ENGINES, MAX_ITEMS, diagnoseInput, parseList, tabTarget, toTarget, withDefaults } from '../lib/parse.js';
import { DEFAULT_CUSTOM_URLS, buildCustomUrls, customDataProvider, customTabLimit, parseCustomUrlTemplates, storedCustomUrls } from '../lib/custom-urls.js';
import { aggregateCustomMetric, buildCustomExportTable, CUSTOM_EXPORT_FIELDS, CUSTOM_METRIC_COLUMNS } from '../lib/custom-export.js';
import { buildXlsx, download, stamp } from '../lib/xlsx.js';
import { createBlogMode } from './blog-mode.js';
import { privateAllowed } from '../lib/private-window.js';
import '../lib/vefogix-usage.js';   // usage only → Vefogix Studio

globalThis.VefogixUsage.init('index-checker');
globalThis.VefogixUsage.track('open');

const $ = (id) => document.getElementById(id);
const STALE_MS = 20000;
const PREVIEW_ROWS = 100;
const CUSTOM_EXPORT_FIELDS_VERSION = 2;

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

const UNCONFIRMED = { group: 'review', label: 'Not confirmed', sub: '0 results, but only checked in this Chrome profile' };

const FILTERS = [
  { key: 'all', label: 'All' },
  { key: 'success', label: 'Success' },
  { key: 'indexed', label: 'Indexed' },
  { key: 'none', label: 'Not indexed' },
  { key: 'review', label: 'Review' },
];

let settings = withDefaults();
let toolMode = 'index';
let privateOk = false; // "Allow in Incognito" is on for the extension
let customTemplates = DEFAULT_CUSTOM_URLS;
let customUrlError = '';
let openingCustomTabs = false;
let results = { items: [], running: false, notice: null, progress: null };
const BUSTER_URL = 'https://chromewebstore.google.com/detail/buster-captcha-solver-for/mpbjkejclgfgadiemmefgebjfooflfhl'; // @store-line
let parsed = { items: [], invalid: [], dupes: 0 };
let windowId;
let tabs = [];
let filter = 'all';
let selectedCustomExportFieldKeys = new Set();
const rows = new Map();
let currentView = 'check';
const TOOLS = ['index', 'blog', 'custom'];
let blog; // the Blog checker tool, created in init()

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
  currentView = name;
  showPanes();
  if (name === 'check') $('input').focus();
}

/** Results and footer belong to the chosen tool: the Blog checker has its own list and buttons. */
function showPanes() {
  const blogMode = toolMode === 'blog';
  $('blogPane').hidden = !blogMode;
  $('indexPane').hidden = blogMode;
  $('foot-check').hidden = currentView !== 'check';
  $('foot-results').hidden = currentView !== 'results' || blogMode;
  $('foot-blog').hidden = currentView !== 'results' || !blogMode;
  updatePill();
}

function updatePill() {
  const n = toolMode === 'blog' ? blog?.count() || 0 : results.items.length;
  const pill = $('resCount');
  pill.hidden = !n;
  pill.textContent = n > 999 ? '999+' : String(n);
}

// ---------- settings ----------

function renderSettings() {
  for (const seg of document.querySelectorAll('.seg[data-key]')) {
    for (const b of seg.querySelectorAll('button')) {
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(String(settings[seg.dataset.key]) === b.dataset.v));
    }
  }
  for (const sw of document.querySelectorAll('.switch[data-key]')) sw.checked = !!settings[sw.dataset.key];

  const parts = [ENGINES[settings.engine].name];
  if (toolMode === 'index') {
    if (settings.stripWww) parts.push('no www');
    if (settings.domainOnly) parts.push('root only');
    parts.push(settings.delay ? `${settings.delay / 1000}s delay` : 'no delay');
    if (privateOn()) parts.push('private window');
    else if (settings.newWindow) parts.push('new window');
    if (settings.group && (privateOn() || !settings.newWindow)) parts.push('grouped');
    if (settings.buster && settings.engine === 'google' && !privateOn()) parts.push('Buster'); // @store-line
  } else {
    if (settings.group) parts.push('grouped');
    if (settings.newWindow) parts.push('new window');
    if (settings.delay) parts.push(`${settings.delay / 1000}s delay`);
    parts.push(`${customTemplates.length} URL templates`);
    if (settings.buster) parts.push('Buster'); // @store-line
  }
  $('optSummary').textContent = toolMode === 'blog' ? blogSummary() : parts.join(' · ');
  $('privateNote').hidden = toolMode === 'custom' || !settings.privateWindow || privateOk;
  $('indexOptions').hidden = toolMode !== 'index';
  $('blogOptions').hidden = toolMode !== 'blog';
  $('customOptions').hidden = toolMode !== 'custom';
  $('quick').hidden = toolMode !== 'index';
  $('auditBtn').hidden = toolMode !== 'index';
  $('inputLabel').textContent = toolMode === 'custom' ? 'Domains' : toolMode === 'blog' ? 'Websites' : 'Domains or page URLs';
  for (const button of document.querySelectorAll('.tool-picker button')) {
    button.setAttribute('aria-pressed', String(button.dataset.tool === toolMode));
  }
  // The tool is chosen on the Vefogix Studio switch screen; the header names the one in use.
  $('brandName').textContent = toolMode === 'blog' ? 'Blog Checker' : toolMode === 'custom' ? 'Custom URLs' : 'Index Checker';
  $('brandSub').innerHTML = toolMode === 'blog' ? 'Last post &amp; index status' : toolMode === 'custom' ? 'Your URL templates' : 'Bulk <code>site:</code> search';
}

/** Blog checker options in one line: its own (posts, Google checks) plus the shared tab options. */
function blogSummary() {
  const parts = [blog.summary()];
  if (privateOn()) parts.push('private window');
  if (settings.newWindow) parts.push('new window');
  else if (settings.group) parts.push('grouped');
  if (settings.buster && !privateOn()) parts.push('Buster'); // @store-line
  return parts.join(' · ');
}

const privateOn = () => settings.privateWindow && privateOk;
const openExtensionPage = () => chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });

/** The option first; the rest ("Allow in Incognito") only the user can turn on, in Chrome's page. */
async function turnOnPrivate() {
  if (!settings.privateWindow) await saveSetting('privateWindow', true);
  if (!privateOk) openExtensionPage();
}

async function saveSetting(key, value) {
  settings = withDefaults({ ...settings, [key]: value });
  renderSettings();
  renderInput();
  renderQuick();
  renderResults();
  await chrome.storage.local.set({ settings });
}

// ---------- input & preview ----------

function renderInput() {
  const text = $('input').value;
  const customMode = toolMode === 'custom';
  const blogMode = toolMode === 'blog';
  const inputOptions = customMode || blogMode ? { stripWww: false, domainOnly: true } : settings;
  parsed = parseList(text, inputOptions);
  const { dupes } = parsed;
  const inputIssues = diagnoseInput(text, inputOptions);
  const suppressedDomains = new Map();
  for (const issue of inputIssues) {
    if (issue.kind === 'possible extra space') continue;
    for (const part of issue.parts || []) {
      const domain = toTarget(part, inputOptions);
      if (domain) suppressedDomains.set(domain, (suppressedDomains.get(domain) || 0) + 1);
    }
  }
  const items = parsed.items.filter((domain) => {
    const count = suppressedDomains.get(domain) || 0;
    if (!count) return true;
    suppressedDomains.set(domain, count - 1);
    return false;
  });
  parsed = { ...parsed, items };
  const suppressedInvalid = new Map();
  for (const issue of inputIssues) {
    for (const token of issue.input.split(/[\s,;|]+/)) {
      suppressedInvalid.set(token, (suppressedInvalid.get(token) || 0) + 1);
    }
  }
  const invalid = parsed.invalid.filter((token) => {
    const count = suppressedInvalid.get(token) || 0;
    if (!count) return true;
    suppressedInvalid.set(token, count - 1);
    return false;
  });
  const n = items.length;

  $('clearInput').hidden = !text.trim();

  const meta = $('meta');
  meta.replaceChildren();
  if (!text.trim()) {
    if (blogMode) meta.append(h('span', { class: 'muted', text: 'Paste websites. You get each blog\'s last post, date, author, category and Google index.' }));
    else meta.append(
      h('span', { class: 'muted' }, customMode ? 'Paste domains. Each saved URL template opens once per domain.' : 'Paste a list. ', ...(customMode ? [] : [h('code', { text: 'site:' }), ' is added for you.']))
    );
  } else {
    const count = customMode ? n * customTemplates.length : n;
    meta.append(h('span', { class: `chip ${n ? 'ok' : 'dim'}`, text: blogMode ? `${plural(n, 'blog')} to check` : customMode ? `${plural(n, 'domain')} · ${plural(count, 'URL tab')}` : `${plural(n, 'site')} ready` }));
    if (dupes) meta.append(h('span', { class: 'chip dim', text: `${plural(dupes, 'duplicate')} removed` }));
    if (invalid.length) meta.append(h('span', { class: 'chip bad', text: `${plural(invalid.length, 'invalid entry', 'invalid entries')} skipped` }));
    if (inputIssues.length) meta.append(h('span', { class: 'chip warn', text: `${plural(inputIssues.length, 'possible input mistake')}; check preview` }));
    if (customMode && customUrlError) meta.append(h('span', { class: 'chip bad', text: customUrlError }));
    else if (customMode && count > customTabLimit(settings.delay)) {
      meta.append(h('span', { class: 'chip warn', text: `Limit is ${customTabLimit(settings.delay)} URL tabs with this delay` }));
    }
    else if (blogMode) {
      const time = n ? blog.estimate(n) : '';
      if (time) meta.append(h('span', { class: 'chip dim', title: 'Google is asked one question at a time, so it sets the pace', text: time }));
    }
    else if (n > MAX_ITEMS) meta.append(h('span', { class: 'chip warn', text: `First ${MAX_ITEMS} will open` }));
  }

  const preview = $('preview');
  preview.replaceChildren();
  preview.hidden = !(n || invalid.length || inputIssues.length);
  let shown = 0;
  for (const issue of inputIssues) {
    if (shown++ >= PREVIEW_ROWS) break;
    preview.append(
      h(
        'li',
        { class: 'issue', title: `Suggested domain: ${issue.domain}` },
        h('span', { class: 'n', text: '!' }),
        h('span', { class: 'q', text: `${issue.kind}: ${issue.input} → ${issue.domain}` })
      )
    );
  }
  for (const bad of invalid) {
    if (shown++ >= PREVIEW_ROWS) break;
    preview.append(
      h('li', { class: 'bad', title: 'Not a valid domain or URL' }, h('span', { class: 'n', text: '✕' }), h('span', { class: 'q', text: bad }), h('span', { class: 'tag', text: 'invalid' }))
    );
  }
  items.forEach((target, i) => {
    if (shown++ >= PREVIEW_ROWS) return;
    preview.append(
      h(
        'li',
        { title: customMode ? `${target} · ${customTemplates.length} URL templates` : blogMode ? target : `site:${target}` },
        h('span', { class: 'n', text: String(i + 1) }),
        customMode || blogMode ? h('span', { class: 'q', text: target }) : h('span', { class: 'q' }, ...queryNode(target)),
        customMode ? h('span', { class: 'tag', text: `${customTemplates.length} URLs` }) : null
      )
    );
  });
  const hiddenCount = inputIssues.length + invalid.length + n - PREVIEW_ROWS;
  if (hiddenCount > 0) preview.append(h('li', { class: 'more', text: `+ ${hiddenCount.toLocaleString()} more` }));

  const btn = $('openBtn');
  disarm(btn);
  const tooManyCustomTabs = customMode && n * customTemplates.length > customTabLimit(settings.delay);
  btn.disabled = openingCustomTabs || !n || (customMode && (!!customUrlError || tooManyCustomTabs));
  $('openLabel').textContent = blogMode
    ? n ? `Check ${plural(n, 'blog')}` : 'Check blogs'
    : customMode
    ? n && !customUrlError && !tooManyCustomTabs ? `Open ${plural(n * customTemplates.length, 'URL tab')}` : 'Open custom URL tabs'
    : n ? `Open ${plural(Math.min(n, MAX_ITEMS), 'tab')}` : 'Open tabs';
  $('input').placeholder = blogMode
    ? 'example.com\nblog.example.org\nOne website per line, or separated by commas'
    : customMode
    ? 'example.com\nOne domain per line, or separated by commas'
    : 'example.com\nhttps://www.example.com/blog/post\nOne per line, or separated by commas';
}

async function openTabs() {
  if (toolMode === 'blog') {
    // No await before this call: Chrome only shows the website-access prompt straight from a click.
    if (await blog.check(parsed.items)) showView('results');
    else if (blog.running()) showView('results');
    return;
  }
  if (toolMode === 'custom') return openCustomTabs();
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

async function openCustomTabs() {
  const btn = $('openBtn');
  if (openingCustomTabs) return;
  const domains = parsed.items.slice(0, MAX_ITEMS);
  if (!domains.length) return;
  let templates;
  try {
    templates = parseCustomUrlTemplates($('customUrls').value);
  } catch (e) {
    customUrlError = e.message;
    updateCustomUrlStatus();
    renderInput();
    toast(`Invalid URL templates: ${e.message}`);
    return;
  }
  const tabCount = domains.length * templates.length;
  const limit = customTabLimit(settings.delay);
  if (tabCount > limit) {
    toast(`This batch needs ${tabCount.toLocaleString()} tabs. The limit with this delay is ${limit}; reduce domains/templates or shorten the delay.`);
    return;
  }
  if (tabCount > BIG_BATCH) {
    const go = armed(btn, () => ($('openLabel').textContent = `Open all ${tabCount} tabs? Click again`), () => renderInput());
    if (!go) return;
  }
  const customUrls = buildCustomUrls(domains, templates, settings.engine);
  const providers = [...new Set(customUrls.map(customDataProvider).filter(Boolean))];
  const metricOrigins = providers.flatMap((provider) => {
    if (provider.startsWith('ahrefs-')) return ['https://*.ahrefs.com/*'];
    if (provider === 'moz-domain-analysis') return ['https://moz.com/*'];
    return [];
  });
  if (metricOrigins.length) {
    try {
      const granted = await chrome.permissions.request({ origins: [...new Set(metricOrigins)] });
      if (!granted) toast('Page access was not granted; the URLs will open, but their metrics may not be readable.');
    } catch (e) {
      toast(`Could not request metric page access: ${e.message}`);
    }
  }
  disarm(btn);
  openingCustomTabs = true;
  btn.disabled = true;
  filter = 'all';
  showView('results');
  try {
    if (!(await saveCustomUrls())) return;
    btn.disabled = true;
    const res = await send({ type: 'open-custom', domains, windowId });
    if (!res) return;
    if (res.failed) {
      const detail = res.errors?.[0] ? ` First error: ${res.errors[0]}` : '';
      const warning = res.warnings?.[0] ? ` ${res.warnings[0]}` : '';
      toast(`Opened ${res.opened} of ${res.total} URL tabs; ${res.failed} failed.${detail}${warning}`);
    } else if (res.warnings?.length) {
      toast(`Opened ${plural(res.opened, 'URL tab')}. ${res.warnings[0]}`);
    } else {
      toast(`Opening ${plural(res.opened, 'URL tab')}…`);
    }
  } finally {
    openingCustomTabs = false;
    renderInput();
  }
}

function updateCustomUrlStatus() {
  const meta = $('customUrlMeta');
  meta.replaceChildren();
  if (customUrlError) {
    meta.append(h('span', { class: 'chip bad', text: customUrlError }));
    return;
  }
  meta.append(h('span', { class: 'chip ok', text: `${plural(customTemplates.length, 'URL template')} valid` }));
}

function validateCustomUrlEditor() {
  try {
    customTemplates = parseCustomUrlTemplates($('customUrls').value);
    customUrlError = '';
  } catch (e) {
    customTemplates = [];
    customUrlError = e.message;
  }
  updateCustomUrlStatus();
  renderSettings();
  renderInput();
}

async function saveCustomUrls() {
  let templates;
  try {
    templates = parseCustomUrlTemplates($('customUrls').value);
    await chrome.storage.local.set({ customUrls: templates.join('\n') });
    customTemplates = templates;
    customUrlError = '';
    updateCustomUrlStatus();
    renderSettings();
    renderInput();
    return true;
  } catch (e) {
    customUrlError = e.message;
    updateCustomUrlStatus();
    renderInput();
    toast(`Could not save URL templates: ${e.message}`);
    return false;
  }
}

async function setToolMode(mode) {
  if (!TOOLS.includes(mode) || mode === toolMode) return;
  const previous = toolMode;
  toolMode = mode;
  renderSettings();
  renderInput();
  showPanes();
  if (mode === 'blog') blog.render();
  try {
    await chrome.storage.local.set({ toolMode });
  } catch (e) {
    toolMode = previous;
    renderSettings();
    renderInput();
    showPanes();
    toast(`Could not save tool selection: ${e.message}`);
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
    $('thisTabHint').textContent = privateOn() ? 'Search in the private window' : 'Reload as site: search';
  } else {
    $('thisTabLabel').textContent = 'This tab';
    $('thisTabHint').textContent = selected.length ? `site:${selected[0]}` : 'Not a website';
  }
  thisBtn.title = selected.length ? `${privateOn() ? 'Search in the private window' : 'Reload as'}: ${selected.map((t) => `site:${t}`).join(', ')}` : 'This page cannot be checked';

  const allBtn = $('allTabs');
  if (allBtn.dataset.armed) return;
  allBtn.disabled = !all.length;
  allBtn.dataset.count = String(all.length);
  $('allTabsLabel').textContent = 'All tabs';
  $('allTabsHint').textContent = all.length ? `${plural(all.length, 'site')} in this window` : 'No websites open';
  allBtn.title = privateOn() ? 'Search every website of this window in the private window (pinned tabs are skipped)' : 'Reload every website tab in this window as a site: search (pinned tabs are skipped)';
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

function customMetricSummary(it) {
  return CUSTOM_METRIC_COLUMNS
    .filter(({ key }) => it.metrics?.[key] != null && String(it.metrics[key]).trim() !== '')
    .map(({ key, label }) => `${label}: ${it.metrics[key]}`);
}

function customPrimaryValue(it) {
  const primaryMetric = [
    'visits', 'organicTraffic', 'domainRating', 'domainAuthority', 'pageAuthority',
    'uniqueVisitors', 'pageViews', 'spamScore',
  ].find((key) => it.metrics?.[key] != null && String(it.metrics[key]).trim() !== '');
  return primaryMetric ? it.metrics[primaryMetric] : it.value || '';
}

function renderExportFields() {
  const panel = $('exportFields');
  const hasCustomItems = results.items.some((it) => it.kind === 'custom');
  panel.hidden = !hasCustomItems;
  if (!hasCustomItems) return;

  const options = $('exportFieldOptions');
  options.replaceChildren();
  for (const { key, label } of CUSTOM_EXPORT_FIELDS) {
    const checkbox = h('input', { type: 'checkbox', 'data-export-field': key });
    checkbox.checked = selectedCustomExportFieldKeys.has(key);
    checkbox.addEventListener('change', () => {
      if (checkbox.checked) selectedCustomExportFieldKeys.add(key);
      else selectedCustomExportFieldKeys.delete(key);
      updateExportFieldSummary();
      saveCustomExportFields();
    });
    options.append(h('label', { class: 'export-field' }, checkbox, label));
  }
  const actions = h('div', { class: 'export-field-actions' });
  const all = h('button', { type: 'button', class: 'btn-sm', 'data-export-selection': 'all', text: 'Select all' });
  const none = h('button', { type: 'button', class: 'btn-sm', 'data-export-selection': 'none', text: 'Clear all' });
  actions.append(all, none);
  options.append(actions);
  updateExportFieldSummary();
}

function updateExportFieldSummary() {
  $('exportFieldSummary').textContent = `${selectedCustomExportFieldKeys.size} of ${CUSTOM_EXPORT_FIELDS.length} selected`;
}

function saveCustomExportFields() {
  chrome.storage.local.set({
    customExportFields: [...selectedCustomExportFieldKeys],
    customExportFieldsVersion: CUSTOM_EXPORT_FIELDS_VERSION,
  })
    .catch((error) => toast(`Couldn't save export fields: ${error.message}`));
}

function customExportStatus(it) {
  if (it.kind !== 'custom') return display(it).label;
  if (it.state === 'loading' && Date.now() - (it.at || 0) > 35000) return 'No data';
  return ({
    opening: 'Opening',
    loading: 'Reading',
    success: 'Success',
    unavailable: 'No data',
    error: 'Failed',
  })[it.state] || 'Check tab';
}

function customExportValues(group) {
  const distinct = (items, valueFor) => [...new Set(items
    .map(valueFor)
    .filter((value) => value != null && String(value).trim() !== '')
    .map((value) => String(value).replace(/[\t\r\n]+/g, ' ').trim()))].join('; ');
  const indexItems = group.items.filter((it) => it.kind !== 'custom');
  const links = group.items.map((it) => {
    if (it.kind === 'custom') return { value: it.url, href: it.url };
    const query = `site:${it.target}`;
    return { value: query, href: ENGINES[it.engine]?.url(query) };
  }).filter((link) => link.value);
  const uniqueLinks = [...new Map(links.map((link) => [link.value, link])).values()];
  const latest = Math.max(0, ...group.items.map((it) => new Date(it.at || 0).getTime()).filter(Number.isFinite));
  const values = {
    domain: group.target,
    tool: distinct(group.items, (it) => it.kind === 'custom' ? it.service : 'Index check'),
    status: distinct(group.items, customExportStatus),
    engine: distinct(indexItems, (it) => ENGINES[it.engine]?.name || 'Google'),
    indexedResults: distinct(indexItems, (it) => {
      if (it.state === 'indexed') return it.total ?? (it.count != null ? `${it.count}${it.more ? '+' : ''}` : '');
      return it.state === 'none' && !it.unconfirmed ? 0 : '';
    }),
    details: distinct(group.items, (it) => {
      if (it.kind !== 'custom') return display(it).sub || '';
      if (it.detail) return it.detail;
      if (it.state === 'success') return customMetricSummary(it).length ? '' : 'URL opened successfully';
      return display(it).sub || '';
    }),
    url: uniqueLinks.map((link) => link.value).join(' | '),
    checkedAt: latest ? new Date(latest).toLocaleString() : '',
    links: uniqueLinks,
  };
  for (const { key } of CUSTOM_METRIC_COLUMNS) {
    values[key] = aggregateCustomMetric(group.items, key);
  }
  return values;
}

function customExportStatusStyle(group) {
  if (group.items.some((it) => (
    (it.kind === 'custom' && it.state === 'error')
    || (it.kind !== 'custom' && !it.unconfirmed && ['none', 'error'].includes(it.state))
  ))) return 'bad';
  if (group.items.some((it) => display(it).group === 'review')) return 'warn';
  if (group.items.every((it) => ['success', 'indexed'].includes(display(it).group))) return 'good';
  return 'muted';
}

function customExportTable(items, forExcel = false) {
  return buildCustomExportTable(
    items,
    selectedCustomExportFieldKeys,
    customExportValues,
    (group, { key }, value, values) => {
      if (forExcel && key === 'status') return { v: value, style: customExportStatusStyle(group) };
      if (forExcel && key === 'url' && values.links.length === 1) {
        return { v: value, href: values.links[0].href };
      }
      return value;
    }
  );
}

function display(it) {
  if (it.kind === 'custom') {
    const stale = it.state === 'loading' && Date.now() - (it.at || 0) > 35000;
    const provider = it.dataProvider || customDataProvider(it.url);
    const providerLabel = {
      'ahrefs-traffic': 'Ahrefs traffic',
      'ahrefs-authority': 'Ahrefs authority',
      'moz-domain-analysis': 'Moz metrics',
    }[provider] || 'metrics';
    if (stale) {
      return {
        group: 'review',
        label: 'No data',
        sub: `${it.service} · No ${providerLabel} response received; check page access or the open tab.`,
      };
    }
    const metricSummary = customMetricSummary(it);
    const primaryValue = customPrimaryValue(it);
    const status = {
      opening: { group: 'pending', label: 'Opening', sub: 'Opening URL…' },
      loading: { group: 'pending', label: 'Reading', sub: `Waiting for ${providerLabel}…` },
      success: {
        group: 'success',
        label: primaryValue || (metricSummary.length ? 'Metrics read' : 'Success'),
        sub: metricSummary.length ? metricSummary.join(' · ') : it.detail || 'URL opened successfully',
      },
      unavailable: { group: 'review', label: 'No data', sub: it.detail || `${providerLabel} is unavailable` },
      error: { group: 'review', label: 'Failed', sub: it.detail || "The URL couldn't be opened" },
    }[it.state] || { group: 'review', label: 'Check tab', sub: 'Open the tab to see results' };
    const closed = it.tabId == null && !['opening', 'error'].includes(it.state);
    return { ...status, sub: `${it.service} · ${status.sub}${closed ? ' · tab closed' : ''}` };
  }
  const stale = it.state === 'loading' && Date.now() - (it.at || 0) > STALE_MS;
  const key = stale ? 'unknown' : STATUS[it.state] ? it.state : 'unknown';
  // 0 results that only this Chrome profile saw say nothing certain about the site
  const st = key === 'none' && it.unconfirmed ? UNCONFIRMED : STATUS[key];
  let sub = st.sub;
  if (key === 'indexed') {
    sub = it.total
      ? `About ${plural(it.total, 'result')}`
      : it.count
        ? `${it.count}${it.more ? '+' : ''} ${it.count === 1 && !it.more ? 'result' : 'results'} on page 1`
        : 'Results found';
  }
  if (it.private && ['indexed', 'none'].includes(key)) sub += ' · private window';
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
  const primaryValue = it.kind === 'custom' ? customPrimaryValue(it) : '';
  li.className = `res s-${d.group}${primaryValue ? ' s-traffic' : ''}`;
  const label = it.kind === 'custom' ? `${it.target} · ${it.service}` : it.target;
  li.title = `${it.kind === 'custom' ? `${it.url}\n${d.sub}` : `site:${it.target}`}\nClick to ${it.tabId != null ? 'open the tab' : 'open it again'}`;
  const q = li.querySelector('.res-q');
  if (q.dataset.target !== label) {
    q.dataset.target = label;
    q.replaceChildren(...(it.kind === 'custom' ? [label] : queryNode(it.target)));
  }
  li.querySelector('.res-sub').textContent = d.sub;
  const badge = li.querySelector('.badge');
  badge.textContent = d.label;
  badge.title = it.kind === 'custom' && primaryValue ? customMetricSummary(it).join(' · ') : d.label;
  const action = li.querySelector('[data-act="recheck"]');
  if (it.kind === 'custom') {
    action.title = 'Open this URL again';
    action.setAttribute('aria-label', 'Open this URL again');
  } else {
    action.title = 'Check again';
    action.setAttribute('aria-label', 'Check again');
  }
}

function renderResults() {
  const list = results.items.map((it) => ({ it, d: display(it) }));
  const counts = { all: list.length, success: 0, indexed: 0, none: 0, review: 0, pending: 0, idle: 0 };
  for (const { d } of list) counts[d.group]++;
  renderExportFields();

  updatePill();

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
    // @store-cut: not in the Chrome Web Store build (store/build.mjs)
    // what Buster is doing about it (Options → Auto-solve Google's captcha)
    const text =
      c.state === 'solving' ? `Buster is solving it (try ${c.tries} of 2) - the queue goes on by itself.`
      : c.state === 'solved' ? 'Buster solved it - going on…'
      : c.state === 'manual' ? 'Buster couldn’t solve it in 2 tries. Solve it in the tab, then resume.'
      : c.state === 'nobuster' ? 'Queue paused. Solve it in the tab, then resume - or add Buster to solve captchas by itself.'
      : 'Queue paused. Solve it in the tab, then resume.';
    // @store-end
    // @store-only const text = 'Queue paused. Solve it in the tab, then resume.';
    banner.classList.add('warn');
    banner.append(
      icon('warn'),
      h('div', { class: 'b-text' }, h('b', { text: 'Google is asking for a captcha' }), h('span', { text }))
    );
    if (c.state === 'nobuster') banner.append(h('button', { type: 'button', class: 'btn-sm', 'data-act': 'get-buster', text: 'Get Buster' })); // @store-line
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
    return;
  }

  const unconfirmed = results.items.filter((it) => it.state === 'none' && it.unconfirmed).length;
  if (unconfirmed) {
    banner.classList.add('warn');
    banner.append(
      icon('warn'),
      h('div', { class: 'b-text' }, h('b', { text: `${plural(unconfirmed, 'site')} with 0 results, not confirmed` }), h('span', { text: privateOn() ? 'These were searched in this Chrome profile, where Google can show 0 for indexed sites. Check them again: they now open in the private window.' : 'Google can show 0 in this Chrome profile for indexed sites. Turn on the private window and check again.' }))
    );
    if (!privateOn()) banner.append(h('button', { type: 'button', class: 'btn-sm accent', 'data-act': 'allow-private', text: 'Turn on' }));
    banner.hidden = false;
  }
}

function visibleItems() {
  return results.items.filter((it) => filter === 'all' || display(it).group === filter);
}

async function copyResults() {
  const items = visibleItems();
  if (items.some((it) => it.kind === 'custom')) {
    const table = customExportTable(items);
    if (!table.fields.length) {
      toast('Select at least one export field first');
      return;
    }
    const lines = [table.fields.map(({ label }) => label).join('\t')];
    for (const row of table.rows) lines.push(row.join('\t'));
    try {
      await navigator.clipboard.writeText(lines.join('\n'));
    } catch {
      const ta = h('textarea');
      ta.value = lines.join('\n');
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast(`Copied ${plural(table.groups.length, 'domain row')}. Paste into Excel or Sheets`);
    return;
  }
  const lines = [['Site', 'Status', 'Results', 'Engine'].join('\t')];
  for (const it of items) {
    const d = display(it);
    const n = it.state === 'indexed' ? (it.total ?? (it.count != null ? `${it.count}${it.more ? '+' : ''}` : '')) : it.state === 'none' && !it.unconfirmed ? 0 : '';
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
  if (items.some((it) => it.kind === 'custom')) {
    const table = customExportTable(items, true);
    if (!table.fields.length) {
      toast('Select at least one export field first');
      return;
    }
    globalThis.VefogixUsage.track('export-xlsx', table.groups.length);
    const blob = buildXlsx([{
      name: 'Results',
      columns: table.fields.map(({ label, width }) => ({ header: label, width })),
      rows: table.rows,
    }]);
    download(blob, `site-results_${stamp()}.xlsx`);
    toast(`Saved ${plural(table.groups.length, 'domain row')} to Excel`);
    return;
  }
  globalThis.VefogixUsage.track('export-xlsx', items.length);
  const style = { indexed: 'good', none: 'bad', blocked: 'warn', unknown: 'warn', error: 'bad' };
  const rows = items.map((it) => {
    const d = display(it);
    const results = it.state === 'indexed' ? (it.total ?? (it.count != null ? (it.more ? `${it.count}+` : it.count) : '')) : it.state === 'none' && !it.unconfirmed ? 0 : '';
    return [
      { v: it.target, href: `https://${it.target}` },
      { v: d.label, style: it.unconfirmed ? 'warn' : style[it.state] },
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
  for (const b of document.querySelectorAll('.tool-picker button')) b.addEventListener('click', () => setToolMode(b.dataset.tool));

  $('customUrls').addEventListener('input', validateCustomUrlEditor);
  $('saveCustomUrls').addEventListener('click', saveCustomUrls);
  $('resetCustomUrls').addEventListener('click', async () => {
    $('customUrls').value = DEFAULT_CUSTOM_URLS.join('\n');
    validateCustomUrlEditor();
    await saveCustomUrls();
  });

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

  for (const seg of document.querySelectorAll('.seg[data-key]')) {
    seg.addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      const v = seg.dataset.key === 'delay' ? Number(b.dataset.v) : b.dataset.v;
      saveSetting(seg.dataset.key, v);
    });
  }
  for (const sw of document.querySelectorAll('.switch[data-key]')) sw.addEventListener('change', () => saveSetting(sw.dataset.key, sw.checked));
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
  $('exportFieldOptions').addEventListener('click', (e) => {
    const button = e.target.closest('button[data-export-selection]');
    if (!button) return;
    selectedCustomExportFieldKeys = button.dataset.exportSelection === 'all'
      ? new Set(CUSTOM_EXPORT_FIELDS.map(({ key }) => key))
      : new Set();
    renderExportFields();
    saveCustomExportFields();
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
    else if (b.dataset.act === 'get-buster') chrome.tabs.create({ url: BUSTER_URL }); // @store-line
    else if (b.dataset.act === 'allow-private') turnOnPrivate();
    else send({ type: b.dataset.act });
  });

  $('privateAllow').addEventListener('click', turnOnPrivate);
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
    chrome.storage.local.get([
      'settings', 'draft', 'optionsOpen', 'toolMode', 'customUrls',
      'customExportFields', 'customExportFieldsVersion',
    ]),
    chrome.storage.session.get('results'),
    chrome.windows.getCurrent(),
  ]);
  settings = withDefaults(local.settings);
  privateOk = await privateAllowed();
  toolMode = TOOLS.includes(local.toolMode) ? local.toolMode : 'index';
  const customUrlsText = storedCustomUrls(local.customUrls);
  $('customUrls').value = customUrlsText;
  const validFieldKeys = new Set(CUSTOM_EXPORT_FIELDS.map(({ key }) => key));
  const savedFields = Array.isArray(local.customExportFields)
    ? local.customExportFields.filter((key) => validFieldKeys.has(key))
    : null;
  const legacyMetricKeys = new Set(CUSTOM_METRIC_COLUMNS.map(({ key }) => key));
  selectedCustomExportFieldKeys = local.customExportFieldsVersion === CUSTOM_EXPORT_FIELDS_VERSION
    ? new Set(savedFields || CUSTOM_EXPORT_FIELDS.map(({ key }) => key))
    : new Set([
      ...CUSTOM_EXPORT_FIELDS.filter(({ key }) => !legacyMetricKeys.has(key)).map(({ key }) => key),
      ...(savedFields || [...legacyMetricKeys]),
    ]);
  try {
    customTemplates = parseCustomUrlTemplates(customUrlsText);
  } catch (e) {
    customTemplates = [];
    customUrlError = e.message;
  }
  updateCustomUrlStatus();
  results = { items: [], ...session.results };
  windowId = win.id;

  if (!$('input').value) $('input').value = local.draft || ''; // never clobber text typed during start-up
  $('options').open = !!local.optionsOpen;

  blog = createBlogMode({
    $, h, icon, toast, plural, send,
    // Blog options or results changed: the button text, time estimate and Results count follow.
    onChange: () => {
      if (toolMode === 'blog') {
        $('optSummary').textContent = blogSummary();
        if (currentView === 'check') renderInput();
      }
      updatePill();
    },
  });
  await blog.load();

  bind();
  blog.bind();
  blog.renderOptions();
  renderSettings();
  renderInput();
  renderResults();
  blog.render();
  await loadTabs();
  showView((toolMode === 'blog' ? blog.running() : results.running || results.notice) ? 'results' : 'check');
}

init();
