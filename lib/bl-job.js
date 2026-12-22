// Broken Link Checker job for the popup. Runs in the service worker, so it keeps going after the
// popup closes. Two copies of its results are kept:
//   - `bl:job` in chrome.storage.session: a summary and the rows the popup draws,
//   - `bl:popup-full` in chrome.storage.local: every page, URL and link in the full page's own
//     format, so "Full checker" opens exactly the same results instead of checking again.
//
// Three kinds: 'page' (the links the popup read from the open tab), 'urls' (a pasted list) and
// 'crawl' (a whole domain). Broken blog links then get a verified new post (lib/suggest.js).

import { createChecker, createRun, hostOf, sameSite, urlKey } from './links.js';
import { suggestReplacements } from './suggest.js';

export { isBlogLink, pickPost, topicWords } from './suggest.js';

export const JOB_KEY = 'bl:job';
export const FULL_KEY = 'bl:popup-full';
const MAX_ITEMS = 5000; // rows kept for the popup; every row is always in the full copy
const FULL_EVERY = 15000;

let job = null; // { id, ctrl, run, state, targets: Map, pages: Map, links: [] }
let flushTimer = 0;

const now = () => Date.now();

// ---------- state ----------

function blank(kind, label) {
  return {
    id: `${now().toString(36)}`,
    kind,
    label,
    running: true,
    stopped: false,
    phase: 'checking', // checking | suggesting | done
    startedAt: now(),
    finishedAt: 0,
    progress: { done: 0, total: 0, pages: 0, pagesTotal: 0, sites: 0, sitesTotal: 0 },
    counts: { broken: 0, soft: 0, redirect: 0, unverified: 0, ok: 0, unchecked: 0 },
    items: [],
    total: 0, // rows in the full copy; more than items.length when the popup list was cut
    log: '',
    captcha: false,
    options: {},
  };
}

function flush(immediate = false) {
  if (!job) return;
  clearTimeout(flushTimer);
  const mine = job;
  const write = () => mine === job && chrome.storage.session.set({ [JOB_KEY]: mine.state }).catch(() => {});
  if (immediate) return write();
  flushTimer = setTimeout(write, 600);
}

/** The full results, in the format brokenlinks/app.js saves and restores. */
function fullCopy(mine) {
  const s = mine.state;
  const strip = ({ state, ...t }) => ({ ...t, state: t.result ? 'done' : 'queued' });
  return {
    v: 1,
    fromPopup: s.id,
    mode: s.kind === 'page' ? 'pages' : s.kind,
    inputs: mine.inputs || [],
    startedAt: s.startedAt,
    finishedAt: s.finishedAt || 0,
    stopped: s.stopped,
    running: s.running,
    pages: [...mine.pages.values()].map(({ ids, ...p }) => ({ ...p })),
    targets: [...mine.targets.values()].map(strip),
    links: mine.links,
  };
}

async function saveFull(mine) {
  if (mine !== job) return;
  await chrome.storage.local.set({ [FULL_KEY]: fullCopy(mine) }).catch(() => {});
}

// Unchecked when stopped: "busy" while running, "unchecked" after.
const catOf = (r, running) => (!r ? (running ? 'busy' : 'unchecked') : r.cat === 'blocked' || r.cat === 'error' || r.cat === 'skipped' ? 'unverified' : r.cat);

/** One popup row for a target. */
function itemOf(t, running, ref) {
  const r = t.result;
  return {
    url: t.url,
    kind: t.kinds?.[0] || 'link',
    cat: catOf(r, running),
    code: r?.code ?? null,
    reason: r ? r.reason || '' : running ? '' : 'Not checked (the check was stopped)',
    finalUrl: r?.finalUrl && urlKey(r.finalUrl) !== t.key ? r.finalUrl : '',
    dead: !!r?.dead,
    available: r?.available ?? null,
    text: ref?.text || '',
    page: ref?.page || '',
    refs: ref?.refs || 0,
    blog: !!t.blog,
    suggestion: t.suggestion || null,
    suggestNote: t.suggestNote || '',
  };
}

const ORDER = { broken: 0, soft: 1, unverified: 2, unchecked: 3, redirect: 4, busy: 5, ok: 6 };

