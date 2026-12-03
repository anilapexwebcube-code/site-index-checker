// Submits the prefilled Ahrefs authority checker only for a custom-URL result tab.
(() => {
  const domain = new URLSearchParams(location.search).get('input') || '';
  let maxWaitAt = 0;
  const readyDeadline = Date.now() + 5000;
  let submitted = false;
  let finished = false;
  let started = false;
  let timer;
  let readyTimer;
  let settleTimer;
  let settleSignature = '';
  let lastScanAt = 0;

  function valueFor(lines, label) {
    const wanted = label.toLowerCase();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/[®™]/g, '').trim();
      const inline = line.match(new RegExp(`^${wanted}\\s*[:\\-]?\\s*(\\d[\\d,.]*\\s*[KMB]?%?)$`, 'i'));
      if (inline) return inline[1].replace(/\s+/g, '');
      if (line.toLowerCase() !== wanted && !line.toLowerCase().startsWith(`${wanted} `)) continue;
      for (let j = i + 1; j < Math.min(lines.length, i + 4); j++) {
        const value = lines[j].trim();
        if (/^\d[\d,.]*\s*[KMB]?%?$/i.test(value)) return value.replace(/\s+/g, '');
      }
    }
    return null;
  }

  function scan() {
    let best = {};
    for (const dialog of document.querySelectorAll('[role="dialog"], dialog')) {
      const lines = (dialog.innerText || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const metrics = Object.fromEntries(
        [
        ['domainRating', valueFor(lines, 'Domain Rating')],
        ['backlinks', valueFor(lines, 'Backlinks')],
        ['linkingWebsites', valueFor(lines, 'Linking websites')],
        ].filter(([, value]) => value)
      );
      if (metrics.domainRating) return metrics;
      if (Object.keys(metrics).length > Object.keys(best).length) best = metrics;
    }
    return best;
  }

  function send(metrics, reason) {
    try {
      chrome.runtime.sendMessage({ type: 'custom-seo-metrics', provider: 'ahrefs-authority', domain, metrics, reason }).catch(() => {});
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
    else send(null, reason || 'Ahrefs did not show a readable Domain Rating.');
  }

  function check() {
    if (Date.now() - lastScanAt < 250) return;
    lastScanAt = Date.now();
    const metrics = scan();
    if (Object.keys(metrics).length) {
      if (metrics.domainRating && metrics.backlinks && metrics.linkingWebsites) finish(metrics);
      else {
        const signature = JSON.stringify(metrics);
        if (signature !== settleSignature) {
          settleSignature = signature;
          clearTimeout(settleTimer);
          settleTimer = setTimeout(() => {
            const latest = scan();
            if (latest.domainRating && latest.backlinks && latest.linkingWebsites) finish(latest);
            else send(latest);
          }, 700);
        }
      }
      if (Date.now() >= maxWaitAt) {
        finish(metrics, 'Ahrefs returned only partial authority metrics before the timeout.');
      }
      return;
    }
    if (!submitted) {
      const submit = [...document.querySelectorAll('button')].find((button) => /check authority/i.test(button.innerText || ''));
      if (submit) {
        submitted = true;
        submit.click();
      } else if (Date.now() >= maxWaitAt) {
        finish({}, 'Ahrefs authority checker form was not available.');
      }
      return;
    }
    if (Date.now() >= maxWaitAt) finish({}, 'Ahrefs did not return a Domain Rating. The checker may require interaction or be temporarily unavailable.');
  }

  async function start() {
    let response;
    try {
      response = await chrome.runtime.sendMessage({ type: 'custom-authority-ready', domain });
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
    timer = setInterval(check, 300);
    check();
  }

  const observer = new MutationObserver(check);
  start();
})();
