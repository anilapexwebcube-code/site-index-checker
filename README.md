# Vefogix Studio (Chrome extension)

Several SEO tools in one extension. The first time you click the toolbar icon you **choose a tool**;
after that the icon opens the tool you used last. To change, click the **switch** button
(two arrows) at the top of any tool.

| Tool | What it does |
| --- | --- |
| **Indexing Checker** | Bulk Google `site:` checks and the Publisher Site Audit dashboard. Documented below. |
| **Blog Checker** | Last post, category, author and Google index status for a list of sites. Documented below. |
| **Custom URLs** | Opens your own URL templates for each domain. |
| **Dofollow Nofollow Checker** | Green **DO** / red **NO** badge on every link of the page, a list of the links on the current page, and a bulk backlink checker with Excel export. See [Dofollow Nofollow Checker](#dofollow-nofollow-checker). |
| **Broken Link Checker** | Broken links, soft 404s, redirects and expired domains: on the current page, across a whole website (crawl), or for a list of pages / URLs. See [Broken Link Checker](#broken-link-checker). |

The folder is still called `site-index-checker`; only the extension's name and icon changed.

## Dofollow Nofollow Checker

Files live in `dofollow/`. It does not touch any Index Checker code or data (its settings are
stored under `dfnf:*` keys, the chosen tool under `vs:tool`).

- **Badges on links:** switch on *Show DO / NO badges on links* in its popup. The first time,
  Chrome asks for access to websites; after that every page shows the badges (`Alt+Shift+D`
  turns them on or off). `nofollow`, `sponsored` and `ugc` all count as NO, and so does a
  page-level robots `nofollow`. Filters: *Only DO / Only NO*, *External / Internal*.
  The badge script is registered only while badges are on, so with badges off nothing runs on
  web pages.
- **Links on this page:** counts and a searchable list, with Copy / CSV.
- **Bulk checker** (button in the popup): paste backlink pages and your website; each page is
  reported as Dofollow, Nofollow, Mixed or Link not found, with anchor text, `rel`, HTTP status
  and robots directives. *Deep check* re-reads blocked or JavaScript-built pages in a minimized
  window.

Tests: `npm i --no-save jsdom && node tests/dofollow/core.test.mjs`

## Broken Link Checker

Files live in `brokenlinks/` (pages) and `lib/links.js` (the checker, also runs in Node).
Settings are stored under `bl:opts`, the last results under `bl:last`.

- **Popup**, three tabs. The check runs in the service worker, so closing the popup does not
  stop it; reopen the popup to see it (`lib/bl-job.js`, state in `chrome.storage.session` `bl:job`).
  - *This page:* every link, image, script and stylesheet on the open tab, as the page is shown
    (links added by scripts count). *Highlight* outlines them on the page.
  - *Check URLs:* paste a list (backlinks, old posts) and get each one's status.
  - *Crawl domain:* 100, 500 or 1,000 pages of a site; lists the links with problems.
  - **New post suggestions:** for every broken blog link (a post-like URL, not an image, app
    store or social link), the newest posts of that same site are read (WordPress API, feed or
    sitemap) and one is suggested to link instead. Priority: indexed in Google first (the newest
    posts are looked up with `site:` in a background Google tab), then the same topic as the
    broken URL, then the newest. *Copy suggested URLs* copies them all, one per line; *Copy table*
    copies status, broken URL, anchor, page, suggested URL, title, date and index state.
  - *Excel* downloads Summary, Suggested posts and Results sheets; *Clear* stops the check and
    removes its results.
- **Full page (Bulk checker)**, three modes:
  - *Crawl websites:* follows internal links from the homepage (plus the sitemap, respecting
    robots.txt) up to 100 – 5,000 pages per site and a chosen depth, and checks every link on
    them. A URL linked from many pages is checked once.
  - *Check pages:* only the links on the pages you list (guest posts, resource pages).
  - *Check URLs:* each URL itself (a backlink list, old URLs after a migration).
- **What it finds:** broken (4xx, 5xx, redirect loops, sites that do not connect), **soft 404s**
  ("page not found" pages that answer 200, deep URLs redirected to the homepage, parked
  domains), **expired domains** (DNS lookup, then a registration lookup that says whether the
  domain can be bought), broken **#anchor** links, and redirects with the full chain
  (301 → 302 → 200). Bot protection, rate limits and timeouts are kept apart as *Unverified*,
  not counted as broken; *Open unverified in browser* opens them in a minimized window as a real
  visitor. X, Instagram, LinkedIn and similar sites hide pages from checkers, so their errors are
  Unverified too.
- **For each link:** anchor text, the page it is on, where on the page (content, nav, header,
  footer, sidebar), follow / nofollow / sponsored / ugc, internal / external, and buttons to
  open the page at that link, the Wayback Machine copy, or check again.
- **Views:** Links (every occurrence), Unique URLs, Pages (problems per page). Search, type and
  internal / external filters, sorting. Results are kept after closing the tab.
- **Export:** Excel (Summary, Broken links, Unique URLs, Expired domains, Redirects, Pages, All
  links), CSV of the current view, or Copy for Google Sheets. Import a list from CSV / Excel.

Needs website access (asked on first use) and the `webRequest` permission, which only reads
the redirect hops of the checker's own requests.

Tests: `node --test tests/links.test.mjs` · real sites: `node tests/links-live.mjs crawl 40 example.com`

---

# Index Checker – site: Search & Publisher Site Audit

Two tools in one extension:

1. **Popup**: paste domains and open each one as a Google `site:` search in its own tab, or turn
   open tabs into `site:` searches. Shows which ones are indexed.
2. **Publisher Site Audit dashboard**: a full-page audit for a list of publisher / guest-post
   sites (for example a Vefogix inventory): live status, domain expiry and age, Google indexed
   pages, parked / noindex / suspended detection, activity and more, with Excel export.

3. **Blog Checker**: for a list of websites, shows when the last blog post was published, its
   title, category and author, whether Google has indexed that post, and how many pages of the
   site are indexed. See [Blog Checker](#blog-checker) below.

## Install

1. Open `chrome://extensions` (or `edge://extensions`).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this `site-index-checker` folder.
4. Pin the extension from the puzzle-piece menu.

**Turn on "Allow in Incognito"** (extension card → Details). Searches open in a private window by
default (popup → Options → *Open in a private window*), because Google can answer a `site:` search
with 0 results in one Chrome profile while a private window shows the site's pages. Without that
permission, or with the option off, searches open in the profile and a 0 is shown as *Not
confirmed*, never as *Not indexed*. A captcha in the private window is left for you to solve.
Custom URLs always open in the profile.

After changing any file, click the reload icon on the extension's card.

## Chrome Web Store

`node store/build.mjs` makes `store/vefogix-studio-<version>.zip` (and an unpacked copy in
`store/dist/` to test). The store build leaves out Google captcha auto-solve and the `debugger`
permission: code between `@store-cut` / `@store-end` lines and lines marked `// @store-line` are
removed, `// @store-only` lines are switched on. Listing text, permission reasons and the data form
answers are in [store/LISTING.md](store/LISTING.md); images in `store/assets/` (re-made with
`node store/assets-src/render.mjs` while the folder is served on port 4189). The privacy policy is
`privacy.html`.

On first open the popup asks whether usage counts may include the Google account email
(`vefogixUsage.consent`); without a yes only the random install id is sent.

## Publisher Site Audit (dashboard)

Open it from the popup (grid icon in the header, or **Audit** next to *Open tabs*), or right-click
any page / link / selected domains → *Full site audit*.

**Add sites:** paste domains or URLs, or **Import** a CSV / Excel sheet (drag and drop works too).
The website column is found automatically (headers like *Website*, *Website URL*, *Domain*, *URL*),
and your other columns (price, category, DA…) are kept and come back in the export.

**Run checks:** the first run asks once for permission to load websites. Results are saved as they
arrive, and you can close the tab and continue later.

| Check | What you get |
| --- | --- |
| Website status & SEO signals | HTTP status, response time, HTTPS, redirects to another domain, parked / for-sale page, suspended hosting, empty or default server page, database / PHP errors, `noindex` (meta or header), `robots.txt` blocking Google, canonical to another domain, spam keywords (possible hack), CMS, outbound domains, "Write for us" page |
| Domain expiry & age | Registry data (RDAP): expiry date and days left, creation date and age, registrar, registry status (expired, redemption, hold, grace period), "not registered", parking nameservers |
| Google indexed pages | `site:` result count, read one domain at a time in a background Google tab |
| Last post date | Newest post from the RSS feed, WordPress, or sitemap dates |
| Sitemap page count | URLs in the sitemap, and how many of them Google has indexed |
| Domain history *(off by default, slower)* | First Wayback Machine capture, which flags re-registered (dropped) domains |

**Verdict per site:**

- **Healthy**: keep the listing.
- **Review**: expiring within 30 days, few pages indexed, no HTTPS, slow, inactive, bot protection, etc.
- **Critical**: remove or pause the listing. Covers: expired or unregistered, down, no DNS, parked,
  redirects away, suspended, `noindex`, blocked by `robots.txt`, or not indexed in Google.

**Working with results:** summary cards (click to filter), search (`/`), verdict and issue filters,
sortable columns, and a side panel per site with every detail plus links to Ahrefs, Semrush,
Similarweb, Moz, Wayback and WHOIS. The **Actions** menu re-checks rows in view, re-checks only
Google index, opens `site:` tabs, or removes rows.

**Export:** Excel (`.xlsx`) with three sheets: *Audit* (39+ columns, colour-coded, with a
*Suggested action* column), *Summary* and *Issues*. Also CSV, and *Copy domains*. Export either
everything or just the current filtered view.

**Settings** (sliders icon): turn checks on or off, sites checked at once (3/5/8), Google delay
(2–8 s) and the inactivity threshold (90/180/365 days).

## Blog Checker

**In the popup:** pick **Blog checker** in the tool picker, paste websites and press **Check N
blogs**. The **Results** tab fills in as sites are read: one card per site with the latest post
(title, link, date, author, category), whether Google has the post, the site's indexed pages, and
the older posts on a click. Filters, **Excel**, **Copy**, **Full view** and **Clear** are at the
bottom. The check itself runs in a Blog Checker tab opened in the background, so the popup can be
closed and reopened at any time; keep that tab open until it finishes.

Popup options for the Blog checker: posts per site, the two Google checks, **Group tabs** (the
Blog Checker tab and its Google tab share a *Blog check* tab group), **Open in a new window**,
**Auto-solve Google's captcha** (Buster) and the delay between Google searches.

A blog index with no feed and no dated `<article>` markup (many Next.js sites) is read from its
post links, newest first, with dates taken from the post pages. A sitemap that stamps every URL
with the same date is ignored, because it can't say which post is newest.

**Full page:** the **Blog Checker** tab at the top of the audit dashboard, **Full view** in the
popup, or right-click any page / link / selected domains → *Blog check*.

**Use it:** paste websites (or import a CSV / Excel sheet), pick **Posts per site** (1 / 3 / 5 / 10)
and press **Add & check**. The first run asks once for permission to read websites.

**Older posts too:** instead of a fixed number, pick a period (**1m / 2m / 3m / 6m / 12m**) to read
every post a site published in the last months, up to 50 a site. Each site then shows
"12 posts in 3 months" (a `+` means the site only lists its newest posts, so older ones may be
missing; WordPress sites give the exact count). A site with nothing in the period still shows its
last post. To keep the run short, Google is asked about the newest 5 posts of each site only.

| Column | What you get |
| --- | --- |
| Last post | Publish date of the newest post and how long ago that was. `~` means only a last-updated date was found |
| Latest post | Title and link |
| Category / Author | As published by the site. *not shown* means the site doesn't publish it |
| Post in Google | **Indexed** / **Not indexed** for the post's exact URL (`site:` search). With several posts: `2 of 3` |
| Indexed pages | `site:` result count for the whole site (Google's estimate) |
| Blog status | **Active** (post within 30 days), **Slow**, **Inactive** (nothing for 180 days), **No posts found**, or the site could not be read |

**Where the data comes from**, most reliable first: the WordPress REST API, the RSS / Atom feed,
the sitemap, then dated articles on the blog page. Anything still missing (author, category, publish
date) is read from the post page itself (structured data, meta tags, byline). The side panel shows
which source was used for each site.

**Working with results:** summary cards filter the table (Active, Slow, Inactive, No posts found,
Latest post not in Google, Site not in Google), search covers site, title, author and category, and
every column sorts. Click a row for all posts read, posting frequency and a *Check in Google* link
per post. **Export:** Excel with *Sites*, *Posts* and *Summary* sheets, CSV, or *Copy table* to
paste into Google Sheets.

**Speed:** sites are read 5 at a time (a few seconds each). Google is asked one question at a time
with a delay, so it sets the pace: about 1 + *posts per site* searches per website. Two shortcuts
save searches: a post already listed in the site's `site:` results is marked indexed without its own
search, and a site with nothing in Google has no indexed posts.

**Limits:** sites behind bot protection can't be read (*Blocked by the site*); sites with no feed,
API, sitemap dates or dated articles show *No posts found*; a `site:` search for a post that Google
answers with only other pages shows *Not indexed*, and an unreadable answer shows *Unclear* with a
link to check by hand. Captchas work as in the audit (see *Good to know*).

## Popup: bulk `site:` search

- Paste domains or URLs. `https://www.example.com/blog/?utm=1` becomes `site:example.com/blog`.
  Duplicates and invalid entries are skipped, and a preview shows exactly what will be searched.
- Likely typos such as spaces around dots or repeated dots show a suggested domain in the preview;
  invalid entries continue to be skipped.
- **Open N tabs** (`Ctrl+Enter`). More than 30 asks for confirmation.
- **This tab / All tabs**: reload open pages as `site:` searches (pinned tabs are skipped).
  `Alt+Shift+S` does it for the current tab; `Alt+Shift+I` opens the popup.
- **Results** tab: Indexed / Not indexed / Captcha / Check tab per row, filters, **Excel** export,
  Copy, Close tabs, Clear.
- Right-click menu: *Check indexing – this page / whole domain / this link / selected domains*.

Options: Google or Bing, remove `www.`, root domain only, tab groups, new window, delay between tabs.

Use the tool picker to switch between **Indexing checker**, **Blog checker** (see above) and **Custom URLs**. In custom URL
mode, each valid domain opens once in every saved template. Templates can place `{domain}` in any
part of an HTTP(S) URL; optionally, `{searchEngine}` becomes `www.google.com` or `www.bing.com`.
Edit templates and custom-tool settings under **Options** and save. The default templates open Moz
Domain Analysis, Ahrefs Website Authority Checker, and Ahrefs Traffic Checker. Add the Vefogix
publisher sites URL yourself if you need it. Batches are limited to 500 tabs and
require confirmation above 30 tabs. A longer tab delay lowers the safe batch limit to keep one
background run from staying active too long. Custom-tool options include Google/Bing, tab grouping,
a new window, Google's captcha helper, and delay between tabs.
Custom URL runs now appear in **Results**. Moz can provide DA, homepage PA, Spam Score, linking
root domains, and ranking keywords; Ahrefs can provide DR, backlinks, linking websites, and traffic
metrics when those values are visible on the page. Other URLs report **Success** when opened.
Providers may limit free reports or require sign-in, consent, or a plan; unavailable values are not
invented. Allow Moz/Ahrefs page access when prompted so the extension can read visible metrics.
The Results tab lets you select any of the 20 export fields for Excel and Copy; all are selected
by default and the selection is remembered. Custom URL results are grouped into one row per domain.
Repeated metric values are deduplicated numerically; one or two distinct values use the maximum,
and three or more use the median (the upper middle value when the count is even). Other grouped
fields combine distinct values, while **Checked at** shows the latest check time.

## Good to know

- **Captcha:** if Google shows its "unusual traffic" page, Google checks pause. Solve it in the
  Google tab: the dashboard continues by itself, and the popup queue has a **Resume** button.
  Use a longer Google delay for big lists.
- **Auto-solve with Buster** (Options, on by default; needs the free
  [Buster](https://chromewebstore.google.com/detail/buster-captcha-solver-for/mpbjkejclgfgadiemmefgebjfooflfhl)
  extension): on Google's captcha page in a tab this extension opened, it ticks the box, switches to
  the audio challenge and presses Buster's button - **two tries per captcha in all**, then it stops and
  leaves the captcha to you. Solved by Buster, the paused queue goes on by itself. Buster only answers
  a real click, so each click goes through Chrome's debugger (`debugger` permission): Chrome shows a
  short "started debugging this browser" bar while it clicks.
- **Indexed count:** Google sometimes hides the total. The count then shows as `10+` (page 1
  only) and is not treated as "few pages".
- **Expiry data:** comes from the official registries (RDAP). Some country domains (for example
  `.io`, `.co`) don't publish it and show *n/a*. Use the WHOIS link instead.
- **Bing** sometimes ignores `site:` and lists other websites. Those rows show *Check tab* instead
  of a misleading "Not indexed".
- **Traffic, DR, DA** need paid APIs. The site panel links to Ahrefs, Semrush, Similarweb and Moz for
  each domain.
- **Privacy:** audit results and lists are stored in your browser. Audit requests go to sites you
  check, domain registries, Google public DNS / Cloudflare DNS, Google or Bing search, and the
  Wayback Machine if you turn on history. The custom URL tool opens the templates you configure
  (the defaults include Moz and Ahrefs; Vefogix is not included).
- **Usage telemetry:** usage events (such as opening or exporting), timestamps, item counts when
  available, the extension ID/version, a random install ID, and your Chrome profile email when
  available are sent to Vefogix Studio at
  `https://vefogixstudio.vercel.app/api/ext/track`. The sites you check and their results are not
  included. Telemetry is best-effort and queued while offline.

## Files

```
manifest.json          Extension manifest (MV3)
background.js          site: tab queue, tab groups, context menus, shortcuts, dashboard opener
content/serp.js        Reads Google/Bing result pages (indexed / not indexed / captcha / count)
content/traffic.js     Reads visible Ahrefs traffic metrics on the traffic-checker page
content/moz-metrics.js Reads visible Moz Domain Analysis metrics
content/ahrefs-authority.js Submits the Ahrefs authority checker and reads its visible report
lib/parse.js           Domain/URL cleaning and site: query building
lib/custom-urls.js     Validated URL templates for the custom URL tool
lib/domain.js          Registrable domain (co.uk, co.in…) and hosted-platform helpers
lib/audit.js           Audit checks (DNS, RDAP, homepage, robots, sitemap, activity, history) + verdicts
lib/blog.js            Blog Checker engine: newest posts with date, title, category, author
lib/blog-view.js       Blog Checker wording and Excel/CSV export, shared by the page and the popup
lib/google-tab.js      One background Google tab that answers site: queries (Blog Checker)
popup/blog-mode.js     Blog checker tool inside the popup (starts a check, shows live results)
blog/                  Blog Checker page
tests/blog-live.mjs    Manual run of the Blog Checker engine: node tests/blog-live.mjs 3 example.com
lib/xlsx.js            Excel writer and Excel/CSV reader (no dependencies)
popup/                 Popup UI
dashboard/             Publisher Site Audit page
ui/theme.css           Shared colours and base styles (light/dark)
icons/                 Toolbar icons
```