/** Every row of a full copy (bl:popup-full), working URLs included: for exports. */
export function rowsFromFull(full) {
  const pages = new Map((full?.pages || []).map((p) => [p.key, p]));
  const refs = new Map();
  for (const l of full?.links || []) {
    const k = urlKey(l.url);
    const r = refs.get(k);
    if (r) r.refs += l.n || 1;
    else refs.set(k, { text: l.text, page: pages.get(l.page)?.url || l.page, refs: l.n || 1 });
  }
  const rows = (full?.targets || []).map((t) => itemOf(t, !!full.running, refs.get(t.key)));
  return rows.sort((a, b) => ORDER[a.cat] - ORDER[b.cat]);
}

/** Rebuilds the popup rows and counts from the targets (every target is counted). */
function snapshot(mine) {
  const s = mine.state;
  const running = s.running;
  const counts = { broken: 0, soft: 0, redirect: 0, unverified: 0, ok: 0, unchecked: 0 };
  let done = 0;
  for (const t of mine.targets.values()) {
    const c = catOf(t.result, running);
    if (t.result) done++;
    if (counts[c] != null) counts[c]++;
  }
  // A crawl finds thousands of working URLs: the popup lists the rest, the counts cover all.
  const listOk = s.kind !== 'crawl';
  const refs = new Map();
  for (const l of mine.links) {
    const k = urlKey(l.url);
    const r = refs.get(k);
    if (r) r.refs += l.n || 1;
    else refs.set(k, { text: l.text, page: mine.pages.get(l.page)?.url || l.page, refs: l.n || 1 });
  }
  const rows = [];
  for (const t of mine.targets.values()) {
    const c = catOf(t.result, running);
    if (c === 'ok' && !listOk) continue;
    rows.push(itemOf(t, running, refs.get(t.key)));
  }
  rows.sort((a, b) => ORDER[a.cat] - ORDER[b.cat]);
  s.counts = counts;
  s.total = rows.length;
  s.items = rows.slice(0, MAX_ITEMS);
  s.progress = { ...s.progress, done, total: mine.targets.size };
  if (mine.run) {
    s.progress.pages = [...mine.pages.values()].filter((p) => p.state === 'done').length;
    s.progress.pagesTotal = mine.pages.size;
  }
}

// ---------- running ----------

/**
 * msg: { kind: 'page' | 'urls' | 'crawl', label, links?: [link objects from extractLinks], page?,
 *        title?, inputs?, maxPages?, suggest?, indexCheck? }
 * deps: { chainOf, createGoogleTab }
 */
export async function startJob(msg, deps = {}) {
  if (job?.state.running) {
    job.ctrl.abort();
    job.run?.stop();
  }
  const ctrl = new AbortController();
  const state = blank(msg.kind, msg.label || '');
  state.options = { suggest: msg.suggest !== false, indexCheck: msg.indexCheck !== false, maxPages: msg.maxPages || 500 };
  job = { id: state.id, ctrl, run: null, state, targets: new Map(), pages: new Map(), links: [], inputs: msg.inputs || (msg.page ? [msg.page] : []) };
  const mine = job;
  await chrome.storage.local.remove(FULL_KEY).catch(() => {});
  flush(true);
  // Storage writes are extension calls, which keep the service worker awake while it runs.
  const alive = setInterval(() => {
    if (mine !== job) return;
    snapshot(mine);
    flush(true);
    saveFull(mine);
  }, FULL_EVERY);
  try {
    if (msg.kind === 'crawl') await crawl(msg, deps, mine);
    else await checkList(msg, deps, mine);
    if (!ctrl.signal.aborted && state.options.suggest) await suggest(deps, mine);
  } catch (e) {
    state.log = `Stopped: ${e?.message || e}`;
  } finally {
    clearInterval(alive);
    if (mine === job) {
      state.running = false;
      state.phase = 'done';
      state.stopped = ctrl.signal.aborted;
      state.finishedAt = now();
      state.log = '';
      snapshot(mine);
      flush(true);
      await saveFull(mine);
    }
  }
  return { id: state.id };
}

export function stopJob() {
  if (!job?.state.running) return false;
  job.ctrl.abort();
  job.run?.stop();
  job.state.log = 'Stopping…';
  flush(true);
  return true;
}

export const currentJob = () => job?.state || null;

/** Writes the full copy now (the popup asks before it opens the full page). */
export async function syncFull() {
  if (!job) return false;
  snapshot(job);
  await saveFull(job);
  return true;
}

/** Stops any check and forgets its results. */
export async function clearJob() {
  if (job?.state.running) {
    job.ctrl.abort();
    job.run?.stop();
  }
  clearTimeout(flushTimer);
  job = null;
  await chrome.storage.session.remove(JOB_KEY).catch(() => {});
  await chrome.storage.local.remove(FULL_KEY).catch(() => {});
  return true;
}

