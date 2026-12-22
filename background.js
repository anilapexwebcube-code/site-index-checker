// Service worker: owns the open-tabs queue and the results list.
// The popup only sends commands; the queue keeps running after the popup closes.

import { MAX_ITEMS, parseList, searchUrl, siteQuery, tabTarget, toTarget, withDefaults } from './lib/parse.js';
import { buildCustomUrls, customDataProvider, customTabLimit, parseCustomUrlTemplates, storedCustomUrls } from './lib/custom-urls.js';
import { mergeCustomMetrics } from './lib/custom-metrics.js';
import { clearJob, focusGoogle, startJob, stopJob, syncFull } from './lib/bl-job.js';
import { chainOf, startRedirectLog } from './lib/redirect-log.js';
import { createGoogleTab } from './lib/google-tab.js';
import { openPrivateTab, showPrivateCaptcha, usePrivateWindow } from './lib/private-window.js';
import './lib/vefogix-usage.js';   // usage only (a check ran, how many - never the sites) → Vefogix Studio

globalThis.VefogixUsage.init('index-checker');
chrome.runtime.onInstalled.addListener((d) => globalThis.VefogixUsage.track(d.reason === 'install' ? 'install' : 'update'));

const KEY = 'results';
const MAX_RESULTS = 1000;

// Item states: queued -> opening -> loading -> indexed | none | blocked | unknown | error
// "stopped" = was queued when the user pressed Stop (or a captcha paused the queue).
let state = null; // { items: [], running: false, notice: null | 'blocked' }
let chain = Promise.resolve();
let pumping = false;
let stopRequested = false;
const runs = new Map(); // runId -> { windowId, groupId, size } for the life of this worker

// ---------- state ----------

async function load() {
  if (!state) {
    const stored = (await chrome.storage.session.get(KEY))[KEY];
    state = { items: [], notice: null, ...stored, running: false };
    // A fresh worker has no queue running; leave unfinished work for Resume.
    for (const it of state.items) if (it.state === 'queued' || it.state === 'opening') it.state = 'stopped';
  }
  return state;
}

/** Serialised read-modify-write of the results list. Return `false` from fn to skip saving. */
function update(fn) {
  const run = chain.then(async () => {
    const s = await load();
    const out = fn(s);
    if (out !== false) await chrome.storage.session.set({ [KEY]: s });
    return out;
  });
  chain = run.catch((e) => console.warn('[index-checker]', e));
  return run;
}

async function getSettings() {
  return withDefaults((await chrome.storage.local.get('settings')).settings);
}

const findItem = (s, id) => s.items.find((i) => i.id === id);
// private: the answer came from a private window; unconfirmed: 0 results, but only in this profile
const fresh = { count: null, total: null, more: false, private: false, unconfirmed: false };
const CUSTOM_DATA_LABELS = {
  'ahrefs-traffic': 'Ahrefs traffic',
  'ahrefs-authority': 'Ahrefs authority',
  'moz-domain-analysis': 'Moz metrics',
};
const CUSTOM_METRIC_KEYS = {
  'ahrefs-traffic': ['visits', 'uniqueVisitors', 'pageViews', 'organicTraffic'],
  'ahrefs-authority': ['domainRating', 'backlinks', 'linkingWebsites'],
  'moz-domain-analysis': ['domainAuthority', 'pageAuthority', 'spamScore', 'linkingRootDomains', 'rankingKeywords'],
};

function customDataPermission(provider) {
  if (provider?.startsWith('ahrefs-')) return 'https://*.ahrefs.com/*';
  if (provider === 'moz-domain-analysis') return 'https://moz.com/*';
  return null;
}

async function canReadCustomData(provider) {
  const origin = customDataPermission(provider);
  return origin ? chrome.permissions.contains({ origins: [origin] }).catch(() => false) : false;
}

const customDataProviderOf = (item) => item.dataProvider || customDataProvider(item.url);

/** Progress of the current run, for the popup's bar. Starts over when the queue was idle. */
function addProgress(s, n) {
  if (!pumping || !s.progress) s.progress = { done: 0, total: 0 };
  s.progress.total += n;
}

// ---------- queue ----------

/**
 * entries: [{ target, via }], via = { windowId?, index?, active?, group?, run?, newWindow?, tabId? }.
 * New or re-queued items move to the top of the results list, in the order given.
 */
async function enqueue(entries) {
  if (!entries.length) return 0;
  const { engine } = await getSettings();
  const added = await update((s) => {
    const block = [];
    for (const { target, via } of entries.slice(0, MAX_ITEMS)) {
      let it = s.items.find((i) => i.target === target && i.engine === engine);
      if (it && block.includes(it)) continue;
      if (!it) it = { id: crypto.randomUUID(), target, engine };
      Object.assign(it, { ...fresh, state: 'queued', via, tabId: null });
      block.push(it);
    }
    const ids = new Set(block.map((i) => i.id));
    s.items = [...block, ...s.items.filter((i) => !ids.has(i.id))].slice(0, MAX_RESULTS);
    addProgress(s, block.length);
    return block.length;
  });
  stopRequested = false;
  pump();
  return added;
}

