// fetch() in a browser follows redirects without saying how (301? 302? how many hops?).
// chrome.webRequest still sees every hop, so the extension's own requests are recorded here and
// the Broken Link Checker can show the full chain. Needs the "webRequest" permission and access
// to the sites (the user grants that before any check).

const hops = new Map(); // url -> { code, to, at }
let started = false;

export function startRedirectLog() {
  if (started) return true;
  if (typeof chrome === 'undefined' || !chrome.webRequest?.onBeforeRedirect) return false;
  started = true;
  const own = chrome.runtime.getURL('').replace(/\/$/, '');
  chrome.webRequest.onBeforeRedirect.addListener(
    (d) => {
      // Only requests made by this extension (no tab), never the user's own browsing.
      if (d.tabId !== -1 && d.initiator !== own) return;
      if (d.initiator && d.initiator !== own) return;
      hops.set(d.url, { code: d.statusCode, to: d.redirectUrl, at: Date.now() });
      if (hops.size > 30000) {
        const cut = Date.now() - 10 * 60 * 1000;
        for (const [k, v] of hops) if (v.at < cut) hops.delete(k);
      }
    },
    { urls: ['http://*/*', 'https://*/*'] }
  );
  return true;
}

/** The hops from url to finalUrl: [{ url, code }]. chain.loop is set when the hops go round. */
export function chainOf(url, finalUrl) {
  const chain = [];
  const seen = new Set();
  let cur = url;
  while (hops.has(cur) && chain.length < 25) {
    if (seen.has(cur)) {
      chain.loop = true;
      break;
    }
    seen.add(cur);
    const h = hops.get(cur);
    chain.push({ url: cur, code: h.code });
    cur = h.to;
    if (finalUrl && cur === finalUrl) break;
  }
  return chain;
}
