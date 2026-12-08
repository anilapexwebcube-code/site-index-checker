// Injected on demand (after lib/core.js) to read the links of the live, rendered page.
// The value of the last expression is what chrome.scripting.executeScript returns.
(() => {
  const data = DFNF.collect(document, document.baseURI);
  data.url = location.href;  return data;
})();
