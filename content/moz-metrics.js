// Reads Moz Domain Analysis values visible on the page.
(() => {
  const domain = new URLSearchParams(location.search).get('site') || '';
  const maxWaitAt = Date.now() + 12000;
  let finished = false;
  let settleTimer;
  let settleSignature = '';
  let lastScanAt = 0;

  function valueFor(lines, label) {
    const wanted = label.toLowerCase();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/[®™]/g, '').trim();
      const inline = line.match(new RegExp(`^${wanted}(?:\\s*\\([^)]*\\))?\\s*[:\\-]?\\s*(\\d[\\d,.]*\\s*[KMB]?%?)$`, 'i'));
      if (inline) return inline[1].replace(/\s+/g, '');
      if (line.toLowerCase() !== wanted && !line.toLowerCase().startsWith(`${wanted} `)) continue;
      for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
        const value = lines[j].trim();
        if (/^\d[\d,.]*\s*[KMB]?%?$/i.test(value)) return value.replace(/\s+/g, '');
      }
    }
    return null;
  }

  function homePageAuthority() {
    let best = null;
    const target = domain.toLowerCase().replace(/^www\./, '');
    for (const table of document.querySelectorAll('table')) {
      const headers = [...table.querySelectorAll('thead th, tr:first-child th')];
      const paIndex = headers.findIndex((cell) => /^(?:pa|page authority)$/i.test(cell.textContent.trim()));
      for (const row of table.querySelectorAll('tr')) {
        const anchor = row.querySelector('a[href]');
        const cells = row.querySelectorAll('td');
        if (!anchor || !cells.length) continue;
        try {
          const url = new URL(anchor.href, location.href);
          if (url.pathname !== '/' || url.hostname.toLowerCase().replace(/^www\./, '') !== target) continue;
          const cell = cells[paIndex >= 0 ? paIndex : cells.length - 1];
          const value = cell?.textContent.trim();
          if (/^\d+(?:\.\d+)?$/.test(value) && (best == null || Number(value) > Number(best))) best = value;
        } catch {
          // Ignore malformed page links in the report table.
        }
      }
    }
    return best;
  }

  function scan() {
    const lines = (document.body?.innerText || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const metrics = {
      domainAuthority: valueFor(lines, 'Domain Authority'),
      spamScore: valueFor(lines, 'Spam Score'),
      linkingRootDomains: valueFor(lines, 'Linking Root Domains'),
      rankingKeywords: valueFor(lines, 'Ranking Keywords'),
      pageAuthority: homePageAuthority(),
    };
    return Object.fromEntries(Object.entries(metrics).filter(([, value]) => value));
  }

  function send(metrics, reason) {
    try {
      chrome.runtime.sendMessage({ type: 'custom-seo-metrics', provider: 'moz-domain-analysis', domain, metrics, reason }).catch(() => {});
    } catch {
      // The extension may have been reloaded while the page was open.
    }
  }

  function finish(metrics, reason) {
    if (finished) return;
    finished = true;
    observer.disconnect();
    clearInterval(timer);
    clearTimeout(settleTimer);
    if (Object.keys(metrics).length) send(metrics);
    else send(null, reason || 'Moz did not show readable metrics. Its free reports may be limited or temporarily unavailable.');
  }

  function check() {
    if (Date.now() - lastScanAt < 250) return;
    lastScanAt = Date.now();
    const metrics = scan();
    if (Object.keys(metrics).length) {
      if (Object.keys(metrics).length === 5) {
        finish(metrics);
        return;
      }
      const signature = JSON.stringify(metrics);
      if (signature !== settleSignature) {
        settleSignature = signature;
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          const latest = scan();
          if (Object.keys(latest).length === 5 || Date.now() >= maxWaitAt) finish(latest);
          else if (Object.keys(latest).length) send(latest);
        }, 700);
      }
      if (Date.now() >= maxWaitAt) finish(metrics);
    } else if (Date.now() >= maxWaitAt) {
      finish(metrics, 'Moz did not show readable metrics before the timeout.');
    }
  }

  const observer = new MutationObserver(check);
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  const timer = setInterval(check, 300);
  check();
})();
