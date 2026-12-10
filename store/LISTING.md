# Chrome Web Store listing: Vefogix Studio

Everything to paste into the Chrome Web Store Developer Dashboard, tab by tab.
Replace `[CONTACT EMAIL]` here and in `privacy.html` before submitting.

**Upload:** `store/vefogix-studio-<version>.zip`, made by `node store/build.mjs`.
That is the store build: the same extension without Google captcha auto-solve and without the
`debugger` permission (the store does not allow bot-detection bypass). Test the unpacked copy in
`store/dist/` with "Load unpacked" before uploading.

---

## 1. Package tab

| Field | Value |
| --- | --- |
| Package | `store/vefogix-studio-3.5.0.zip` |
| Name (from the manifest) | Vefogix Studio |
| Summary (from the manifest, max 132 characters) | SEO tools: Index Checker, Blog Checker, site audit, Dofollow Nofollow Checker and Broken Link Checker with whole-site crawl. |

## 2. Store listing tab

**Category:** Tools (under Productivity), or Developer Tools if Tools is not offered.
**Language:** English

**Detailed description** (paste as is):

```
Vefogix Studio puts five SEO tools in one extension, for link builders, SEO agencies and site owners who check many sites a day.

INDEXING CHECKER
• Bulk Google site: checks for a list of domains or URLs: indexed, not indexed and the result count.
• Publisher Site Audit: indexing, blog activity and key numbers for a list of publisher sites in one dashboard.
• Right-click any page, link or selected domains: "Check indexing" or "Full site audit".

BLOG CHECKER
• For each site: the latest post, its date, category and author, read from the WordPress API, RSS feed or sitemap.
• Shows whether the newest posts are indexed in Google.
• View posts from the last 1, 2 or 3 months to judge how active a blog is.

DOFOLLOW NOFOLLOW CHECKER
• Green DO / red NO badges on every link of the page (nofollow, sponsored and ugc count as NO).
• A searchable list of the links on the current page.
• Bulk backlink checker: is your link on each page, dofollow or nofollow, with its anchor text and HTTP status.

BROKEN LINK CHECKER
• Check the open page, a pasted list of URLs, or crawl a whole website (up to 5,000 pages).
• Finds broken links (404, 410, server errors), soft 404s, redirect chains, redirect loops and expired domains you may be able to register.
• For broken blog links, suggests a newer post of the same site to link instead. Every suggestion is opened first and only shown if it works: same site, 200 OK, not a soft 404. Posts indexed in Google come first.
• Filters, search, re-check, and export to Excel or CSV.

CUSTOM URLS
• Open your own URL templates for every domain in a list (for example your favourite metrics tools) and collect the numbers into one table.

PRIVATE BY DESIGN
• The websites, URLs and keywords you check, and all results, stay in your browser.
• Only usage counts (which tool, how many items) are sent to Vefogix, with a random install ID. Your Google account email is added only if you allow it, and you can change that any time.
• Website access is asked for only when you start a check.

Shortcuts: Alt+Shift+I opens Vefogix Studio, Alt+Shift+S checks the current tab's indexing, Alt+Shift+D shows or hides DO / NO badges.
```

**Graphic assets** (all in `store/assets/`):

| Field | File | Size |
| --- | --- | --- |
| Store icon | `icons/icon128.png` | 128×128 |
| Screenshot 1 | `store/assets/screenshot-1-broken-links.png` | 1280×800 |
| Screenshot 2 | `store/assets/screenshot-2-suggestions.png` | 1280×800 |
| Screenshot 3 | `store/assets/screenshot-3-tools.png` | 1280×800 |
| Screenshot 4 | `store/assets/screenshot-4-privacy.png` | 1280×800 |
| Small promo tile | `store/assets/promo-small-440x280.png` | 440×280 |
| Marquee promo tile | `store/assets/promo-marquee-1400x560.png` | 1400×560 |

**Official URL / Homepage URL:** https://www.vefogix.com (optional)
**Support URL:** a page or `mailto:[CONTACT EMAIL]` (optional)

## 3. Privacy tab

**Single purpose** (paste):

```
Vefogix Studio is an SEO checking toolkit: it checks websites the user chooses for indexing, blog activity, dofollow / nofollow links and broken links, and shows the results in the extension.
```

