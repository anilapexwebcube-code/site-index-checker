// Reads traffic metrics currently visible on Ahrefs' traffic-checker page.
(() => {
  const params = new URLSearchParams(location.search);
  const domain = params.get('input') || '';
  const send = (metrics, reason) => {
    try {
      chrome.runtime.sendMessage({ type: 'custom-traffic', domain, metrics, reason }).catch(() => {});
    } catch {
      // The extension may have been reloaded while the page was open.
    }
  };

  if (!location.pathname.startsWith('/traffic-checker') && window.top === window) {
    send(null, 'Ahrefs redirected away from the traffic checker.');
    return;
  }

  const metricLabels = [
    { key: 'visits', label: 'Visits' },
    { key: 'uniqueVisitors', label: 'Unique visitors' },
    { key: 'pageViews', label: 'Page views' },
    { key: 'organicTraffic', label: 'Organic traffic' },
  ];
  const maxWaitAt = Date.now() + 8000;
  let finished = false;
  let settleTimer;

  function normalizeLabel(value) {
    return value
      .replace(/[\u00a0\s]+/g, ' ')
      .replace(/[ⓘℹ]/g, '')
      .replace(/\s+i$/i, '')
      .replace(/:$/, '')
      .trim()
      .toLowerCase();
  }

  function metricValue(value) {
    const match = value.match(/^\s*(?:~\s*)?(\d[\d,.]*\s*[KMB]?)(?=\s*(?:[+-]\s*[\d,.]+\s*[KMB]?|\s*$))/i);
    return match?.[1]?.replace(/\s+/g, '') || null;
  }

  function scan() {
    const lines = (document.body?.innerText || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const metrics = {};
    for (let i = 0; i < lines.length; i++) {
      const colonInline = lines[i].match(/^(.+?)\s*:\s*(.+)$/);
      const valueInline = lines[i].match(/^(Visits|Unique visitors|Page views|Organic traffic)(?:\s*[ⓘℹ]|\s+i)?\s+(.+)$/i);
      const inline = colonInline || valueInline;
      const label = normalizeLabel(inline ? inline[1] : lines[i]);
      const spec = metricLabels.find((item) => normalizeLabel(item.label) === label);
      if (!spec || metrics[spec.key]) continue;
      const candidates = [inline?.[2], lines[i + 1], lines[i + 2]].filter(Boolean);
      for (const candidate of candidates) {
        const value = metricValue(candidate);
        if (value) {
          metrics[spec.key] = value;
          break;
        }
      }
    }
    return metrics;
  }

  function finish(metrics) {
    if (finished) return;
    finished = true;
    observer.disconnect();
    clearInterval(timer);
    clearTimeout(settleTimer);
    if (Object.keys(metrics || {}).length) send(metrics);
    else send(null, 'Ahrefs did not show a readable traffic estimate. Sign-in or a Traffic Explorer plan may be required.');
  }

  function check() {
    const metrics = scan();
    if (Object.keys(metrics).length) {
      if (Object.keys(metrics).length >= 3) finish(metrics);
      else {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => finish(scan()), 600);
      }
    } else if (Date.now() >= maxWaitAt) {
      finish(null);
    }
  }

  const observer = new MutationObserver(check);
  observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  const timer = setInterval(check, 250);
  check();
})();