async function checkList(msg, deps, mine) {
  const pageUrl = msg.kind === 'page' ? msg.page : null;
  if (pageUrl) {
    const key = urlKey(pageUrl);
    mine.pages.set(key, { id: 1, key, url: pageUrl, depth: 0, from: '', site: hostOf(pageUrl), state: 'done', title: msg.title || '', result: { url: pageUrl, cat: 'ok', code: null, reason: 'Read from the open tab (as shown in the browser)', finalUrl: pageUrl, chain: [] } });
  }
  // Every occurrence is kept (the full page lists each one); each unique URL is checked once.
  const src = msg.kind === 'page' ? msg.links || [] : (msg.inputs || []).map((url) => ({ url, kind: 'link' }));
  for (const l of src) {
    const key = urlKey(l.url);
    let t = mine.targets.get(key);
    if (!t) {
      t = { key, url: l.url, host: hostOf(l.url), internal: pageUrl ? sameSite(hostOf(l.url), hostOf(pageUrl)) : false, kinds: [l.kind || 'link'], refs: 0, result: null, state: 'queued' };
      if (!pageUrl) t.input = true;
      mine.targets.set(key, t);
    } else if (!t.kinds.includes(l.kind || 'link')) t.kinds.push(l.kind || 'link');
    if (pageUrl) {
      t.refs += l.n || 1;
      mine.links.push({ page: urlKey(pageUrl), url: l.url, kind: l.kind || 'link', text: l.text || '', fragment: l.fragment || '', rel: l.rel || '', nofollow: !!l.nofollow, position: l.position || '', internal: t.internal, n: l.n || 1 });
    }
  }
  const s = mine.state;
  snapshot(mine);
  flush();
  const checker = createChecker({ concurrency: 16, perHost: 4, timeout: 15000, signal: mine.ctrl.signal, chainOf: deps.chainOf });
  let timer = 0;
  await Promise.all(
    [...mine.targets.values()].map(async (t) => {
      const r = await checker.check(t.url, t.kinds[0]);
      if (mine.ctrl.signal.aborted || !r) return;
      t.result = r;
      t.state = 'done';
      if (!timer) {
        timer = setTimeout(() => {
          timer = 0;
          snapshot(mine);
          flush();
        }, 500);
      }
    })
  );
  clearTimeout(timer);
  snapshot(mine);
  s.log = '';
  flush();
}

async function crawl(msg, deps, mine) {
  const s = mine.state;
  let pending = false;
  const update = () => {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      if (mine === job) {
        snapshot(mine);
        flush();
      }
    }, 800);
  };
  const run = createRun(
    { mode: 'crawl', maxPages: msg.maxPages || 500, maxDepth: 10, concurrency: 16, perHost: 4, timeout: 15000, chainOf: deps.chainOf },
    { onPage: update, onTarget: update, onLinks: update, onLog: (t) => ((s.log = t), update()) }
  );
  mine.run = run;
  mine.pages = run.pages;
  mine.targets = run.targets;
  mine.links = run.links;
  mine.ctrl.signal.addEventListener('abort', () => run.stop());
  await run.start(msg.inputs || []);
  snapshot(mine);
}

async function suggest(deps, mine) {
  const s = mine.state;
  s.phase = 'suggesting';
  await suggestReplacements([...mine.targets.values()], {
    signal: mine.ctrl.signal,
    indexCheck: s.options.indexCheck,
    createGoogleTab: deps.createGoogleTab,
    checkerOptions: { chainOf: deps.chainOf },
    onCaptcha: (on) => {
      s.captcha = on;
      flush(true);
    },
    onProgress: (done, total, log) => {
      s.progress.sites = done;
      s.progress.sitesTotal = total;
      if (log) s.log = log;
      snapshot(mine);
      flush();
    },
  });
}

export async function focusGoogle() {
  // The Google tab belongs to the running job; bringing it forward lets the user solve a captcha.
  const tabs = await chrome.tabs.query({ url: ['https://www.google.com/sorry/*', 'https://www.google.com/search*'] });
  const t = tabs.find((x) => new URL(x.url).pathname.startsWith('/sorry')) || tabs.find((x) => !x.active) || tabs[0];
  if (t) {
    await chrome.tabs.update(t.id, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
  }
  return !!t;
}
