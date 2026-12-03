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
    { key: 'visits', label: 'Est. visits' },
    { key: 'visits', label: 'Estimated visits' },
    { key: 'uniqueVisitors', label: 'Unique visitors' },
    { key: 'pageViews', label: 'Page views' },
    { key: 'organicTraffic', label: 'Organic traffic' },
  ];
  let maxWaitAt = 0;
  const readyDeadline = Date.now() + 5000;
  let finished = false;
  let started = false;
  let submitted = false;
  let settleTimer;
  let settleSignature = '';
  let readyTimer;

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
    const report = [...document.querySelectorAll('[role="dialog"], dialog')].find((dialog) => {
      const text = dialog.innerText || '';
      return /(?:est\.\s*)?visits/i.test(text) && /unique visitors/i.test(text) && /page views/i.test(text);
    });
    if (!report) return {};
    const lines = (report.innerText || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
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
    if (!metrics.organicTraffic) {
      for (const row of document.querySelectorAll('table tr')) {
        const cells = row.querySelectorAll('td');
        if (cells.length < 2 || normalizeLabel(cells[0].innerText || cells[0].textContent) !== 'organic search') continue;
        const value = metricValue(cells[1].innerText || cells[1].textContent || '');
        if (value) {
          metrics.organicTraffic = value;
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
      if (metrics.visits && metrics.uniqueVisitors && metrics.pageViews && metrics.organicTraffic) finish(metrics);
      else {
        const signature = JSON.stringify(metrics);
        if (signature !== settleSignature) {
          settleSignature = signature;
          clearTimeout(settleTimer);
          settleTimer = setTimeout(() => {
            const latest = scan();
            if (latest.visits && latest.uniqueVisitors && latest.pageViews && latest.organicTraffic) finish(latest);
            else send(latest);
          }, 600);
        }
      }
      if (Date.now() >= maxWaitAt) finish(metrics);
      return;
    }
    if (!submitted) {
      const submit = [...document.querySelectorAll('button')].find((button) => /check traffic/i.test(button.innerText || ''));
      if (submit) {
        submitted = true;
        submit.click();
      }
    }
    if (Date.now() >= maxWaitAt) {
      finish(null);
    }
  }

  async function start() {
    let response;
    try {
      response = await chrome.runtime.sendMessage({ type: 'custom-traffic-ready', domain });
    } catch {
      response = null;
    }
    if (!response?.ok || !response.result) {
      if (!started && Date.now() < readyDeadline) readyTimer = setTimeout(start, 250);
      return;
    }

    started = true;
    maxWaitAt = Date.now() + 30000;
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    timer = setInterval(check, 250);
    check();
  }

  const observer = new MutationObserver(check);
  let timer;
  start();
})();
