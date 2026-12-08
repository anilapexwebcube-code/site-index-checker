// Link analysis shared by the bulk checker (parsed HTML), the popup and the rendered-page scan
// (live DOM). Classic script on purpose: it is also injected into web pages, where it must not
// leak anything except the single DFNF global.
(function (root) {
  if (root.DFNF) return;

  /** rel="nofollow sponsored" or rel="ugc,nofollow" -> { nofollow, sponsored, ugc } */
  function relFlags(rel) {
    const tokens = String(rel || '').toLowerCase().split(/[\s,]+/);
    return {
      nofollow: tokens.includes('nofollow'),
      sponsored: tokens.includes('sponsored'),
      ugc: tokens.includes('ugc'),
    };
  }

  /** "noindex, nofollow" / "none" -> { nofollow, noindex } */
  function robotsFlags(content) {
    const tokens = String(content || '').toLowerCase().split(',').map((t) => t.trim());
    const none = tokens.includes('none');
    return { nofollow: none || tokens.includes('nofollow'), noindex: none || tokens.includes('noindex') };
  }

  /**
   * X-Robots-Tag header. Values may be scoped to a crawler ("googlebot: nofollow"); only
   * unscoped rules and rules for Googlebot count.
   */
  function xRobotsFlags(header) {
    const out = { nofollow: false, noindex: false };
    if (!header) return out;
    let applies = true;
    for (let token of String(header).toLowerCase().split(',')) {
      token = token.trim();
      const m = token.match(/^([a-z0-9_-]+)\s*:\s*(.*)$/);
      if (m && m[1] !== 'unavailable_after' && m[1] !== 'max-snippet' && m[1] !== 'max-image-preview' && m[1] !== 'max-video-preview') {
        applies = m[1] === 'googlebot';
        token = m[2];
      }
      if (!applies) continue;
      if (token === 'nofollow' || token === 'none') out.nofollow = true;
      if (token === 'noindex' || token === 'none') out.noindex = true;
    }
    return out;
  }

  function normHost(host) {
    return String(host || '').toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  }

  /** Same host, or one is a subdomain of the other. */
  function sameSite(a, b) {
    a = normHost(a);
    b = normHost(b);
    return !!a && !!b && (a === b || a.endsWith('.' + b) || b.endsWith('.' + a));
  }

  /** "example.com", "https://www.example.com/page" -> { host, path } (path '' for the homepage) */
  function parseTarget(input) {
    let s = String(input || '').trim();
    if (!s) return null;
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = 'https://' + s.replace(/^\/+/, '');
    try {
      const u = new URL(s);
      if (!u.hostname.includes('.')) return null;
      const path = u.pathname.replace(/\/+$/, '');
      return { host: normHost(u.hostname), path };
    } catch {
      return null;
    }
  }

  /** 0 = no match, 1 = same domain (or subdomain), 2 = also the exact target URL path */
  function matchTarget(href, target) {
    let u;
    try {
      u = new URL(href);
    } catch {
      return 0;
    }
    const host = normHost(u.hostname);
    if (host !== target.host && !host.endsWith('.' + target.host)) return 0;
    if (!target.path) return 2;
    return host === target.host && u.pathname.replace(/\/+$/, '') === target.path ? 2 : 1;
  }

  function anchorText(a) {
    let text = (a.textContent || '').replace(/\s+/g, ' ').trim();
    let image = false;
    if (!text) {
      const img = a.querySelector('img, svg');
      if (img) {
        image = true;
        text = (img.getAttribute('alt') || '').trim();
      }
      if (!text) text = (a.getAttribute('aria-label') || a.getAttribute('title') || '').trim();
    }
    return { text: text.slice(0, 300), image };
  }

  /**
   * Every http(s) link in the document.
   * baseUrl is the URL the document was loaded from (after redirects).
   */
  function collect(doc, baseUrl) {
    let base = baseUrl;
    const baseEl = doc.querySelector('base[href]');
    if (baseEl) {
      try {
        base = new URL(baseEl.getAttribute('href'), baseUrl).href;
      } catch { /* keep baseUrl */ }
    }

    let nofollow = false;
    let noindex = false;
    const metas = [];
    for (const m of doc.querySelectorAll('meta[name][content]')) {
      const name = m.getAttribute('name').trim().toLowerCase();
      if (name !== 'robots' && name !== 'googlebot') continue;
      const content = m.getAttribute('content');
      metas.push(content.trim());
      const f = robotsFlags(content);
      nofollow = nofollow || f.nofollow;
      noindex = noindex || f.noindex;
    }

    const links = [];
    for (const a of doc.querySelectorAll('a[href], area[href]')) {
      const raw = (a.getAttribute('href') || '').trim();
      if (!raw || raw[0] === '#') continue;
      // Parsed without scripting, <noscript> content shows up as elements; a real browser
      // (and Googlebot, which renders JavaScript) never sees those links.
      if (a.closest('noscript, template')) continue;
      let url;
      try {
        url = new URL(raw, base);
      } catch {
        continue;
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
      const rel = (a.getAttribute('rel') || '').trim();
      const f = relFlags(rel);
      const t = anchorText(a);
      links.push({
        href: url.href,
        host: normHost(url.hostname),
        rel,
        nofollow: f.nofollow,
        sponsored: f.sponsored,
        ugc: f.ugc,
        text: t.text,
        image: t.image,
      });
    }

    const canonicalEl = doc.querySelector('link[rel~="canonical" i][href]');
    return {
      links,
      page: {
        title: (doc.title || '').replace(/\s+/g, ' ').trim().slice(0, 200),
        metaRobots: metas.join(' | '),
        nofollow,
        noindex,
        canonical: canonicalEl ? canonicalEl.getAttribute('href').trim() : '',
      },
    };
  }

  /** A link passes authority only without nofollow/sponsored/ugc and without a page-level nofollow. */
  function isFollow(link, pageNofollow) {
    return !pageNofollow && !link.nofollow && !link.sponsored && !link.ugc;
  }

  /** Short label for the rel attribute: "sponsored", "nofollow ugc", or "" for a plain link. */
  function relLabel(link) {
    return ['nofollow', 'sponsored', 'ugc'].filter((k) => link[k]).join(' ');
  }

  root.DFNF = { relFlags, robotsFlags, xRobotsFlags, normHost, sameSite, parseTarget, matchTarget, collect, isFollow, relLabel };
})(typeof globalThis !== 'undefined' ? globalThis : this);
