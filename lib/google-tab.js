// One background Google tab that answers `site:` queries one at a time (for extension pages).
// content/serp.js reads the result page and reports back; a captcha pauses the query until the
// user solves it in that tab.

// The tab opens in a private window when that option is on (see private-window.js).

import { openPrivateTab, showPrivateCaptcha, usePrivateWindow } from './private-window.js';

const normQuery = (q) => {
  let s = String(q || '');
  try {
    s = decodeURIComponent(s);
  } catch {
    // keep
  }
  return s.replace(/^site:\s*/i, '').replace(/\/+$/, '').trim().toLowerCase();
};

/** onCaptcha(true|false) is called when Google starts / stops asking for a captcha. */
export function createGoogleTab({ onCaptcha = () => {} } = {}) {
  const G = { tabId: null, private: false, waiter: null, captcha: false };

  const setCaptcha = (on) => {
    if (G.captcha === on) return;
    G.captcha = on;
    onCaptcha(on);
  };

  async function tab() {
    if (G.tabId != null) {
      try {
        await chrome.tabs.get(G.tabId);
        return G.tabId;
      } catch {
        G.tabId = null;
      }
    }
    const hidden = (await usePrivateWindow()) ? await openPrivateTab('about:blank') : null;
    G.private = !!hidden;
    if (hidden) {
      G.tabId = hidden.id;
      return hidden.id;
    }
    // getCurrent: the extension page that asked; none in the service worker.
    const me = await Promise.resolve(chrome.tabs.getCurrent?.()).catch(() => null);
    const created = await chrome.tabs.create({ url: 'about:blank', active: false, ...(me ? { windowId: me.windowId, index: me.index + 1 } : {}) });
    G.tabId = created.id;
    // The page sits in a tab group ("Group tabs" in the popup): its Google tab joins the same group.
    if (me?.groupId > -1) chrome.tabs.group({ groupId: me.groupId, tabIds: created.id }).catch(() => {});
    chrome.runtime.sendMessage({ type: 'captcha-watch', tabId: created.id }).catch(() => {}); // the worker watches its captcha
    return created.id;
  }

  /**
   * Runs one `site:…` query. Resolves with { state: indexed | none | unknown, count, total, more, urls },
   * or null when cancelled. 0 results outside a private window are "unknown", not "none".
   */
  async function search(query, signal) {
    let tabId;
    try {
      tabId = await tab();
    } catch {
      return { state: 'unknown' };
    }
    if (signal.aborted) return null;
    const res = await ask(tabId, query, signal);
    return res?.state === 'none' && !G.private ? { state: 'unknown' } : res;
  }

  function ask(tabId, query, signal) {
    const result = new Promise((resolve) => {
      const finish = (res) => {
        if (G.waiter?.finish !== finish) return;
        clearTimeout(G.waiter.timer);
        G.waiter = null;
        signal.removeEventListener('abort', onAbort);
        resolve(res);
      };
      const onAbort = () => finish(null);
      signal.addEventListener('abort', onAbort, { once: true });
      G.waiter = { tabId, q: normQuery(query), finish, timer: setTimeout(() => finish({ state: 'unknown' }), 30000) };
    });
    chrome.tabs.update(tabId, { url: `https://www.google.com/search?q=${encodeURIComponent(query)}` }).catch(() => G.waiter?.finish({ state: 'unknown' }));
    return result;
  }

  chrome.runtime.onMessage.addListener((msg, sender) => {
    const w = G.waiter;
    if (msg?.type !== 'serp' || !w || sender.tab?.id !== w.tabId) return;
    if (msg.state === 'blocked') {
      clearTimeout(w.timer); // wait for the captcha to be solved
      setCaptcha(true);
      showPrivateCaptcha(sender.tab);
      return;
    }
    if (normQuery(msg.q) !== w.q) return;
    setCaptcha(false);
    w.finish(msg);
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    if (tabId !== G.tabId) return;
    G.tabId = null;
    setCaptcha(false);
    G.waiter?.finish({ state: 'unknown' });
  });

  return {
    search,
    async close() {
      if (G.tabId == null) return;
      const id = G.tabId;
      G.tabId = null;
      setCaptcha(false);
      await chrome.tabs.remove(id).catch(() => {});
    },
    async focus() {
      if (G.tabId == null) return;
      const t = await chrome.tabs.update(G.tabId, { active: true });
      chrome.windows.update(t.windowId, { focused: true });
    },
  };
}