async function pump() {
  if (pumping) return;
  pumping = true;
  await update((s) => void (s.running = true));
  await refreshBadge();
  try {
    while (!stopRequested) {
      const item = await update((s) => {
        const next = s.items.find((i) => i.state === 'queued');
        if (!next) return false;
        next.state = 'opening';
        s.running = true;
        return { ...next };
      });
      if (!item) break;
      await openItem(item);
      await refreshBadge();

      const more = await update((s) => s.items.some((i) => i.state === 'queued') || false);
      if (!more || stopRequested) break;
      await sleep((await getSettings()).delay);
    }
  } finally {
    pumping = false;
    const pending = await update((s) => {
      s.running = false;
      for (const it of s.items) if (it.state === 'opening') it.state = 'stopped';
      return s.items.some((i) => i.state === 'queued');
    });
    await refreshBadge();
    // Something was queued while the previous loop was winding down.
    if (pending && !stopRequested) pump();
  }
}

async function openItem(item) {
  const url = searchUrl(item.target, item.engine);
  const via = item.via || {};
  let tab = null;

  try {
    // A normal tab can't become private: its search opens in the private window instead.
    const inPlace = via.tabId != null && (await chrome.tabs.get(via.tabId)).incognito;
    if (!inPlace && (await usePrivateWindow())) {
      tab = await openPrivateTab(url, { windowId: (await load()).privateWindowId, active: !!via.active });
    }
    if (tab) {
      // opened in the private window
    } else if (via.tabId != null) {
      tab = await chrome.tabs.update(via.tabId, { url });
    } else if (via.newWindow) {
      const run = runs.get(via.run);
      if (run?.windowId != null) {
        tab = await chrome.tabs.create({ windowId: run.windowId, url, active: false }).catch(() => null);
      }
      if (!tab) {
        const win = await chrome.windows.create({ url, focused: true });
        tab = win.tabs[0];
        runs.set(via.run, { windowId: win.id, groupId: null, size: 0 });
      }
    } else {
      const props = { url, active: !!via.active };
      if (via.windowId != null) props.windowId = via.windowId;
      if (via.index != null) props.index = via.index;
      tab = await chrome.tabs.create(props);
    }
  } catch {
    // The original window/tab is gone: fall back to a new tab in the focused window.
    tab = await chrome.tabs.create({ url, active: !!via.active }).catch(() => null);
  }

  await update((s) => {
    const it = findItem(s, item.id);
    if (!it || it.state !== 'opening') return false; // cleared or re-queued meanwhile
    delete it.via;
    if (s.progress) s.progress.done++;
    if (tab?.incognito) s.privateWindowId = tab.windowId;
    if (!tab) return void Object.assign(it, { tabId: null, state: 'error' });
    for (const x of s.items) if (x.tabId === tab.id) x.tabId = null; // a reused tab belongs to the new check
    Object.assign(it, { tabId: tab.id, state: 'loading', at: Date.now() });
  });

  if (tab && via.group) await addToGroup(tab, via.run);
}

async function addToGroup(tab, runId) {
  const run = runs.get(runId) || { size: 0 };
  try {
    let groupId = run.groupId;
    try {
      if (groupId == null) throw new Error('no group yet');
      await chrome.tabs.group({ groupId, tabIds: tab.id });
    } catch {
      groupId = await chrome.tabs.group({ tabIds: tab.id, createProperties: { windowId: tab.windowId } });
      run.size = 0;
    }
    run.groupId = groupId;
    run.size = (run.size || 0) + 1;
    runs.set(runId, run);
    await chrome.tabGroups.update(groupId, { title: `site: ${run.size}`, color: 'blue' });
  } catch {
    // Grouping is cosmetic (e.g. not allowed in this window type); never block opening.
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    const end = Date.now() + ms;
    const tick = () => (stopRequested || Date.now() >= end ? resolve() : setTimeout(tick, 100));
    tick();
  });
}

async function refreshBadge() {
  try {
    const s = await load();
    const left = s.items.filter((i) => i.state === 'queued' || i.state === 'opening').length;
    const text = pumping && left ? String(left) : s.notice ? '!' : '';
    await chrome.action.setBadgeBackgroundColor({ color: s.notice ? '#d97706' : '#2563eb' });
    await chrome.action.setBadgeText({ text });
  } catch {
    // Badge is decoration only.
  }
}

// ---------- actions ----------

async function openTargets(targets, { windowId } = {}) {
  const settings = await getSettings();
  const via = { windowId, group: settings.group, newWindow: settings.newWindow, run: crypto.randomUUID(), active: false };
  if (targets.length) globalThis.VefogixUsage.track('check', targets.length);
  return enqueue(targets.map((target) => ({ target, via })));
}