**Permission justifications** (one box per permission):

| Permission | Justification (paste) |
| --- | --- |
| storage | Keeps the user's domain lists, results and settings in the browser so they survive closing the popup. |
| unlimitedStorage | Crawls of large websites store tens of thousands of checked URLs and links locally; the default quota is too small for them. |
| tabs | Opens Google search, blog and metrics pages in background tabs for the checks the user starts, reads their URL to know which check a tab belongs to, and closes them when done. |
| tabGroups | Groups the tabs a bulk check opens ("site: 25", "Blog check") so they don't clutter the user's window. |
| contextMenus | Adds the right-click items "Check indexing", "Full site audit" and "Blog check" for a page, link or selected domains. |
| identity | Reads the email of the Google account Chrome is signed in with, only after the user allows it on the first-run privacy screen, to show their usage in their team's Vefogix Studio dashboard. |
| identity.email | Same as identity: the signed-in account's email, sent with usage counts only with the user's consent. |
| activeTab | Reads the links of the page the user is on when they press Check in the Broken Link Checker or Dofollow Checker. |
| scripting | Runs a read-only script in the current tab to collect its links (Broken Link Checker, Dofollow badges); badges are injected only while the user has them switched on. |
| webRequest | Records the redirect chain (301, 302, …) of the extension's own link checks, which fetch() hides, to report redirects and loops correctly. |
| Host permission `<all_urls>` (optional) | Requested only when the user starts a check: the user chooses which websites to check, so any site may need to be read to get its pages, links and status codes. |
| Content scripts on google.com/search and bing.com/search | Reads the result page of the site: searches the extension opened to report Indexed / Not indexed and the result count. Tabs the extension did not open are ignored. |
| Content scripts on ahrefs.com and moz.com | For the Custom URLs tool: when the user opens these pages through their own templates, reads the numbers shown on the page into the user's results table. |

**Are you using remote code?** No, I am not using remote code. (All JavaScript is in the package.)

**Data usage** (tick these and only these):

| What the form asks | Answer |
| --- | --- |
| Personally identifiable information | **Yes**: email address of the signed-in Google account, only with the user's consent |
| Health information | No |
| Financial and payment information | No |
| Authentication information | No |
| Personal communications | No |
| Location | No |
| Web history | No |
| User activity | No |
| Website content | No (pages are read in the browser; nothing is sent off the device) |

Certify all three statements:
- I do not sell or transfer user data to third parties, outside of the approved use cases.
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

**Privacy policy URL:** host `privacy.html` (it is also inside the extension) at a public address,
for example `https://www.vefogix.com/privacy` or `https://vefogixstudio.vercel.app/privacy`, and
paste that URL. GitHub Pages or Google Sites also work.

## 4. Distribution tab

- **Visibility:** Public (anyone can find it), or Unlisted (only people with the link; good for a
  first release to your team and clients).
- **Regions:** All regions.
- **Pricing:** Free.

## 5. Account (one time, before the first upload)

1. Sign in at https://chrome.google.com/webstore/devconsole with the Google account that will own the listing.
2. Turn on 2-Step Verification for that account.
3. Pay the one-time US$5 registration fee and accept the developer agreement.
4. Verify the contact email and fill the trader / non-trader declaration.

## 6. Before you press Submit

- [ ] `[CONTACT EMAIL]` replaced in `privacy.html` and this file, and `node store/build.mjs` run again.
- [ ] `privacy.html` hosted and its URL pasted in the Privacy tab.
- [ ] `store/dist/` loaded unpacked in Chrome: every tool opens, the first-run privacy screen shows, no errors on `chrome://extensions`.
- [ ] Version in the zip name is higher than any version uploaded before.
- [ ] Reply to reviewer questions from the dashboard email; first review usually takes a few days.

## Notes for reviewers (optional "Notes" field, if asked)

```
Website access is optional and requested at runtime when the user starts a check. The extension fetches only pages of websites the user enters, and opens Google/Bing site: searches in background tabs at the user's request, with a delay between searches. When Google shows a captcha, the queue pauses and the user solves it in the tab. Usage counts are sent to vefogixstudio.vercel.app; the account email is included only after the user allows it on the first-run screen.
```
