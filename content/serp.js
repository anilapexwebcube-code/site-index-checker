// Runs on Google/Bing result pages. For a plain `site:` query it reports whether
// any result points at the target site, so the popup can show Indexed / Not indexed.
// It only reads the page; tabs the extension didn't open are ignored by the worker.

(() => {
  const google = /(^|\.)google\.[a-z.]+$/.test(location.hostname);

  const send = (data) => {
    try {
      chrome.runtime.sendMessage({ type: 'serp', ...data }).catch(() => {});
    } catch {
      // Extension was reloaded; nothing to report to.
    }
  };

  if (google && location.pathname.startsWith('/sorry')) {
    send({ state: 'blocked' });
    // @store-cut: not in the Chrome Web Store build (store/build.mjs)
    solveCaptcha();
    // @store-end
    return;
  }

  // @store-cut: not in the Chrome Web Store build (store/build.mjs)
  // Google's captcha: the free Buster extension solves it - two tries in all (the worker counts them,
  // also across reloads of this page), then it's left to the user. The worker says whether to try
  // (on, a tab this extension opened, tries left) and makes each click a real one (Buster and
  // reCAPTCHA ignore a script's click). The reCAPTCHA frames are google.com too, so they're readable.
  async function solveCaptcha() {
    const ask = (data) =>
      chrome.runtime.sendMessage({ type: 'captcha', ...data }).then((r) => (r?.ok ? r.result : null), () => null);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const waitFor = async (fn, ms) => {
      const end = Date.now() + ms;
      for (;;) {
        let v = null;
        try {
          v = fn();
        } catch {
          // a frame being replaced
        }
        if (v) return v;
        if (Date.now() > end) return null;
        await sleep(250);
      }
    };
    const frame = (kind) =>
      document.querySelector(`iframe[src*="/recaptcha/api2/${kind}"], iframe[src*="/recaptcha/enterprise/${kind}"]`);
    const docOf = (f) => {
      try {
        return f?.contentDocument || null;
      } catch {
        return null;
      }
    };
    const checked = () => docOf(frame('anchor'))?.querySelector('#recaptcha-anchor')?.getAttribute('aria-checked') === 'true';
    const shown = (f) => !!f && f.getBoundingClientRect().height > 100;
    // a real click in the middle of `el` (inside frame `f`), in this page's viewport
    const click = async (f, el) => {
      if (!f || !el) return false;
      f.scrollIntoView({ block: 'nearest' });
      await sleep(150);
      const fr = f.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return false;
      return !!(await ask({ step: 'click', x: fr.left + f.clientLeft + r.left + r.width / 2, y: fr.top + f.clientTop + r.top + r.height / 2 }));
    };

    async function attempt(n) {
      // 1) the "I'm not a robot" box - sometimes that's all it takes
      const anchor = await waitFor(() => (docOf(frame('anchor'))?.querySelector('#recaptcha-anchor') ? frame('anchor') : null), 15000);
      if (!anchor) return 'failed';
      if (!checked()) await click(anchor, docOf(anchor).querySelector('#recaptcha-anchor'));
      if (await waitFor(checked, 4000)) return 'solved';

      // 2) the picture challenge: a new one on the 2nd try, then its audio version (what Buster solves)
      const bf = await waitFor(() => (shown(frame('bframe')) && docOf(frame('bframe'))?.querySelector('.rc-footer') ? frame('bframe') : null), 8000);
      if (!bf) return checked() ? 'solved' : 'failed';
      const bd = () => docOf(frame('bframe'));
      if (n > 1 && bd()?.querySelector('#recaptcha-reload-button')) {
        await click(frame('bframe'), bd().querySelector('#recaptcha-reload-button'));
        await sleep(2000);
      }
      if (!bd()?.querySelector('.rc-audiochallenge-control, #audio-source') && bd()?.querySelector('#recaptcha-audio-button')) {
        await click(frame('bframe'), bd().querySelector('#recaptcha-audio-button'));
        await sleep(2500);
      }
      if (bd()?.querySelector('.rc-doscaptcha-header')) return 'failed'; // "try again later": no audio now

      // 3) Buster's button - it takes the place of reCAPTCHA's help button
      const holder = await waitFor(() => (bd() && !bd().querySelector('#recaptcha-help-button') ? bd().querySelector('.help-button-holder') : null), 8000);
      if (!holder) return 'nobuster';
      await click(frame('bframe'), holder);
      return (await waitFor(checked, 45000)) ? 'solved' : 'failed';
    }

    for (;;) {
      const go = await ask({ step: 'start' });
      if (!go?.go) return;
      let outcome = 'failed';
      try {
        outcome = await attempt(go.attempt);
      } catch {
        // counted as a failed try
      }
      await ask({ step: 'result', outcome });
      if (outcome !== 'failed') return; // solved: Google moves on to the results by itself
    }
  }
  // @store-end

  const params = new URLSearchParams(location.search);
  const q = (params.get('q') || '').trim();
  const m = q.match(/^site:\s*(\S+)$/i);
  if (!m) return;
  if (Number(params.get(google ? 'start' : 'first') || 0) > 1) return; // page 1 only

  const target = hostOf(m[1]);
  if (!target) return;

  function hostOf(value) {
    try {
      const host = new URL(`http://${value.replace(/^\*\./, '').split(/[/?#\s›]/)[0]}`).hostname;
      return host.replace(/^www\d{0,3}\./, '');
    } catch {
      return '';
    }
  }

  // Real destination of a result link. Google /url?q= and Bing /ck/a?u=a1<base64> are decoded;
  // other links back to the search engine (e.g. Google's opaque /goto?url=) return null.
  function realHost(href) {
    let u;
    try {
      u = new URL(href, location.href);
    } catch {
      return null;
    }
    if (u.hostname === location.hostname) {
      if (google && u.pathname === '/url') {
        const to = u.searchParams.get('q') || u.searchParams.get('url');
        return to && /^https?:/i.test(to) ? realHost(to) : null;
      }
      if (!google && u.pathname.startsWith('/ck/')) {
        const enc = u.searchParams.get('u') || '';
        if (!enc.startsWith('a1')) return null;
        try {
          const b64 = enc.slice(2).replace(/-/g, '+').replace(/_/g, '/');
          return realHost(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)));
        } catch {
          return null;
        }
      }
      return null;
    }
    return /^https?:$/.test(u.protocol) ? u.hostname.replace(/^www\d{0,3}\./, '') : null;
  }

  // Full address of a result on the target site (Google's /url?q= wrapper is unwrapped), or null.
  function realUrl(href) {
    try {
      let u = new URL(href, location.href);
      if (u.hostname === location.hostname) {
        const to = google && u.pathname === '/url' ? u.searchParams.get('q') || u.searchParams.get('url') : null;
        if (!to || !/^https?:/i.test(to)) return null;
        u = new URL(to);
      }
      return /^https?:$/.test(u.protocol) ? u.href.split('#')[0] : null;
    } catch {
      return null;
    }
  }

  // The green display URL under the title: "https://en.wikipedia.org › wiki › India".
  function citeHost(a) {
    const cite = a.querySelector('cite') || a.closest('[data-hveid], .g, li')?.querySelector('cite');
    const text = (cite?.textContent || '').trim().replace(/^[a-z][a-z\d+.-]*:\/\//i, '');
    return text && /^[^\s›/]+\.[^\s›/]+/.test(text) ? hostOf(text) : null;
  }

  const onTarget = (h) => h === target || h.endsWith(`.${target}`);

  // "About 1,230 results (0.32 seconds)" in any language/number format -> 1230
  function totalFrom(el) {
    const text = (el?.textContent || '').replace(/\([^)]*\)/g, '');
    const nums = (text.match(/\d[\d.,\s']*/g) || []).map((n) => Number(n.replace(/\D/g, ''))); // \s covers NBSP too
    return nums.length ? Math.max(...nums) : null;
  }

  function scan() {
    const page = document.querySelector(google ? '#search, #center_col, #rcnt, #res, #main' : '#b_results, #b_content');
    if (!page) return null; // not rendered yet

    const scope = google ? document.querySelector('#search') || document.querySelector('#center_col') || page : document.querySelector('#b_results') || page;

    const links = google
      ? [...scope.querySelectorAll('a[href] h3')].map((h3) => h3.closest('a'))
      : [...scope.querySelectorAll('li.b_algo h2 a[href]')];

    // A site: query only returns pages from that site, so a result whose address can't be
    // read still counts. Results that clearly belong elsewhere (spelling corrections) don't.
    const seen = new Set();
    const urls = []; // addresses of the results, for the Blog Checker's "is this exact post indexed?"
    let count = 0;
    let elsewhere = 0;
    for (const a of links) {
      if (!a || seen.has(a)) continue;
      seen.add(a);
      const host = realHost(a.getAttribute('href')) || citeHost(a);
      if (!host || onTarget(host)) {
        count++;
        const url = realUrl(a.getAttribute('href'));
        if (url && urls.length < 20) urls.push(url);
      } else elsewhere++;
    }
    // Bing sometimes ignores site: and lists other websites; that says nothing about the target.
    if (!count && elsewhere && !google) return { state: 'unknown' };

    if (!count) {
      // Image/video-only results without a title link.
      const direct = new Set();
      for (const a of scope.querySelectorAll('a[href]')) {
        const host = realHost(a.getAttribute('href'));
        if (host && onTarget(host)) direct.add(a.href.split('#')[0]);
      }
      count = direct.size;
    }
    if (!count) {
      // Titles or links in a layout this script doesn't know: the green addresses still name the site.
      const shown = new Set();
      for (const cite of scope.querySelectorAll('cite')) {
        const text = cite.textContent.trim();
        const host = hostOf(text.replace(/^[a-z][a-z\d+.-]*:\/\//i, ''));
        if (host && onTarget(host)) shown.add(text);
      }
      count = shown.size;
    }

    if (!count) return { state: 'none' };
    return {
      state: 'indexed',
      count,
      urls,
      total: totalFrom(document.querySelector(google ? '#result-stats' : '.sb_count')),
      more: !!document.querySelector(google ? '#pnnext' : 'a.sb_pagN'),
    };
  }

  // Results are server-rendered, but give late widgets a moment before saying "not indexed".
  let tries = 0;
  const run = () => {
    const r = scan();
    if (r?.state === 'indexed' || tries >= 4) {
      send({ q, ...(r || { state: 'unknown' }) });
      return;
    }
    tries++;
    setTimeout(run, 600);
  };
  run();
})();