async function openCustomUrls(msg) {
  if (!Array.isArray(msg.domains) || !msg.domains.length || msg.domains.length > MAX_ITEMS) {
    throw new Error(`Provide between 1 and ${MAX_ITEMS} valid domains.`);
  }
  const domains = msg.domains.map((value) => toTarget(value, { stripWww: false, domainOnly: true }));
  if (domains.some((domain) => !domain)) throw new Error('One or more domains are invalid.');
  const uniqueDomains = [...new Set(domains)];
  const stored = (await chrome.storage.local.get('customUrls')).customUrls;
  const templates = parseCustomUrlTemplates(storedCustomUrls(stored));
  const { engine, group, newWindow, buster, delay } = await getSettings();
  const urls = buildCustomUrls(uniqueDomains, templates, engine);
  const limit = customTabLimit(delay);
  if (urls.length > limit) {
    throw new Error(`This batch exceeds the ${limit}-tab limit for the selected delay. Reduce domains/templates or shorten the delay.`);
  }

  const providers = urls.map(customDataProvider);
  const providerAccess = new Map(
    await Promise.all(
      [...new Set(providers.filter(Boolean))].map(async (provider) => [provider, await canReadCustomData(provider)])
    )
  );
  const items = urls.map((url, index) => {
    const domain = uniqueDomains[Math.floor(index / templates.length)];
    const service = new URL(url).hostname.replace(/^www\./, '');
    const dataProvider = providers[index];
    return {
      id: crypto.randomUUID(),
      kind: 'custom',
      target: domain,
      service,
      url,
      dataProvider,
      state: 'opening',
      tabId: null,
      at: Date.now(),
    };
  });
  await update((s) => {
    s.items = [...items, ...s.items].slice(0, MAX_RESULTS);
  });

  let opened = 0;
  let destinationWindowId = msg.windowId;
  const tabsToGroup = new Map();
  const errors = [];
  const warnings = [];
  const addWarning = (message) => {
    if (warnings.length < 3) warnings.push(message);
  };
  const create = async (url, targetWindowId) =>
    chrome.tabs.create({ url, active: false, ...(Number.isInteger(targetWindowId) ? { windowId: targetWindowId } : {}) });
  const trackTab = async (tab) => {
    if (buster) {
      try {
        await watchCaptchaTab(tab.id);
      } catch (e) {
        addWarning(`Captcha monitoring unavailable: ${String(e?.message || e).slice(0, 100)}`);
      }
    }
    if (group) {
      const tabIds = tabsToGroup.get(tab.windowId) || [];
      tabIds.push(tab.id);
      tabsToGroup.set(tab.windowId, tabIds);
    }
  };
  const markOpened = async (item, tab) => {
    await update((s) => {
      const current = findItem(s, item.id);
      if (!current) return false;
      const provider = customDataProviderOf(current);
      const canRead = providerAccess.get(provider);
      Object.assign(current, {
        tabId: tab.id,
        state: provider ? (canRead ? 'loading' : 'unavailable') : 'success',
        detail: provider
          ? canRead
            ? `Waiting for ${CUSTOM_DATA_LABELS[provider]}…`
            : `Opened; allow ${CUSTOM_DATA_LABELS[provider]} access to read metrics.`
          : 'URL opened successfully',
        metrics: null,
        metric: null,
        value: null,
        at: Date.now(),
      });
    });
  };
  let firstUrlIndex = 0;

  if (newWindow) {
    try {
      const win = await chrome.windows.create({ url: urls[0], focused: true });
      const tab = win.tabs?.[0] || (await chrome.tabs.query({ windowId: win.id }))[0];
      if (!tab?.id) throw new Error('The new window did not return its first tab.');
      destinationWindowId = win.id;
      opened++;
      firstUrlIndex = 1;
      await markOpened(items[0], tab);
      await trackTab(tab);
    } catch (e) {
      addWarning(`Could not create a new window; using the current window. ${String(e?.message || e).slice(0, 100)}`);
    }
  }

  for (let i = firstUrlIndex; i < urls.length; i++) {
    if (delay && i > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const url = urls[i];
    let tab = null;
    let failureReason = '';
    try {
      tab = await create(url, destinationWindowId);
    } catch (e) {
      failureReason = String(e?.message || e).slice(0, 160);
      if (Number.isInteger(destinationWindowId)) {
        try {
          tab = await create(url);
          if (tab) addWarning('A tab could not be placed in the selected window; it was opened in the current window.');
        } catch (fallbackError) {
          e = fallbackError;
          failureReason = String(e?.message || e).slice(0, 160);
        }
      }
      if (!tab && errors.length < 3) errors.push(String(e?.message || e).slice(0, 160));
    }
    if (tab) {
      opened++;
      await markOpened(items[i], tab);
      await trackTab(tab);
    } else {
      await update((s) => {
        const current = findItem(s, items[i].id);
        if (current) Object.assign(current, { state: 'error', detail: failureReason || 'The URL tab could not be opened.', at: Date.now() });
      });
    }
  }
  for (const [provider, canRead] of providerAccess) {
    if (!canRead) addWarning(`${CUSTOM_DATA_LABELS[provider]} extraction needs page access; its URLs were still opened.`);
  }
  for (const [windowId, tabIds] of tabsToGroup) {
    try {
      const groupId = await chrome.tabs.group({ tabIds, createProperties: { windowId } });
      await chrome.tabGroups.update(groupId, { title: 'Custom URLs', color: 'blue' });
    } catch (e) {
      addWarning(`Could not group tabs: ${String(e?.message || e).slice(0, 100)}`);
    }
  }
  return { opened, failed: urls.length - opened, total: urls.length, errors, warnings };
}

/** Reloads tabs in place as site: searches. Duplicates, pinned and non-website tabs are skipped. */
async function convertTabsIn(scope, windowId) {
  const settings = await getSettings();
  const tabs = await chrome.tabs.query(scope === 'all' ? { windowId } : { windowId, highlighted: true });
  const seen = new Set();
  const entries = [];
  for (const tab of tabs) {
    if (scope === 'all' && tab.pinned) continue;
    const target = tabTarget(tab.url || tab.pendingUrl, settings); // pendingUrl: first load still in flight
    if (!target || seen.has(target)) continue;
    seen.add(target);
    entries.push({ target, via: { tabId: tab.id } });
  }
  return enqueue(entries);
}

async function stop() {
  stopRequested = true;
  await update((s) => {
    s.captchaPause = false; // the user stopped it: a solved captcha doesn't start it again
    s.running = false; // the loop exits after its current step; show "stopped" right away
    for (const it of s.items) if (it.state === 'queued') it.state = 'stopped';
  });
  await refreshBadge();
}

async function resume() {
  await update((s) => {
    s.notice = null;
    s.captchaPause = false;
    const stopped = s.items.filter((it) => it.state === 'stopped');
    for (const it of stopped) it.state = 'queued';
    addProgress(s, stopped.length);
  });
  stopRequested = false;
  pump();
}

async function focusItem(id) {
  const it = findItem(await load(), id);
  if (!it) return;
  if (it.tabId != null) {
    try {
      const tab = await chrome.tabs.update(it.tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return;
    } catch {
      // Tab is gone; reopen below.
    }
  }
  if (it.kind === 'custom') {
    const tab = await chrome.tabs.create({ url: it.url, active: true });
    const provider = customDataProviderOf(it);
    const canRead = provider ? await canReadCustomData(provider) : false;
    await update((s) => {
      const current = findItem(s, id);
      if (current) Object.assign(current, {
        tabId: tab.id,
        state: provider ? (canRead ? 'loading' : 'unavailable') : 'success',
        detail: provider
          ? canRead
            ? `Waiting for ${CUSTOM_DATA_LABELS[provider]}…`
            : `Opened; allow ${CUSTOM_DATA_LABELS[provider]} access to read metrics.`
          : 'URL opened successfully',
        metrics: null,
        metric: null,
        value: null,
        at: Date.now(),
      });
    });
    return;
  }
  await enqueue([{ target: it.target, via: { active: true } }]);
}

async function recheck(id) {
  const it = findItem(await load(), id);
  if (!it) return;
  if (it.kind === 'custom') {
    const provider = customDataProviderOf(it);
    const canRead = provider ? await canReadCustomData(provider) : false;
    try {
      const tab = it.tabId != null
        ? await chrome.tabs.update(it.tabId, { url: it.url })
        : await chrome.tabs.create({ url: it.url, active: false });
      await update((s) => {
        const current = findItem(s, id);
        if (current) Object.assign(current, {
          tabId: tab.id,
          state: provider ? (canRead ? 'loading' : 'unavailable') : 'success',
          detail: provider
            ? canRead
              ? `Waiting for ${CUSTOM_DATA_LABELS[provider]}…`
              : `Opened; allow ${CUSTOM_DATA_LABELS[provider]} access to read metrics.`
            : 'URL opened successfully',
          metrics: null,
          metric: null,
          value: null,
          at: Date.now(),
        });
      });
    } catch (e) {
      await update((s) => {
        const current = findItem(s, id);
        if (current) Object.assign(current, {
          state: 'error',
          detail: String(e?.message || e),
          metrics: null,
          metric: null,
          value: null,
          at: Date.now(),
        });
      });
    }
    return;
  }
  // A result from a normal tab moves to the private window when that option is on.
  const open = it.tabId != null ? await chrome.tabs.get(it.tabId).catch(() => null) : null;
  if (open && (open.incognito || !(await usePrivateWindow()))) {
    try {
      await chrome.tabs.update(it.tabId, { url: searchUrl(it.target, it.engine) });
      await update((s) => {
        const x = findItem(s, id);
        if (x) Object.assign(x, { ...fresh, state: 'loading', at: Date.now() });
      });
      return;
    } catch {
      // Tab is gone; reopen below.
    }
  }
  await enqueue([{ target: it.target, via: { active: false } }]);
}

function customPageMatches(provider, value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return false;
    if (provider === 'moz-domain-analysis') return url.hostname === 'moz.com' && url.pathname.startsWith('/domain-analysis');
    const ahrefs = url.hostname === 'ahrefs.com' || url.hostname.endsWith('.ahrefs.com');
    if (!ahrefs) return false;
    if (provider === 'ahrefs-authority') return url.pathname.startsWith('/website-authority-checker');
    return provider === 'ahrefs-traffic' && url.pathname.startsWith('/traffic-checker');
  } catch {
    return false;
  }
}

function primaryCustomMetric(provider, metrics) {
  const keys = {
    'ahrefs-traffic': ['visits', 'organicTraffic', 'uniqueVisitors', 'pageViews'],
    'ahrefs-authority': ['domainRating', 'backlinks', 'linkingWebsites'],
    'moz-domain-analysis': ['domainAuthority', 'pageAuthority', 'spamScore', 'linkingRootDomains', 'rankingKeywords'],
  }[provider] || [];
  const labels = {
    visits: 'Visits',
    organicTraffic: 'Organic traffic',
    uniqueVisitors: 'Unique visitors',
    pageViews: 'Page views',
    domainRating: 'DR',
    domainAuthority: 'DA',
    pageAuthority: 'PA (home)',
    spamScore: 'Spam Score',
    backlinks: 'Backlinks',
    linkingWebsites: 'Linking websites',
    linkingRootDomains: 'Linking root domains',
    rankingKeywords: 'Ranking keywords',
  };
  const key = keys.find((candidate) => metrics[candidate]);
  return key ? { metric: labels[key], value: metrics[key] } : null;
}

async function onCustomMetrics(msg, tab, senderUrl, provider, allowAhrefsRedirect = false) {
  let validPage = customPageMatches(provider, senderUrl);
  if (!validPage && allowAhrefsRedirect && provider === 'ahrefs-traffic' && !msg.metrics) {
    try {
      const url = new URL(senderUrl);
      validPage = url.protocol === 'https:' && (url.hostname === 'ahrefs.com' || url.hostname.endsWith('.ahrefs.com'));
    } catch {
      validPage = false;
    }
  }
  if (tab?.id == null || !validPage) return false;
  return update((s) => {
    const item = s.items.find((candidate) => {
      return candidate.kind === 'custom' && candidate.tabId === tab.id && customDataProviderOf(candidate) === provider;
    });
    if (!item || !['loading', 'unavailable', 'success'].includes(item.state)) return false;
    const reportedDomain = msg.domain ? toTarget(msg.domain, { stripWww: false, domainOnly: true }) : null;
    if (msg.domain && (!reportedDomain || reportedDomain.toLowerCase() !== item.target.toLowerCase())) return false;
    const metrics = mergeCustomMetrics(item.metrics, msg.metrics, CUSTOM_METRIC_KEYS[provider] || []);
    if (provider === 'ahrefs-traffic' && !Object.keys(metrics).length && typeof msg.metric === 'string' && typeof msg.value === 'string') {
      const legacyKey = {
        Visits: 'visits',
        'Unique visitors': 'uniqueVisitors',
        'Page views': 'pageViews',
        'Organic traffic': 'organicTraffic',
      }[msg.metric];
      if (legacyKey && /^\d[\d,.]*\s*[KMB]?$/i.test(msg.value.trim())) metrics[legacyKey] = msg.value.trim().slice(0, 40);
    }
    const primary = primaryCustomMetric(provider, metrics);
    if (primary) {
      Object.assign(item, {
        state: 'success',
        metrics,
        ...primary,
        detail: `${CUSTOM_DATA_LABELS[provider]} data read`,
        at: Date.now(),
      });
    } else {
      Object.assign(item, {
        state: 'unavailable',
        detail: String(msg.reason || `${CUSTOM_DATA_LABELS[provider]} did not show readable metrics.`).slice(0, 180),
        metrics: null,
        metric: null,
        value: null,
        at: Date.now(),
      });
    }
  });
}

async function onCustomTraffic(msg, tab) {
  let url;
  try {
    url = new URL(msg.url || '');
  } catch {
    return false;
  }
  const ahrefs = url.protocol === 'https:' && (url.hostname === 'ahrefs.com' || url.hostname.endsWith('.ahrefs.com'));
  if (!ahrefs) return false;
  if (msg.metrics && !url.pathname.startsWith('/traffic-checker')) return false;
  return onCustomMetrics(msg, tab, msg.url, 'ahrefs-traffic', true);
}

async function customAuthorityReady(msg, sender) {
  const tabId = sender.tab?.id;
  if (tabId == null || !customPageMatches('ahrefs-authority', sender.url || '')) return false;
  return update((s) => {
    const item = s.items.find((candidate) => {
      return candidate.kind === 'custom' && candidate.tabId === tabId && customDataProviderOf(candidate) === 'ahrefs-authority';
    });
    if (!item || item.state !== 'loading') return false;
    const reportedDomain = msg.domain ? toTarget(msg.domain, { stripWww: false, domainOnly: true }) : null;
    if (msg.domain && (!reportedDomain || reportedDomain.toLowerCase() !== item.target.toLowerCase())) return false;
    return true;
  });
}

async function customTrafficReady(msg, sender) {
  const tabId = sender.tab?.id;
  if (tabId == null || !customPageMatches('ahrefs-traffic', sender.url || '')) return false;
  return update((s) => {
    const item = s.items.find((candidate) => {
      return candidate.kind === 'custom' && candidate.tabId === tabId && customDataProviderOf(candidate) === 'ahrefs-traffic';
    });
    if (!item || item.state !== 'loading') return false;
    const reportedDomain = msg.domain ? toTarget(msg.domain, { stripWww: false, domainOnly: true }) : null;
    if (msg.domain && (!reportedDomain || reportedDomain.toLowerCase() !== item.target.toLowerCase())) return false;
    return true;
  });
}

async function closeTabs(ids) {
  const want = new Set(ids);
  const tabIds = (await load()).items.filter((i) => want.has(i.id) && i.tabId != null).map((i) => i.tabId);
  if (tabIds.length) await chrome.tabs.remove(tabIds).catch(() => {});
  return tabIds.length;
}

const DASHBOARD = chrome.runtime.getURL('dashboard/dashboard.html');
const BLOG = chrome.runtime.getURL('blog/blog.html');

/** Opens (or focuses) a full-page tool; hosts are handed over through storage. */
async function openTool(page, inboxKey, hosts = [], run = false, background = false, fresh = false) {
  if (hosts.length) {
    const prev = (await chrome.storage.local.get(inboxKey))[inboxKey];
    // fresh: a new batch from the popup replaces the old results instead of joining them.
    const merged = fresh ? [...new Set(hosts)] : [...new Set([...(prev?.hosts || []), ...hosts])];
    await chrome.storage.local.set({ [inboxKey]: { hosts: merged, run: run || !!prev?.run, fresh: fresh || !!prev?.fresh, at: Date.now() } });
  }
  const tabs = await chrome.tabs.query({});
  // The two tools link to each other, so either page may be the one that is open.
  const tab = tabs.find((t) => (t.url || t.pendingUrl || '').startsWith(page));
  // background: the popup stays open and shows the results itself, so the tool's tab works unseen.
  if (tab) {
    if (background) return groupToolTab(tab, false);
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else if (background) {
    // Started from the popup: its "Open in a new window" and "Group tabs" options decide where the
    // tool's tab goes. The tool opens its own Google tab right next to it (same window, same group).
    const { newWindow } = await getSettings();
    if (newWindow) {
      try {
        await chrome.windows.create({ url: page, focused: false });
        return;
      } catch {
        // no new window (kiosk, policy): fall back to a tab here
      }
    }
    await groupToolTab(await chrome.tabs.create({ url: page, active: false }), newWindow);
  } else {
    await chrome.tabs.create({ url: page, active: true });
  }
}

/** Puts the Blog Checker tab in a "Blog check" tab group when the popup's Group tabs option is on. */
async function groupToolTab(tab, newWindow) {
  const { group } = await getSettings();
  if (!group || newWindow || tab.groupId > -1) return;
  try {
    const groupId = await chrome.tabs.group({ tabIds: tab.id, createProperties: { windowId: tab.windowId } });
    await chrome.tabGroups.update(groupId, { title: 'Blog check', color: 'purple' });
  } catch {
    // grouping is a nicety: not every window type allows it
  }
}

const openDashboard = (hosts, run) => openTool(DASHBOARD, 'auditInbox', hosts, run);
const openBlog = (hosts, run, background, fresh) => openTool(BLOG, 'blogInbox', hosts, run, background, fresh);

const hostFrom = (url) => toTarget(url, { stripWww: false, domainOnly: true })?.replace(/^\*\./, '') || null;

async function clearResults() {
  stopRequested = true;
  await update((s) => {
    s.items = [];
    s.notice = null;
    s.progress = null;
  });
  await refreshBadge();
}

// ---------- reports from the search page ----------

function normQuery(q) {
  let s = String(q || '');
  try {
    s = decodeURIComponent(s);
  } catch {
    // keep as is
  }
  return s.replace(/^site:\s*/i, '').replace(/\/+$/, '').trim().toLowerCase();
}

async function onSerpResult(msg, tab) {
  if (tab?.id == null) return;
  const blocked = msg.state === 'blocked';
  if (!blocked) await forgetCaptcha(tab.id);
  let goOn = false;
  const paused = await update((s) => {
    const it = s.items.find((i) => i.tabId === tab.id);
    if (!it || it.state === 'queued' || it.state === 'opening') return false;
    if (!blocked && normQuery(msg.q) !== normQuery(siteQuery(it.target))) return false; // user searched something else
    const autoSolved = !blocked && (it.captcha?.state === 'solving' || it.captcha?.state === 'solved'); // @store-line
    // @store-only const autoSolved = false; // the user solves captchas: the queue waits for Resume
    if (!blocked) delete it.captcha;
    Object.assign(it, { ...fresh, state: msg.state, count: msg.count ?? null, total: msg.total ?? null, more: !!msg.more, private: !!tab.incognito, at: Date.now() });
    if (msg.state === 'none' && it.engine === 'google' && !tab.incognito) it.unconfirmed = true;
    if (blocked) showPrivateCaptcha(tab);

    if (blocked && pumping) {
      // Hammering Google after a captcha only makes it worse: pause the rest.
      s.notice = 'blocked';
      s.captchaPause = true;
      for (const x of s.items) if (x.state === 'queued') x.state = 'stopped';
      return true;
    }
    if (!s.items.some((x) => x.state === 'blocked')) {
      s.notice = null;
      // solved automatically, the paused queue goes on (one the user solved waits for Resume) // @store-line
      goOn = autoSolved && !!s.captchaPause;
    }
    return undefined;
  });
  if (paused === true) stopRequested = true;
  await refreshBadge();
  if (goOn) await resume();
}

// @store-cut: not in the Chrome Web Store build (store/build.mjs)
// ---------- captcha: the free Buster extension solves it ----------
// Two tries per captcha in all; then Buster leaves it to the user (it never fights them for it).
// Buster (and reCAPTCHA) only answer a real click, so the click goes through the debugger: a short
// "started debugging this browser" bar shows while it clicks. Only on Google's /sorry page, only in
// a tab this extension opened (the queue's tabs, the site audit's Google tab).
const BUSTER_TRIES = 2;
const BUSTER_CLICKS = 6; // per try: the checkbox, audio, reload, Buster's button - with room to spare
// @store-end
// @store-only // ---------- captcha: the user solves it in the tab, then resumes ----------
const WATCH = 'captchaTabs'; // other pages' search tabs (the site audit): tabId -> { tries, state, clicks }
const SORRY = /^https:\/\/www\.google\.[a-z.]+\/sorry\//i;

async function watchedTabs() {
  return (await chrome.storage.session.get(WATCH))[WATCH] || {};
}
async function forgetCaptcha(tabId, unwatch = false) {
  const w = await watchedTabs();
  if (!(tabId in w)) return;
  if (unwatch) delete w[tabId];
  else w[tabId] = {}; // still watched; the next captcha gets two fresh tries
  await chrome.storage.session.set({ [WATCH]: w });
}

async function watchCaptchaTab(tabId) {
  const w = await watchedTabs();
  w[tabId] = {};
  await chrome.storage.session.set({ [WATCH]: w });
}

/** fn(captcha) on this tab's captcha record (a queue item's, else a watched tab's); its result, or null. */
async function withCaptcha(tabId, fn) {
  let hit = false;
  const out = await update((s) => {
    const it = s.items.find((i) => i.tabId === tabId && i.state === 'blocked');
    if (!it) return false;
    hit = true;
    return fn(it.captcha || (it.captcha = { tries: 0 }));
  });
  if (hit) return out;
  const w = await watchedTabs();
  if (!(tabId in w)) return null;
  const r = fn(w[tabId]);
  await chrome.storage.session.set({ [WATCH]: w });
  return r;
}

// @store-cut: not in the Chrome Web Store build (store/build.mjs)
async function onCaptcha(msg, sender) {
  const tabId = sender.tab?.id;
  if (tabId == null || sender.frameId !== 0 || !SORRY.test(sender.url || '')) return null;
  if (sender.tab.incognito) return { go: false }; // in the private window the user solves it

  if (msg.step === 'start') {
    if (!(await getSettings()).buster) return { go: false };
    const attempt = await withCaptcha(tabId, (c) => {
      if ((c.tries || 0) >= BUSTER_TRIES || c.state === 'nobuster') return false;
      c.tries = (c.tries || 0) + 1;
      c.state = 'solving';
      c.clicks = 0;
      return c.tries;
    });
    if (!attempt) return { go: false };
    await chrome.tabs.update(tabId, { active: true }).catch(() => {}); // a captcha is solved in view
    await refreshBadge();
    return { go: true, attempt, of: BUSTER_TRIES };
  }

  if (msg.step === 'click') {
    const x = Number(msg.x);
    const y = Number(msg.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > 10000 || y > 10000) return false;
    const ok = await withCaptcha(tabId, (c) => {
      if (c.state !== 'solving' || (c.clicks || 0) >= BUSTER_CLICKS) return false;
      c.clicks = (c.clicks || 0) + 1;
      return true;
    });
    return ok ? trustedClick(tabId, x, y) : false;
  }

  if (msg.step === 'result') {
    await withCaptcha(tabId, (c) => {
      if (c.state !== 'solving') return false;
      c.state = msg.outcome === 'solved' ? 'solved' : msg.outcome === 'nobuster' ? 'nobuster' : c.tries >= BUSTER_TRIES ? 'manual' : 'retry';
    });
    await refreshBadge();
    return true;
  }
  return null;
}

/** A real mouse click at (x, y) - CSS pixels of the tab's viewport - through the debugger. */
async function trustedClick(tabId, x, y) {
  const target = { tabId };
  try {
    await chrome.debugger.attach(target, '1.3');
  } catch {
    return false; // DevTools (or another debugger) is open on that tab
  }
  try {
    const at = { x: Math.round(x), y: Math.round(y) };
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount: 1 });
    await chrome.debugger.sendCommand(target, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount: 1 });
    return true;
  } catch {
    return false;
  } finally {
    await chrome.debugger.detach(target).catch(() => {});
  }
}
// @store-end
// @store-only async function onCaptcha() {
// @store-only   return { go: false };
// @store-only }

