# Index Checker – site: Search & Publisher Site Audit (Chrome extension)

Two tools in one extension:

1. **Popup**: paste domains and open each one as a Google `site:` search in its own tab, or turn
   open tabs into `site:` searches. Shows which ones are indexed.
2. **Publisher Site Audit dashboard**: a full-page audit for a list of publisher / guest-post
   sites (for example a Vefogix inventory): live status, domain expiry and age, Google indexed
   pages, parked / noindex / suspended detection, activity and more, with Excel export.

## Install

1. Open `chrome://extensions` (or `edge://extensions`).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and select this `site-index-checker` folder.
4. Pin the extension from the puzzle-piece menu.

After changing any file, click the reload icon on the extension's card.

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

Use the tool picker to switch between **Indexing checker** and **Open custom URLs**. In custom URL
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
lib/xlsx.js            Excel writer and Excel/CSV reader (no dependencies)
popup/                 Popup UI
dashboard/             Publisher Site Audit page
ui/theme.css           Shared colours and base styles (light/dark)
icons/                 Toolbar icons
```
