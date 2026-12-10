// Popup entry point for Vefogix Studio.
// Opens the tool the user chose last time. With no choice yet (first open), or when a tool's
// "Switch tool" button sent us here (#choose), it shows the chooser instead.
//
// Indexing Checker, Blog Checker and Custom URLs share one popup (popup.html), which reads its
// mode from the `toolMode` key it has always used; choosing one of them just sets that key.

const KEY = 'vs:tool';
const MODE_KEY = 'toolMode';
const INDEX_MODES = ['index', 'blog', 'custom'];
const OWN_PAGES = { dofollow: '../dofollow/popup.html', broken: '../brokenlinks/popup.html' };
const pageFor = (tool) => OWN_PAGES[tool] || (INDEX_MODES.includes(tool) ? 'popup.html' : null);

const USAGE_KEY = 'vefogixUsage'; // lib/vefogix-usage.js: { install, queue, consent }
const choosing = location.hash === '#choose';
let current = null;
let consent = null;
try {
  const s = await chrome.storage.local.get([KEY, MODE_KEY, USAGE_KEY]);
  current = s[KEY] || null;
  consent = s[USAGE_KEY]?.consent || null;
  // Inside the shared popup the mode can also change by itself (a "Blog check" from the
  // right-click menu, for example), so the stored mode is the truth for those three.
  if (current && !OWN_PAGES[current]) current = INDEX_MODES.includes(s[MODE_KEY]) ? s[MODE_KEY] : 'index';
} catch { /* storage unavailable: just show the chooser */ }

async function answer(value) {
  try {
    const s = (await chrome.storage.local.get(USAGE_KEY))[USAGE_KEY] || {};
    await chrome.storage.local.set({ [USAGE_KEY]: { ...s, consent: value, consentAt: new Date().toISOString() } });
  } catch { /* asked again next time */ }
  const back = location.hash === '#privacy' ? '#choose' : '';
  history.replaceState(null, '', location.pathname + back);
  location.reload();
}

if (!consent || location.hash === '#privacy') {
  document.getElementById('consentYes').addEventListener('click', () => answer('yes'));
  document.getElementById('consentNo').addEventListener('click', () => answer('no'));
  if (consent) document.getElementById(consent === 'yes' ? 'consentYes' : 'consentNo').classList.add('chosen');
  document.getElementById('consent').hidden = false;
} else if (!choosing && pageFor(current)) {
  location.replace(pageFor(current));
} else {
  document.getElementById('privacyLink').addEventListener('click', (e) => {
    e.preventDefault();
    history.replaceState(null, '', location.pathname + '#privacy');
    location.reload();
  });
  if (choosing) document.getElementById('sub').textContent = 'Switch to another tool';
  for (const btn of document.querySelectorAll('.tool')) {
    const tool = btn.dataset.tool;
    const isCurrent = tool === current;
    btn.classList.toggle('is-current', isCurrent);
    btn.querySelector('.current').hidden = !isCurrent;
    btn.addEventListener('click', async () => {
      try {
        const patch = { [KEY]: tool };
        if (INDEX_MODES.includes(tool)) patch[MODE_KEY] = tool;
        await chrome.storage.local.set(patch);
      } catch { /* still open the tool */ }
      location.replace(pageFor(tool));
    });
  }
  document.getElementById('chooser').hidden = false;
}
