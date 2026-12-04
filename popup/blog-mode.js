// The popup's third tool: Blog checker. The popup only starts a check and shows the results.
// The work itself (reading sites, the Google tab, captchas) is done by the Blog Checker page,
// which the service worker opens as a background tab: a popup closes as soon as it loses focus,
// so it can't run anything long by itself. Both read and write the same saved list.

import { bareHost } from '../lib/domain.js';
import { BLOG_DEFAULTS, PERIOD_INDEX_MAX, freshness } from '../lib/blog.js';
import { INDEX, STATUS, ago, blogTsv, blogXlsx, fmtDay, indexTally, latest, periodLabel, periodText, periodTip, sitePagesText, statusLabel, statusTip } from '../lib/blog-view.js';
import { download, stamp } from '../lib/xlsx.js';

const ROWS_KEY = 'blogRows';
const OPTS_KEY = 'blogSettings';
const RUN_KEY = 'blogRun';
const BATCH_KEY = 'blogPopupBatch';
const ALL_URLS = { origins: ['<all_urls>'] };
const BLOG_PAGE = chrome.runtime.getURL('blog/blog.html');
const MAX_SHOWN = 150;
const MAX_OLDER = 20; // older posts listed inside one card; the full view shows them all

const FILTERS = [
  { key: 'all', label: 'All', test: () => true },
  { key: 'active', label: 'Active', dot: 's-indexed', test: (r, o) => freshness(r, o) === 'active' },
  { key: 'old', label: 'Slow / inactive', dot: 's-review', test: (r, o) => ['slow', 'inactive'].includes(freshness(r, o)) },
  { key: 'postout', label: 'Post not indexed', dot: 's-none', test: (r) => latest(r)?.index === 'none' },
  { key: 'noposts', label: 'No posts', test: (r, o) => ['noposts', 'error'].includes(freshness(r, o)) },
];