// ---------- wiring ----------

const handlers = {
  serp: (msg, sender) => onSerpResult(msg, sender.tab),
  'custom-traffic': (msg, sender) => onCustomTraffic({ ...msg, url: sender.url }, sender.tab),
  'custom-seo-metrics': (msg, sender) => onCustomMetrics(msg, sender.tab, sender.url, msg.provider),
  'custom-traffic-ready': (msg, sender) => customTrafficReady(msg, sender),
  'custom-authority-ready': (msg, sender) => customAuthorityReady(msg, sender),
  captcha: (msg, sender) => onCaptcha(msg, sender),
  // the site audit's own Google tab: its captcha is watched too
  'captcha-watch': async (msg, sender) => {
    if (!sender.url?.startsWith(chrome.runtime.getURL('')) || !Number.isInteger(msg.tabId)) return false;
    await watchCaptchaTab(msg.tabId);
    return true;
  },
  open: (msg) => openTargets(msg.targets || [], { windowId: msg.windowId }),
  'open-custom': (msg) => openCustomUrls(msg),
  convert: (msg) => convertTabsIn(msg.scope, msg.windowId),
  stop: () => stop(),
  resume: () => resume(),
  clear: () => clearResults(),
  focus: (msg) => focusItem(msg.id),
  recheck: (msg) => recheck(msg.id),
  'close-tabs': (msg) => closeTabs(msg.ids || []),
  'open-dashboard': (msg) => openDashboard(msg.hosts || [], !!msg.run),
  'open-blog': (msg) => openBlog(msg.hosts || [], !!msg.run, !!msg.background, !!msg.fresh),
  // A wait for extension pages working in a background tab, where Chrome slows their own timers.
  // Broken Link Checker popup: the check runs here so it survives the popup closing.
  'bl-start': (msg) => {
    startRedirectLog();
    globalThis.VefogixUsage.track(`broken-popup-${msg.kind}`, (msg.inputs || msg.links || []).length);
    startJob(msg, { chainOf, createGoogleTab });
    return true;
  },
  'bl-stop': () => stopJob(),
  'bl-clear': () => clearJob(),
  'bl-sync': () => syncFull(),
  'bl-google': () => focusGoogle(),
  sleep: (msg) => new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(Number(msg.ms) || 0, 0), 15000))),
};

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const handler = handlers[msg?.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(msg, sender))
    .then(
      (result) => sendResponse({ ok: true, result }),
      (e) => sendResponse({ ok: false, error: String(e?.message || e) })
    );
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  forgetCaptcha(tabId, true).catch(() => {});
  update((s) => {
    let hit = false;
    for (const it of s.items) {
      if (it.tabId !== tabId) continue;
      it.tabId = null;
      if (it.kind === 'custom' && it.state === 'loading') {
        it.state = 'unavailable';
        it.detail = 'The tab closed before Ahrefs returned traffic data.';
      } else if (it.state === 'loading') it.state = 'unknown';
      hit = true;
    }
    return hit ? undefined : false;
  });
});

