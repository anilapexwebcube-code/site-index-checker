// Broken Link Checker job for the popup. Runs in the service worker, so it keeps going after the
// popup closes; its state lives in chrome.storage.session under `bl:job` and the popup draws it.
//
// Three kinds: 'page' (the links the popup read from the open tab), 'urls' (a pasted list) and
// 'crawl' (a whole domain). After the check, every broken blog link gets a suggested replacement:
// a post of the same site, newest first, preferring posts Google has indexed and posts about the
// same topic as the broken one.

import { createChecker, createRun, isProblem, looksLikeFile, urlKey } from './links.js';
import { findPosts, isPostUrl, postIndexState, postQuery } from './blog.js';

export const JOB_KEY = 'bl:job';
const MAX_ITEMS = 1500;
const MAX_SUGGEST_SITES = 25;
const INDEX_CHECKS_PER_SITE = 5;

let job = null; // { id, ctrl, run, state }
let flushTimer = 0;

const now = () => Date.now();

// ---------- choosing a post ----------

const STOP = new Set(
  'the and for with from that this your you are how what why when who which into about over than then them they our out not all can its was were has have had will just more most some best top guide guides tips ways step steps complete ultimate blog blogs post posts page pages html htm php amp www com net org new news category tag'.split(' ')
);

/** Topic words of a URL or title: "best-seo-tools-2024" -> ["seo", "tools"]. */
export function topicWords(text) {
  let s = String(text || '');
  try {
    s = decodeURIComponent(s);
  } catch {
    /* keep */
  }
  return [...new Set(s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 2 && !/^\d+$/.test(w) && !STOP.has(w)))];
}

const slugOf = (url) => {
  try {
    return new URL(url).pathname.split('/').filter(Boolean).pop() || '';
  } catch {
    return '';
  }
};

const INDEX_RANK = { indexed: 0, unknown: 1, unchecked: 1, blocked: 1, none: 2 };

/**
 * The best replacement for one broken URL among a site's newest posts (newest first).
 * Order: indexed in Google, then about the same topic, then newest.
 */
export function pickPost(brokenUrl, posts) {
  // Words of the site's own name ("css" on css-tricks.com) are in every post, so they say nothing.
  const own = new Set(topicWords(new URL(brokenUrl).hostname.replace(/\.[a-z]+$/i, '')));
  const want = topicWords(new URL(brokenUrl).pathname).filter((w) => !own.has(w));
  let best = null;
  posts.forEach((p, i) => {
    if (urlKey(p.url) === urlKey(brokenUrl)) return;
    const have = new Set(topicWords(`${p.title} ${slugOf(p.url)}`));
    const match = want.filter((w) => have.has(w));
    const score = [INDEX_RANK[p.index || 'unchecked'] ?? 1, -match.length, i];
    if (!best || cmp(score, best.score) < 0) best = { p, match, score };
  });
  if (!best) return null;
  const { p, match } = best;
  const why = [p.index === 'indexed' ? 'Indexed in Google' : p.index === 'none' ? 'Not indexed yet' : 'Index not checked', match.length ? `same topic: ${match.slice(0, 4).join(', ')}` : best.score[2] === 0 ? 'newest post' : 'recent post'];
  return { url: p.url, title: p.title || '', date: p.date || null, index: p.index || 'unchecked', why: why.join(' · ') };
}