export function createBlogMode({ $, h, icon, toast, plural, send, onChange }) {
  let rows = [];
  let opts = { ...BLOG_DEFAULTS };
  let runInfo = null;
  let batch = []; // domains of the last check started here: shown first
  let hasAccess = false;
  let filter = 'all';
  const open = new Set(); // rows whose older posts are expanded

  // ---------- data ----------

  async function load() {
    const [local, session, tabs] = await Promise.all([
      chrome.storage.local.get([ROWS_KEY, OPTS_KEY, BATCH_KEY]),
      chrome.storage.session.get(RUN_KEY),
      chrome.tabs.query({}),
    ]);
    rows = local[ROWS_KEY] || [];
    opts = { ...BLOG_DEFAULTS, ...local[OPTS_KEY] };
    batch = local[BATCH_KEY] || [];
    hasAccess = await chrome.permissions.contains(ALL_URLS).catch(() => false);
    // A run only lives while the Blog Checker tab does; a leftover note from a closed tab is ignored.
    const alive = tabs.some((t) => (t.url || t.pendingUrl || '').startsWith(BLOG_PAGE));
    runInfo = alive ? session[RUN_KEY] || null : null;
    if (!alive && session[RUN_KEY]) chrome.storage.session.remove(RUN_KEY).catch(() => {});
  }

  const running = () => !!runInfo?.running;
  const count = () => visibleList().length;

  /** Saved rows plus placeholders for sites that were just handed over, newest check first. */
  function visibleList() {
    const byDomain = new Map(rows.map((r) => [r.domain, r]));
    const first = batch.map((d) => byDomain.get(d) || { id: `new:${d}`, host: d, domain: d, posts: [], placeholder: true });
    const inBatch = new Set(batch);
    const rest = rows.filter((r) => !inBatch.has(r.domain)).sort((a, b) => (b.checkedAt || b.addedAt || 0) - (a.checkedAt || a.addedAt || 0));
    return [...first, ...rest];
  }

  /** 'reading' | 'queued' | null: what the running check is doing with this site right now. */
  function progressOf(r) {
    if (!running()) return r.placeholder ? 'queued' : null;
    if ((runInfo.active || []).includes(r.domain)) return 'reading';
    if ((runInfo.queued || []).includes(r.domain) || r.placeholder) return 'queued';
    return null;
  }

  // ---------- options (Check view) ----------

  function renderOptions() {
    for (const seg of document.querySelectorAll('.seg[data-blog]')) {
      for (const b of seg.querySelectorAll('button')) {
        b.setAttribute('role', 'radio');
        // A period replaces the fixed number of posts, so no number is selected while one is on.
        const on = seg.dataset.blog === 'posts' && opts.period ? false : String(opts[seg.dataset.blog]) === b.dataset.v;
        b.setAttribute('aria-checked', String(on));
      }
    }
    for (const sw of document.querySelectorAll('.switch[data-blog]')) sw.checked = !!opts[sw.dataset.blog];
    const hint = $('blogIndexHint');
    if (hint) hint.textContent = opts.period ? `One site: search per post, for the newest ${PERIOD_INDEX_MAX} of each site` : 'One site: search per post';
  }

  function summary() {
    const parts = [opts.period ? `posts of ${periodLabel(opts.period)}` : plural(opts.posts, 'post')];
    if (opts.postIndex) parts.push('post in Google');
    if (opts.siteIndex) parts.push('indexed pages');
    if (!opts.postIndex && !opts.siteIndex) parts.push('no Google checks');
    return parts.join(' · ');
  }

  /** "about 4 min" for n sites, or '' when it is quick. Google sets the pace. */
  function estimate(n) {
    const perSite = (opts.siteIndex ? 1 : 0) + (opts.postIndex ? (opts.period ? PERIOD_INDEX_MAX : opts.posts) : 0);
    const secs = perSite ? n * perSite * ((opts.googleDelay + 2600) / 1000) : (n / opts.concurrency) * 4;
    if (secs < 50) return '';
    return secs < 5400 ? `about ${Math.max(1, Math.round(secs / 60))} min` : `about ${(secs / 3600).toFixed(1)} hours`;
  }

  async function setOpt(key, value) {
    opts = { ...opts, [key]: value };
    if (key === 'posts') opts.period = 0; // picking a number of posts turns the period off
    renderOptions();
    onChange();
    await chrome.storage.local.set({ [OPTS_KEY]: opts });
  }

  // ---------- starting a check ----------

  /** Call straight from a click: Chrome only shows the website-access prompt for user actions. */
  async function check(targets) {
    const hosts = [...new Set(targets.map((t) => t.replace(/^\*\./, '')))].slice(0, 5000);
    if (!hosts.length) return false;
    if (running()) {
      toast('A check is already running. Wait for it or press Stop');
      return false;
    }
    const access = hasAccess ? Promise.resolve(true) : chrome.permissions.request(ALL_URLS).catch(() => false);
    // Hand over first: the access prompt can close this popup before anything after it runs.
    const sent = send({ type: 'open-blog', hosts, run: true, background: true, fresh: true });
    rows = []; // a new batch starts with an empty list: the last results are cleared
    open.clear();
    batch = hosts.map(bareHost);
    filter = 'all';
    chrome.storage.local.set({ [BATCH_KEY]: batch });
    globalThis.VefogixUsage.track('blog-popup-check', hosts.length);
    if ((await sent) == null) return false;
    render();
    hasAccess = await access;
    if (!hasAccess) toast('Allow website access so the sites can be read, then press Check again');
    return true;
  }

  const tell = (msg) => chrome.runtime.sendMessage(msg).then((r) => !!r?.ok, () => false);

  // ---------- results view ----------

  function badge(text, cls, title) {
    return h('span', { class: `b-badge ${cls || ''}`, ...(title ? { title } : {}) }, text);
  }

  function indexChip(state, noindex, what = 'Post') {
    if (!state) return null;
    const i = INDEX[state] || INDEX.unknown;
    const text = state === 'indexed' ? `${what} indexed` : state === 'none' ? `${what} not indexed` : `${what}: unclear`;
    const title = state === 'none' && noindex ? 'The post has a noindex tag, so Google is told to skip it' : state === 'unknown' ? "Google's answer could not be read. Open the full view to check by hand" : `Checked with a site: search for the post's address`;
    return h('span', { class: `b-chip ${i.cls}`, title }, text);
  }

  function metaLine(p) {
    const approx = p.date && p.dateKind !== 'published';
    return h(
      'div',
      { class: 'b-meta' },
      h('span', { class: p.date ? '' : 'none', title: approx ? 'Publish date not found: this is the last-updated date' : 'Publish date' }, icon('cal'), p.date ? `${approx ? '~ ' : ''}${fmtDay(p.date)} · ${ago(p.date)}` : 'No date'),
      h('span', { class: p.author ? '' : 'none', title: 'Author' }, icon('user'), p.author || 'Author not shown'),
      h('span', { class: p.categories?.length ? '' : 'none', title: p.categories?.length ? `Category: ${p.categories.join(', ')}` : 'Category' }, icon('tag'), p.categories?.length ? p.categories.slice(0, 2).join(', ') + (p.categories.length > 2 ? ` +${p.categories.length - 2}` : '') : 'Category not shown')
    );
  }

  const link = (url, text, cls) => h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', class: cls, title: url }, text);

  function card(r) {
    const prog = progressOf(r);
    const status = freshness(r, opts);
    const s = STATUS[status];
    const p = latest(r);
    const posts = r.posts || [];
    const head = h(
      'div',
      { class: 'b-top' },
      link(`https://${r.host}/`, r.domain, 'b-site'),
      prog === 'reading' ? badge('Checking…', 'busy') : prog === 'queued' && !r.checkedAt ? badge('Queued', 'busy') : badge(statusLabel(r, opts), s.cls, statusTip(r, opts))
    );
    const li = h('li', { class: 'bres', 'data-id': r.id }, head);

    if (!p) {
      const text = prog ? (prog === 'reading' ? 'Reading the site…' : 'Waiting for its turn…') : r.checkedAt ? r.detail || 'No posts were found.' : 'Not checked yet.';
      li.append(h('div', { class: 'b-note', text }));
      const pages = sitePagesText(r);
      if (pages && !prog) li.append(h('div', { class: 'b-foot' }, h('span', { class: `b-chip ${pages === '0' ? 'bad' : ''}`, text: pages === '0' ? 'Site not in Google' : `${pages} pages in Google` })));
      return li;
    }

    li.append(link(p.url, p.title || '(no title)', 'b-title'), metaLine(p));

    const foot = h('div', { class: 'b-foot' });
    const chip = indexChip(p.index, p.noindex, posts.length > 1 ? 'Latest post' : 'Post');
    if (chip) foot.append(chip);
    else if (prog && opts.postIndex) foot.append(h('span', { class: 'b-chip busy', text: 'Asking Google…' }));
    const span = periodText(r);
    if (span) foot.append(h('span', { class: `b-chip ${r.inPeriod ? 'info' : 'warn'}`, title: periodTip(r), text: span }));
    const pages = sitePagesText(r);
    if (pages) foot.append(h('span', { class: `b-chip ${pages === '0' ? 'bad' : ''}`, title: "Pages of the whole site in Google (site: search, Google's estimate)", text: pages === '0' ? 'Site not in Google' : `${pages} pages in Google` }));
    if (posts.length > 1) {
      const t = indexTally(r);
      const isOpen = open.has(r.id);
      foot.append(
        h(
          'button',
          { type: 'button', class: 'b-more-btn', 'data-more': r.id, 'aria-expanded': String(isOpen) },
          `${isOpen ? 'Hide' : 'Show'} ${plural(posts.length - 1, 'older post')}${t.checked ? ` · ${t.indexed} of ${t.checked} indexed` : ''}`
        )
      );
      li.append(foot);
      if (isOpen) {
        li.append(
          h(
            'ol',
            { class: 'b-older' },
            ...posts.slice(1, 1 + MAX_OLDER).map((o) => h('li', {}, h('div', { class: 'b-older-top' }, link(o.url, o.title || '(no title)', 'b-title sm'), indexChip(o.index, o.noindex)), metaLine(o))),
            posts.length - 1 > MAX_OLDER ? h('li', { class: 'b-rest' }, `+ ${posts.length - 1 - MAX_OLDER} more posts. `, h('button', { type: 'button', class: 'link', 'data-act': 'full', text: 'Open the full view' })) : null
          )
        );
      }
    } else li.append(foot);
    return li;
  }

  function renderBanner(list) {
    const b = $('blogBanner');
    b.replaceChildren();
    b.className = 'banner';
    b.hidden = true;
    if (running() && runInfo.captcha) {
      b.classList.add('warn');
      b.append(
        icon('warn'),
        h('div', { class: 'b-text' }, h('b', { text: 'Google is asking for a captcha' }), h('span', { text: 'Solve it in the Google tab. The check continues by itself.' })),
        h('button', { type: 'button', class: 'btn-sm accent', 'data-act': 'google-tab', text: 'Open' })
      );
      b.hidden = false;
      return;
    }
    if (running()) {
      const total = (runInfo.needFetch ? runInfo.total : 0) + (runInfo.gTotal || 0);
      const done = (runInfo.needFetch ? runInfo.done : 0) + (runInfo.gDone || 0);
      const parts = [];
      if (runInfo.needFetch) parts.push(`sites ${runInfo.done}/${runInfo.total}`);
      if (runInfo.wantGoogle) parts.push(`Google ${runInfo.gDone}/${runInfo.gTotal}`);
      // Google sets the pace: one question every (delay + page load) seconds.
      const secs = runInfo.wantGoogle ? Math.max(0, runInfo.gTotal - runInfo.gDone) * ((opts.googleDelay + 2600) / 1000) : (Math.max(0, runInfo.total - runInfo.done) / opts.concurrency) * 4;
      const left = secs < 50 ? '' : secs < 5400 ? `about ${Math.round(secs / 60)} min` : `about ${(secs / 3600).toFixed(1)} hours`;
      const bar = h('div', { class: 'bar' }, h('i'));
      bar.firstChild.style.width = `${Math.round((done / Math.max(1, total)) * 100)}%`;
      b.append(
        h('div', { class: 'b-text' }, h('b', { text: `Checking · ${parts.join(' · ')}${left ? ` · ${left} left` : ''}` }), bar, h('span', { class: 'muted', text: 'You can close this popup. Keep the Blog Checker tab open.' })),
        h('button', { type: 'button', class: 'btn-sm', 'data-act': 'stop', text: 'Stop' })
      );
      b.hidden = false;
      return;
    }
    if (list.some((r) => r.placeholder) && !hasAccess) {
      b.classList.add('warn');
      b.append(icon('warn'), h('div', { class: 'b-text' }, h('b', { text: 'Website access is needed' }), h('span', { text: 'Go back to Check, press the button again and choose Allow.' })));
      b.hidden = false;
    }
  }

  function render() {
    const list = visibleList();
    const counts = Object.fromEntries(FILTERS.map((f) => [f.key, list.filter((r) => !r.placeholder && f.test(r, opts)).length]));
    counts.all = list.length;
    if (filter !== 'all' && !counts[filter]) filter = 'all';

    const bar = $('blogFilters');
    bar.replaceChildren();
    bar.hidden = !list.length;
    for (const f of FILTERS) {
      if (f.key !== 'all' && !counts[f.key]) continue;
      bar.append(
        h('button', { type: 'button', role: 'tab', 'data-filter': f.key, 'aria-selected': String(filter === f.key) }, f.dot ? h('span', { class: `dot ${f.dot}` }) : null, `${f.label} `, h('b', { text: counts[f.key].toLocaleString() }))
      );
    }

    const f = FILTERS.find((x) => x.key === filter);
    const shown = filter === 'all' ? list : list.filter((r) => !r.placeholder && f.test(r, opts));
    const ul = $('blogList');
    const top = ul.scrollTop;
    ul.replaceChildren(...shown.slice(0, MAX_SHOWN).map(card));
    if (shown.length > MAX_SHOWN) ul.append(h('li', { class: 'b-rest' }, `+ ${(shown.length - MAX_SHOWN).toLocaleString()} more sites. `, h('button', { type: 'button', class: 'link', 'data-act': 'full', text: 'Open the full view' })));
    ul.scrollTop = top;

    $('blogEmpty').hidden = list.length > 0;
    renderBanner(list);

    const ready = shown.filter((r) => !r.placeholder);
    $('blogExcel').disabled = !ready.length;
    $('blogCopy').disabled = !ready.length;
    $('blogClear').disabled = !list.length;
    onChange();
    return shown;
  }

  const exportable = () => {
    const f = FILTERS.find((x) => x.key === filter);
    return visibleList().filter((r) => !r.placeholder && f.test(r, opts));
  };

  // ---------- events ----------

  function bind() {
    for (const seg of document.querySelectorAll('.seg[data-blog]')) {
      seg.addEventListener('click', (e) => {
        const b = e.target.closest('button');
        if (b) setOpt(seg.dataset.blog, Number(b.dataset.v));
      });
    }
    for (const sw of document.querySelectorAll('.switch[data-blog]')) sw.addEventListener('change', () => setOpt(sw.dataset.blog, sw.checked));

    $('blogFilters').addEventListener('click', (e) => {
      const b = e.target.closest('button[data-filter]');
      if (!b) return;
      filter = b.dataset.filter;
      render();
    });
    $('blogList').addEventListener('click', (e) => {
      const more = e.target.closest('[data-more]');
      if (more) {
        const id = more.dataset.more;
        if (open.has(id)) open.delete(id);
        else open.add(id);
        return render();
      }
      if (e.target.closest('[data-act="full"]')) openFull();
    });
    $('blogBanner').addEventListener('click', async (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'stop') {
        if (!(await tell({ type: 'blog-stop' }))) toast('The Blog Checker tab is not answering');
      } else if (act === 'google-tab') tell({ type: 'blog-google-tab' });
    });

    $('blogExcel').addEventListener('click', () => {
      const list = exportable();
      if (!list.length) return;
      globalThis.VefogixUsage.track('blog-export-xlsx', list.length);
      download(blogXlsx(list, opts), `blog-check_${stamp()}.xlsx`);
      toast(`Saved ${plural(list.length, 'site')} to Excel`);
    });
    $('blogCopy').addEventListener('click', async () => {
      const list = exportable();
      if (!list.length) return;
      try {
        await navigator.clipboard.writeText(blogTsv(list, opts));
        toast(`Copied ${plural(list.length, 'row')}. Paste into Excel or Sheets`);
      } catch (e) {
        toast(`Could not copy: ${e.message}`);
      }
    });
    $('blogFull').addEventListener('click', openFull);
    $('blogClear').addEventListener('click', async () => {
      const btn = $('blogClear');
      if (!btn.dataset.armed) {
        btn.dataset.armed = '1';
        btn.classList.add('confirm');
        btn.querySelector('span').textContent = 'Sure?';
        btn.armTimer = setTimeout(() => {
          delete btn.dataset.armed;
          btn.classList.remove('confirm');
          btn.querySelector('span').textContent = 'Clear';
        }, 3500);
        return;
      }
      clearTimeout(btn.armTimer);
      delete btn.dataset.armed;
      btn.classList.remove('confirm');
      btn.querySelector('span').textContent = 'Clear';
      // An open Blog Checker tab owns the list and clears it itself; without one, clear the saved copy.
      if (!(await tell({ type: 'blog-clear' }))) await chrome.storage.local.remove(ROWS_KEY);
      await chrome.storage.local.remove(BATCH_KEY);
      rows = [];
      batch = [];
      render();
      toast('Blog results cleared');
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      let touched = false;
      if (area === 'local' && changes[ROWS_KEY]) {
        rows = changes[ROWS_KEY].newValue || [];
        touched = true;
      }
      if (area === 'local' && changes[OPTS_KEY]?.newValue) {
        opts = { ...BLOG_DEFAULTS, ...changes[OPTS_KEY].newValue };
        renderOptions();
        touched = true;
      }
      if (area === 'session' && changes[RUN_KEY]) {
        runInfo = changes[RUN_KEY].newValue || null;
        touched = true;
      }
      if (touched) render();
    });
    chrome.permissions.onAdded.addListener(async () => {
      hasAccess = await chrome.permissions.contains(ALL_URLS).catch(() => false);
      render();
    });
  }

  async function openFull() {
    if ((await send({ type: 'open-blog', hosts: [], run: false })) != null) window.close();
  }

  return { load, bind, render, renderOptions, summary, estimate, check, count, running };
}