chrome.tabs.onReplaced.addListener((added, removed) => {
  update((s) => {
    const it = s.items.find((i) => i.tabId === removed);
    if (!it) return false;
    it.tabId = added;
  });
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'check-current-tab') return;
  const windowId = tab?.windowId ?? (await chrome.windows.getLastFocused()).id;
  await convertTabsIn('selected', windowId);
});

// ---------- context menu ----------

const WEB = ['http://*/*', 'https://*/*'];

function createMenus() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'page', title: 'Check indexing – this page', contexts: ['page'], documentUrlPatterns: WEB });
    chrome.contextMenus.create({ id: 'domain', title: 'Check indexing – whole domain', contexts: ['page'], documentUrlPatterns: WEB });
    chrome.contextMenus.create({ id: 'link', title: 'Check indexing – this link', contexts: ['link'], targetUrlPatterns: WEB });
    chrome.contextMenus.create({ id: 'selection', title: 'Check indexing – selected domains', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'sep', type: 'separator', contexts: ['page', 'link', 'selection'] });
    chrome.contextMenus.create({ id: 'audit-page', title: 'Full site audit – this site', contexts: ['page'], documentUrlPatterns: WEB });
    chrome.contextMenus.create({ id: 'audit-link', title: 'Full site audit – this link', contexts: ['link'], targetUrlPatterns: WEB });
    chrome.contextMenus.create({ id: 'audit-selection', title: 'Full site audit – selected domains', contexts: ['selection'] });
    chrome.contextMenus.create({ id: 'sep-blog', type: 'separator', contexts: ['page', 'link', 'selection'] });
    chrome.contextMenus.create({ id: 'blog-page', title: 'Blog check – this site', contexts: ['page'], documentUrlPatterns: WEB });
    chrome.contextMenus.create({ id: 'blog-link', title: 'Blog check – this link', contexts: ['link'], targetUrlPatterns: WEB });
    chrome.contextMenus.create({ id: 'blog-selection', title: 'Blog check – selected domains', contexts: ['selection'] });
  });
}