function cmp(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

const NOT_BLOG_HOST = /(?:^|\.)(?:apple\.com|google\.com|youtube\.com|youtu\.be|x\.com|twitter\.com|facebook\.com|instagram\.com|linkedin\.com|tiktok\.com|pinterest\.com|github\.com|amazon\.[a-z.]+|wikipedia\.org|reddit\.com|quora\.com|clutch\.co|g2\.com|goodfirms\.co|trustpilot\.com)$/i;

/** Is this broken URL a blog post that a newer post could replace? */
export function isBlogLink(url, kind = 'link') {
  if (kind !== 'link' || looksLikeFile(url)) return false;
  try {
    const u = new URL(url);
    if (u.pathname.replace(/\/+$/, '') === '' || NOT_BLOG_HOST.test(u.hostname)) return false;
    // A post slug is words: "how-to-fix-404-errors". "id6775951752" or "p=123" is not.
    const slug = slugOf(url);
    return isPostUrl(url) && /\p{L}{2,}[-_]\p{L}/u.test(decodeURIComponent(slug)) && topicWords(slug).length > 0;
  } catch {
    return false;
  }
}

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
    counts: { broken: 0, soft: 0, redirect: 0, unverified: 0, ok: 0 },
    items: [],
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

const catOf = (r) => (!r ? 'busy' : r.cat === 'blocked' || r.cat === 'error' ? 'unverified' : r.cat === 'skipped' ? 'ok' : r.cat);

function itemOf(url, kind, result, ref) {
  return {
    url,
    kind,
    cat: catOf(result),
    code: result?.code ?? null,
    reason: result?.reason || '',
    finalUrl: result?.finalUrl && urlKey(result.finalUrl) !== urlKey(url) ? result.finalUrl : '',
    dead: !!result?.dead,
    available: result?.available ?? null,
    text: ref?.text || '',
    page: ref?.page || '',
    refs: ref?.refs || 0,
    blog: isProblem(result?.cat) && !result?.dead && isBlogLink(url, kind),
    suggestion: null,
    suggestNote: '',
  };
}

const ORDER = { broken: 0, soft: 1, unverified: 2, redirect: 3, busy: 4, ok: 5 };

function setItems(list) {
  const s = job.state;
  const counts = { broken: 0, soft: 0, redirect: 0, unverified: 0, ok: 0 };
  for (const it of list) if (counts[it.cat] != null) counts[it.cat]++;
  s.counts = counts;
  s.items = list.sort((a, b) => ORDER[a.cat] - ORDER[b.cat]).slice(0, MAX_ITEMS);
}

// ---------- running ----------

/**
 * msg: { kind: 'page' | 'urls' | 'crawl', label, links?: [{url, kind, text, count}], page?, inputs?,
 *        maxPages?, suggest?, indexCheck? }
 * deps: { chainOf, createGoogleTab }
 */
export async function startJob(msg, deps = {}) {
  if (job?.state.running) job.ctrl.abort();
  const ctrl = new AbortController();
  const state = blank(msg.kind, msg.label || '');
  state.options = { suggest: msg.suggest !== false, indexCheck: msg.indexCheck !== false, maxPages: msg.maxPages || 500 };
  job = { id: state.id, ctrl, run: null, state };
  const mine = job;
  flush(true);
  // Every storage write is an extension call, which keeps the service worker awake while it runs.
  const alive = setInterval(() => mine === job && flush(true), 20000);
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
      flush(true);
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

/** Stops any check and forgets its results. */
export async function clearJob() {
  if (job?.state.running) {
    job.ctrl.abort();
    job.run?.stop();
  }
  clearTimeout(flushTimer);
  job = null;
  await chrome.storage.session.remove(JOB_KEY).catch(() => {});
  return true;
}

async function checkList(msg, deps, mine) {
  const s = mine.state;
  const list = [];
  const seen = new Set();
  const src = msg.kind === 'page' ? msg.links || [] : (msg.inputs || []).map((url) => ({ url, kind: 'link' }));
  for (const l of src) {
    const k = urlKey(l.url);
    if (seen.has(k)) continue;
    seen.add(k);
    list.push(l);
  }
  s.progress.total = list.length;
  const items = list.map((l) => itemOf(l.url, l.kind || 'link', null, { text: l.text, page: msg.page || '', refs: l.count || 0 }));
  setItems(items.slice());
  flush();
  const checker = createChecker({ concurrency: 16, perHost: 4, timeout: 15000, signal: mine.ctrl.signal, chainOf: deps.chainOf });
  await Promise.all(
    list.map(async (l, i) => {
      const r = await checker.check(l.url, l.kind || 'link');
      if (mine.ctrl.signal.aborted || !r) return;
      items[i] = itemOf(l.url, l.kind || 'link', r, { text: l.text, page: msg.page || '', refs: l.count || 0 });
      s.progress.done++;
      setItems(items.slice());
      flush();
    })
  );
}

async function crawl(msg, deps, mine) {
  const s = mine.state;
  let pending = false;
  const update = () => {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      if (mine.run) snapshot(mine);
      flush();
    }, 800);
  };
  const run = createRun(
    { mode: 'crawl', maxPages: msg.maxPages || 500, maxDepth: 10, concurrency: 16, perHost: 4, timeout: 15000, chainOf: deps.chainOf },
    { onPage: update, onTarget: update, onLinks: update, onLog: (t) => ((s.log = t), update()) }
  );
  mine.run = run;
  mine.ctrl.signal.addEventListener('abort', () => run.stop());
  await run.start(msg.inputs || []);
  snapshot(mine);
}

