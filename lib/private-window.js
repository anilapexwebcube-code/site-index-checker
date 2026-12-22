// Option "Open in a private window": Google can answer a `site:` search with 0 results in one Chrome
// profile (its account, cookies, search settings or extensions) while a private window shows the
// site's pages. Chrome allows this only while "Allow in Incognito" is on for the extension; until
// then searches open in the profile, and a 0 from there is shown as not confirmed.

import { withDefaults } from './parse.js';

export async function privateAllowed() {
  try {
    return !!(await chrome.extension.isAllowedIncognitoAccess());
  } catch {
    return false;
  }
}

/** The option is on and Chrome allows it. */
export async function usePrivateWindow() {
  const { settings } = await chrome.storage.local.get('settings');
  return withDefaults(settings).privateWindow && (await privateAllowed());
}

/** Opens url in private window `windowId`, or in a new one when that is gone. The tab, or null. */
export async function openPrivateTab(url, { windowId = null, active = false } = {}) {
  try {
    if (windowId != null) {
      const tab = await chrome.tabs.create({ windowId, url, active }).catch(() => null);
      if (tab) {
        if (active) await chrome.windows.update(windowId, { focused: true }).catch(() => {});
        return tab;
      }
    }
    const win = await chrome.windows.create({ url, incognito: true, focused: active });
    return win?.tabs?.[0] || (win ? (await chrome.tabs.query({ windowId: win.id }))[0] : null) || null;
  } catch {
    return null; // private windows are switched off (policy)
  }
}

/** A captcha in the private window is the user's to solve: its tab comes forward, the window flashes. */
export async function showPrivateCaptcha(tab) {
  if (!tab?.incognito) return;
  await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  await chrome.windows.update(tab.windowId, { drawAttention: true }).catch(() => {});
}