chrome.runtime.onInstalled.addListener(createMenus);
chrome.runtime.onStartup.addListener(refreshBadge);

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const [tool, scope] = String(info.menuItemId).split('-');
  if (tool === 'audit' || tool === 'blog') {
    const hosts =
      scope === 'selection'
        ? parseList(info.selectionText, { stripWww: false, domainOnly: true }).items.map((t) => t.replace(/^\*\./, ''))
        : [hostFrom(scope === 'link' ? info.linkUrl : info.pageUrl || tab?.url)].filter(Boolean);
    if (hosts.length) await (tool === 'blog' ? openBlog : openDashboard)(hosts, true);
    return;
  }
  const settings = await getSettings();
  const beside = tab ? { windowId: tab.windowId, index: tab.index + 1, active: true } : { active: true };

  if (info.menuItemId === 'selection') {
    const { items } = parseList(info.selectionText, settings);
    if (items.length === 1) await enqueue([{ target: items[0], via: beside }]);
    else if (items.length) await openTargets(items, { windowId: tab?.windowId });
    return;
  }

  const source = info.menuItemId === 'link' ? info.linkUrl : info.pageUrl || tab?.url;
  const target = toTarget(source, info.menuItemId === 'domain' ? { ...settings, domainOnly: true } : settings);
  if (target) await enqueue([{ target, via: beside }]);
});

