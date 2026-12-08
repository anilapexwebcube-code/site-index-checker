// Draws a DO / NO badge and outline on every link of the page (runs after lib/core.js).
//
// Nothing on the page itself is changed: the boxes live in one overlay element (shadow DOM,
// pointer-events: none), so clicks, layout and the site's own styles are untouched. Only links
// that are currently on screen are measured and drawn.
(() => {
  if (window.__dfnfOverlay) return;
  window.__dfnfOverlay = true;

  const KEY = 'dfnf:overlay';
  const DEFAULTS = { enabled: true, show: 'all', scope: 'all' };
  const hasStore = typeof chrome !== 'undefined' && !!chrome.storage?.local;

  let cfg = { ...DEFAULTS };
  let active = false;
  let host = null;
  let layer = null;
  let io = null;
  let mo = null;
  let tick = 0;
  let raf = 0;
  let scanTimer = 0;
  let pageNofollow = false;
  const tracked = new Map(); // <a> -> { follow, external }
  const onScreen = new Set();
  const partial = new Set();
  const pool = []; // { el, badge, key }

  const CSS = `
    :host { all: initial; position: absolute; top: 0; left: 0; width: 0; height: 0; z-index: 2147483647; pointer-events: none; }
    .box { position: absolute; top: 0; left: 0; box-sizing: border-box; border: 2px solid #22c55e; border-radius: 5px; pointer-events: none; will-change: transform; }
    .box.no { border-color: #ef4444; }
    .box b {
      position: absolute; top: -8px; right: -2px; height: 14px; padding: 0 4px; border-radius: 4px;
      background: #22c55e; color: #fff; font: 700 9.5px/14px "Segoe UI", Arial, sans-serif; letter-spacing: .03em;
      white-space: nowrap; box-shadow: 0 1px 2px rgba(0, 0, 0, .35);
    }
    .box.no b { background: #ef4444; }
    @media print { :host { display: none; } }
  `;

  function classify(a) {
    const raw = (a.getAttribute('href') || '').trim();
    if (!raw || raw[0] === '#') return null;
    let url;
    try {
      url = new URL(raw, document.baseURI);
    } catch {
      return null;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const f = DFNF.relFlags(a.getAttribute('rel'));
    return {
      follow: !pageNofollow && !f.nofollow && !f.sponsored && !f.ugc,
      external: !DFNF.sameSite(url.hostname, location.hostname),
    };
  }

  const wanted = (info) =>
    (cfg.show === 'all' || (cfg.show === 'do') === info.follow) && (cfg.scope === 'all' || (cfg.scope === 'external') === info.external);

  // Test hook for tests/overlay-demo.html (no chrome.storage there).
  if (!hasStore) window.__dfnfApply = (next) => apply(next);

  function untrack(a) {
    tracked.delete(a);
    onScreen.delete(a);
    partial.delete(a);
    io.unobserve(a);
  }

  /** Finds new / changed / removed links. */
  function scan() {
    if (!active) return;
    pageNofollow = false;
    for (const m of document.querySelectorAll('meta[name][content]')) {
      const name = m.getAttribute('name').trim().toLowerCase();
      if ((name === 'robots' || name === 'googlebot') && DFNF.robotsFlags(m.getAttribute('content')).nofollow) pageNofollow = true;
    }
    const seen = new Set();
    for (const a of document.querySelectorAll('a[href]')) {
      const info = classify(a);
      if (!info) continue;
      seen.add(a);
      if (!tracked.has(a)) io.observe(a);
      tracked.set(a, info);
    }
    for (const a of [...tracked.keys()]) if (!seen.has(a)) untrack(a);
    schedule();
  }

  /** A link whose own box is empty (display: contents, or wrapping a block) takes its children's box. */
  function rectOf(a) {
    let r = a.getBoundingClientRect();
    if (r.width >= 2 && r.height >= 2) return r;
    let l = Infinity, t = Infinity, rt = -Infinity, b = -Infinity;
    for (const c of a.children) {
      const cr = c.getBoundingClientRect();
      if (cr.width < 2 || cr.height < 2) continue;
      l = Math.min(l, cr.left);
      t = Math.min(t, cr.top);
      rt = Math.max(rt, cr.right);
      b = Math.max(b, cr.bottom);
    }
    return l === Infinity ? null : { left: l, top: t, width: rt - l, height: b - t };
  }

  /** Cuts the box down to what scrolling / overflow-hidden ancestors (carousels, menus) let through. */
  function clipToAncestors(a, r) {
    let l = r.left, t = r.top, rt = r.left + r.width, b = r.top + r.height;
    for (let p = a.parentElement; p && p !== document.documentElement && p !== document.body; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (s.overflowX === 'visible' && s.overflowY === 'visible') continue;
      const pr = p.getBoundingClientRect();
      if (s.overflowX !== 'visible') {
        l = Math.max(l, pr.left);
        rt = Math.min(rt, pr.right);
      }
      if (s.overflowY !== 'visible') {
        t = Math.max(t, pr.top);
        b = Math.min(b, pr.bottom);
      }
      if (rt - l < 4 || b - t < 4) return null;
    }
    return { left: l, top: t, width: rt - l, height: b - t };
  }

  const VIS = { checkOpacity: true, checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true };

  function draw() {
    raf = 0;
    if (!active) return;
    // Read everything first, write afterwards: no layout thrashing.
    const origin = host.getBoundingClientRect();
    const boxes = [];
    for (const a of onScreen) {
      const info = tracked.get(a);
      if (!info || !wanted(info)) continue;
      if (a.checkVisibility && !a.checkVisibility(VIS)) continue;
      let r = rectOf(a);
      if (r && partial.has(a)) r = clipToAncestors(a, r);
      if (!r) continue;
      boxes.push({
        x: Math.round(r.left - origin.left) - 3,
        y: Math.round(r.top - origin.top) - 3,
        w: Math.round(r.width) + 6,
        h: Math.round(r.height) + 6,
        follow: info.follow,
      });
    }
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      let item = pool[i];
      if (!item) {
        const el = document.createElement('div');
        const badge = document.createElement('b');
        el.append(badge);
        layer.append(el);
        item = pool[i] = { el, badge, key: '' };
      }
      const key = `${b.x},${b.y},${b.w},${b.h},${b.follow}`;
      if (item.key === key) continue;
      item.key = key;
      item.el.className = b.follow ? 'box' : 'box no';
      item.el.style.cssText = `transform:translate(${b.x}px,${b.y}px);width:${b.w}px;height:${b.h}px`;
      item.badge.textContent = b.follow ? 'DO' : 'NO';
    }
    for (let i = boxes.length; i < pool.length; i++) {
      if (pool[i].key === 'hidden') continue;
      pool[i].key = 'hidden';
      pool[i].el.style.cssText = 'display:none';
    }
  }

  function schedule() {
    if (active && !raf) raf = requestAnimationFrame(draw);
  }

  function scheduleScan() {
    clearTimeout(scanTimer);
    scanTimer = setTimeout(scan, 250);
  }

  function enable() {
    if (active || !document.documentElement) return;
    active = true;
    host = document.createElement('dfnf-overlay');
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = CSS;
    layer = document.createElement('div');
    root.append(style, layer);
    document.documentElement.append(host);

    io = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting) onScreen.add(e.target);
          else onScreen.delete(e.target);
          // Partly cut off by a scroller or overflow-hidden parent (or by the screen edge).
          if (e.isIntersecting && e.intersectionRatio < 0.99) partial.add(e.target);
          else partial.delete(e.target);
        }
        schedule();
      },
      { rootMargin: '150px', threshold: [0, 0.99] },
    );
    mo = new MutationObserver(scheduleScan);
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['href', 'rel'] });
    addEventListener('scroll', schedule, { capture: true, passive: true });
    addEventListener('resize', schedule, { passive: true });
    // Catches layout shifts that fire no event (late images, animations, opened menus).
    tick = setInterval(() => {
      if (!document.hidden && onScreen.size) schedule();
    }, 500);
    scan();
  }

  function disable() {
    if (!active) return;
    active = false;
    io.disconnect();
    mo.disconnect();
    removeEventListener('scroll', schedule, { capture: true });
    removeEventListener('resize', schedule);
    clearInterval(tick);
    clearTimeout(scanTimer);
    cancelAnimationFrame(raf);
    raf = 0;
    host.remove();
    tracked.clear();
    onScreen.clear();
    partial.clear();
    pool.length = 0;
    host = layer = io = mo = null;
  }

  function apply(next) {
    cfg = { ...DEFAULTS, ...(next || {}) };
    if (!cfg.enabled) return disable();
    if (!active) enable();
    else schedule();
  }

  if (!hasStore) return apply(null);
  try {
    chrome.storage.local.get(KEY).then((s) => apply(s[KEY]), () => {});
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes[KEY]) apply(changes[KEY].newValue);
    });
  } catch { /* extension was reloaded: this old copy just stops */ }
})();