function snapshot(mine) {
  const { run, state: s } = mine;
  let done = 0;
  const wanted = new Map();
  for (const t of run.targets.values()) {
    if (t.result) done++;
    const cat = catOf(t.result);
    if (cat !== 'ok' && cat !== 'busy') wanted.set(t.key, t);
  }
  const refs = new Map();
  for (const l of run.links) {
    const k = urlKey(l.url);
    if (!wanted.has(k)) continue;
    const r = refs.get(k);
    if (r) r.refs++;
    else refs.set(k, { text: l.text, page: run.pages.get(l.page)?.url || l.page, refs: 1 });
  }
  const items = [];
  let ok = 0;
  for (const t of run.targets.values()) {
    const cat = catOf(t.result);
    if (cat === 'ok') ok++;
    if (wanted.has(t.key)) items.push(itemOf(t.url, t.kinds?.[0] || 'link', t.result, refs.get(t.key)));
  }
  const old = new Map(s.items.map((i) => [urlKey(i.url), i]));
  for (const it of items) {
    const prev = old.get(urlKey(it.url));
    if (prev?.suggestion) Object.assign(it, { suggestion: prev.suggestion, suggestNote: prev.suggestNote });
  }
  setItems(items);
  s.counts.ok = ok;
  const pagesDone = [...run.pages.values()].filter((p) => p.state === 'done').length;
  s.progress = { ...s.progress, done, total: run.targets.size, pages: pagesDone, pagesTotal: run.pages.size };
}

async function suggest(deps, mine) {
  const s = mine.state;
  const signal = mine.ctrl.signal;
  const blogs = s.items.filter((i) => i.blog && (i.cat === 'broken' || i.cat === 'soft'));
  if (!blogs.length) return;
  const byHost = new Map();
  for (const it of blogs) {
    const h = new URL(it.url).hostname;
    if (!byHost.has(h)) byHost.set(h, []);
    byHost.get(h).push(it);
  }
  const hosts = [...byHost.keys()].sort((a, b) => byHost.get(b).length - byHost.get(a).length);
  s.phase = 'suggesting';
  s.progress.sites = 0;
  s.progress.sitesTotal = Math.min(hosts.length, MAX_SUGGEST_SITES);
  for (const h of hosts.slice(MAX_SUGGEST_SITES)) for (const it of byHost.get(h)) it.suggestNote = 'Not looked up (too many sites in one check)';
  flush();

  let google = null;
  try {
    for (const host of hosts.slice(0, MAX_SUGGEST_SITES)) {
      if (signal.aborted) return;
      const items = byHost.get(host);
      s.log = `Finding newer posts on ${host.replace(/^www\./, '')}`;
      flush();
      const found = await findPosts(host, { count: 10, signal }).catch(() => null);
      if (signal.aborted) return;
      const brokenKeys = new Set(blogs.map((b) => urlKey(b.url)));
      const posts = (found?.posts || []).filter((p) => !p.noindex && !brokenKeys.has(urlKey(p.url)));
      if (!posts.length) {
        const why = !found ? 'Could not read the site' : found.error === 'down' ? 'The site is down' : found.error === 'blocked' ? 'The site blocks automatic checks' : 'No blog posts found on the site';
        for (const it of items) it.suggestNote = why;
      } else {
        if (s.options.indexCheck && deps.createGoogleTab) {
          google ||= deps.createGoogleTab({ onCaptcha: (on) => ((s.captcha = on), flush(true)) });
          // Newest first: the first indexed one is usually the answer, so stop early.
          let indexed = 0;
          for (const p of posts.slice(0, INDEX_CHECKS_PER_SITE)) {
            if (signal.aborted) return;
            s.log = `Google index: ${p.url.replace(/^https?:\/\/(www\.)?/, '')}`;
            flush();
            const res = await google.search(postQuery(p.url), signal);
            if (!res) return;
            p.index = postIndexState(res, p.url) || 'unknown';
            if (p.index === 'indexed' && ++indexed >= 2) break;
          }
        }
        for (const it of items) {
          it.suggestion = pickPost(it.url, posts);
          if (!it.suggestion) it.suggestNote = 'No other post found';
        }
      }
      s.progress.sites++;
      flush();
    }
  } finally {
    await google?.close();
    s.captcha = false;
  }
}

export async function focusGoogle() {
  // The Google tab belongs to the running job; bringing it forward lets the user solve a captcha.
  const tabs = await chrome.tabs.query({ url: 'https://www.google.com/search*' });
  const t = tabs.find((x) => !x.active) || tabs[0];
  if (t) {
    await chrome.tabs.update(t.id, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
  }
  return !!t;
}