// ---------- Dofollow Nofollow Checker: DO / NO badges on links ----------
// The badge script is registered only while the user has badges switched on AND has granted
// access to websites, so the extension's install-time permissions stay as they were.

const DFNF_KEY = 'dfnf:overlay';
const DFNF_SCRIPT = 'dfnf-overlay';
const DFNF_FILES = ['dofollow/core.js', 'dofollow/overlay.js'];
const DFNF_MATCHES = ['http://*/*', 'https://*/*'];

let dfnfQueue = Promise.resolve();
function syncBadges() {
  dfnfQueue = dfnfQueue.then(async () => {
    try {
      const cfg = (await chrome.storage.local.get(DFNF_KEY))[DFNF_KEY] || {};
      const want = !!cfg.enabled && (await chrome.permissions.contains({ origins: ['<all_urls>'] }));
      const have = (await chrome.scripting.getRegisteredContentScripts({ ids: [DFNF_SCRIPT] })).length > 0;
      if (want && !have) {
        await chrome.scripting.registerContentScripts([
          { id: DFNF_SCRIPT, js: DFNF_FILES, matches: DFNF_MATCHES, runAt: 'document_idle', persistAcrossSessions: true },
        ]);
        // Pages that are already open get their badges now, without a reload.
        for (const tab of await chrome.tabs.query({ url: DFNF_MATCHES })) {
          chrome.scripting.executeScript({ target: { tabId: tab.id }, files: DFNF_FILES }).catch(() => {});
        }
      } else if (!want && have) {
        await chrome.scripting.unregisterContentScripts({ ids: [DFNF_SCRIPT] });
      }
    } catch { /* scripting unavailable or tab gone: try again on the next change */ }
  });
  return dfnfQueue;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes[DFNF_KEY]) syncBadges();
});
chrome.permissions.onAdded.addListener(syncBadges);
chrome.permissions.onRemoved.addListener(syncBadges);
chrome.runtime.onInstalled.addListener(syncBadges);
chrome.runtime.onStartup.addListener(syncBadges);

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-badges') return;
  const cfg = (await chrome.storage.local.get(DFNF_KEY))[DFNF_KEY] || {};
  await chrome.storage.local.set({ [DFNF_KEY]: { ...cfg, enabled: !cfg.enabled } });
});
