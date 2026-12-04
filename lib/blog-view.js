// How Blog Checker results are worded and exported. Shared by the full page and the popup,
// so both always say the same thing about a site.

import { indexedPages } from './audit.js';
import { SOURCE_LABEL, daysSince, freshness, postingGap } from './blog.js';
import { buildXlsx } from './xlsx.js';

export const STATUS = {
  active: { label: 'Active', cls: 'good', order: 5 },
  slow: { label: 'Slow', cls: 'review', order: 4 },
  inactive: { label: 'Inactive', cls: 'bad', order: 3 },
  noposts: { label: 'No posts found', cls: '', order: 2 },
  error: { label: 'Could not read', cls: 'bad', order: 1 },
  pending: { label: 'Not checked', cls: '', order: 0 },
};

export const INDEX = {
  indexed: { label: 'Indexed', cls: 'good' },
  none: { label: 'Not indexed', cls: 'bad' },
  unknown: { label: 'Unclear', cls: '' },
};

export const latest = (r) => r.posts?.[0] || null;

export const fmtDay = (t) => (t ? new Date(t).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' }) : '');

export const isoDay = (t) => {
  if (!t) return '';
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

export function ago(t) {
  const d = daysSince(t);
  if (d == null) return '';
  if (d === 0) return 'today';
  if (d === 1) return 'yesterday';
  if (d < 60) return `${d} days ago`;
  const months = Math.floor(d / 30.44);
  if (months < 24) return `${months} months ago`;
  return `${Math.floor(months / 12)} years ago`;
}

/** The badge text for a site: Active / Slow / Inactive / No posts found / why it could not be read. */
export function statusLabel(r, opts) {
  if (r.error === 'blocked') return 'Blocked by the site';
  if (r.error === 'down') return 'Site not opening';
  return STATUS[freshness(r, opts)].label;
}

export function statusTip(r, opts) {
  const s = freshness(r, opts);
  if (s === 'active') return `Newest post is ${ago(latest(r).date)} (active = within ${opts.activeDays} days)`;
  if (s === 'slow') return `Newest post is ${ago(latest(r).date)}: older than ${opts.activeDays} days`;
  if (s === 'inactive') return `Nothing new for more than ${opts.inactiveDays} days`;
  if (s === 'pending') return 'Not checked yet';
  return r.detail || '';
}

/** Posts checked in Google and how many of them are indexed. */
export function indexTally(r) {
  const checked = (r.posts || []).filter((p) => p.index === 'indexed' || p.index === 'none');
  return { checked: checked.length, indexed: checked.filter((p) => p.index === 'indexed').length };
}

/** Indexed pages of the whole site as text: "48,200", "10+", "0", or "" when not checked. */
export function sitePagesText(r) {
  const ix = r.site;
  if (!ix) return '';
  if (ix.state === 'none') return '0';
  if (ix.state !== 'indexed') return '?';
  const pages = indexedPages(ix);
  return pages != null ? Number(pages).toLocaleString() : `${ix.count}+`;
}

export const periodLabel = (months) => `${months} month${months === 1 ? '' : 's'}`;

/** How many posts the site published in the period that was read: "12", "12+", "68", or "" without a period. */
export function periodCount(r) {
  if (!r.period || !r.checkedAt || !latest(r)) return '';
  if (r.periodTotal) return String(r.periodTotal);
  return `${r.inPeriod || 0}${r.more ? '+' : ''}`;
}

/** "12 posts in 3 months" / "No posts in 3 months", or "" when the site was read by post count. */
export function periodText(r) {
  const n = periodCount(r);
  if (!n) return '';
  if (n === '0') return `No posts in ${periodLabel(r.period)}`;
  return `${n} post${n === '1' ? '' : 's'} in ${periodLabel(r.period)}`;
}

export function periodTip(r) {
  if (!periodCount(r)) return '';
  if (!r.inPeriod) return `Nothing was published in the last ${periodLabel(r.period)}. The post shown is the last one before that`;
  if (r.periodTotal > r.inPeriod) return `The site published ${r.periodTotal} posts in the last ${periodLabel(r.period)}. The newest ${r.inPeriod} are listed`;
  if (r.more) return `The site only lists its newest posts, so older posts from the last ${periodLabel(r.period)} may be missing`;
  return `Posts published in the last ${periodLabel(r.period)}`;
}

export function countStatus(list, opts) {
  const c = { active: 0, slow: 0, inactive: 0, noposts: 0, error: 0, pending: 0 };
  for (const r of list) c[freshness(r, opts)]++;
  return c;
}

// ---------- export ----------

const indexText = (state) => (state ? (INDEX[state] || INDEX.unknown).label : '');
const indexStyle = (state) => (state === 'indexed' ? 'good' : state === 'none' ? 'bad' : undefined);
const statusStyle = { good: 'good', review: 'warn', bad: 'bad' };

function sitePagesCell(r) {
  if (!r.site) return '';
  if (r.site.state === 'none') return { v: 0, style: 'bad' };
  const p = indexedPages(r.site);
  if (p != null) return p;
  return r.site.state === 'indexed' ? `${r.site.count}+` : '';
}

/** One row per site -> { columns: [{ header, width }], rows: [[cell]] } (cell: value or { v, href, style }). */
export function siteColumns(list, opts) {
  const extraKeys = [];
  for (const r of list) for (const k of Object.keys(r.extra || {})) if (!extraKeys.includes(k)) extraKeys.push(k);
  const cols = [
    ['Website', 26, (r) => ({ v: r.domain, href: `https://${r.host}/` })],
    ['Blog status', 16, (r) => (r.checkedAt ? { v: statusLabel(r, opts), style: statusStyle[STATUS[freshness(r, opts)].cls] } : 'Not checked')],
    ['Last post date', 14, (r) => isoDay(latest(r)?.date)],
    ['Days since last post', 12, (r) => daysSince(latest(r)?.date) ?? ''],
    ['Latest post title', 50, (r) => latest(r)?.title || ''],
    ['Latest post URL', 50, (r) => (latest(r) ? { v: latest(r).url, href: latest(r).url } : '')],
    ['Category', 24, (r) => (latest(r)?.categories || []).join(', ')],
    ['Author', 22, (r) => latest(r)?.author || ''],
    ['Latest post in Google', 16, (r) => ({ v: indexText(latest(r)?.index), style: indexStyle(latest(r)?.index) })],
    ['Posts checked', 10, (r) => indexTally(r).checked || ''],
    ['Posts indexed', 10, (r) => (indexTally(r).checked ? indexTally(r).indexed : '')],
    ['Period read (months)', 10, (r) => (periodCount(r) ? r.period : '')],
    ['Posts in that period', 10, (r) => (periodCount(r) ? (r.periodTotal || (r.more ? `${r.inPeriod}+` : r.inPeriod || 0)) : '')],
    ['Indexed pages (Google)', 14, sitePagesCell],
    ['Total posts on site', 12, (r) => r.totalPosts ?? ''],
    ['Posts about every (days)', 12, (r) => postingGap(r.posts) ?? ''],
    ['CMS', 14, (r) => r.cms || ''],
    ['Data from', 14, (r) => SOURCE_LABEL[r.source] || ''],
    ['Note', 34, (r) => [r.redirectedTo ? `Redirects to ${r.redirectedTo}` : '', r.error ? r.detail : '', latest(r)?.noindex ? 'Latest post has noindex' : ''].filter(Boolean).join('; ')],
    ['Checked at', 18, (r) => (r.checkedAt ? new Date(r.checkedAt).toLocaleString() : '')],
    ...extraKeys.map((k) => [k, Math.min(30, Math.max(10, k.length + 2)), (r) => r.extra?.[k] ?? '']),
  ];
  return { columns: cols.map(([header, width]) => ({ header, width })), rows: list.map((r) => cols.map(([, , get]) => get(r))) };
}

function postRows(list) {
  const out = [];
  for (const r of list) {
    (r.posts || []).forEach((p, i) => {
      out.push([
        { v: r.domain, href: `https://${r.host}/` },
        i + 1,
        isoDay(p.date),
        daysSince(p.date) ?? '',
        p.title || '',
        { v: p.url, href: p.url },
        (p.categories || []).join(', '),
        p.author || '',
        { v: indexText(p.index), style: indexStyle(p.index) },
        p.noindex ? 'Yes' : '',
      ]);
    });
  }
  return out;
}

/** Excel workbook (Blob) with Sites, Posts and Summary sheets. */
export function blogXlsx(list, opts) {
  const c = countStatus(list, opts);
  const summary = [
    [{ v: 'Generated', style: 'muted' }, new Date().toLocaleString()],
    ['Total sites', list.length],
    [{ v: `Active (post within ${opts.activeDays} days)`, style: 'good' }, c.active],
    [{ v: 'Slow', style: 'warn' }, c.slow],
    [{ v: `Inactive (over ${opts.inactiveDays} days)`, style: 'bad' }, c.inactive],
    ['No posts found', c.noposts],
    ['Could not read', c.error],
    ['Not checked', c.pending],
    ['', ''],
    [{ v: 'Latest post not in Google', style: 'bad' }, list.filter((r) => latest(r)?.index === 'none').length],
    [{ v: 'Site not in Google', style: 'bad' }, list.filter((r) => r.site?.state === 'none').length],
  ];
  return buildXlsx([
    { name: 'Sites', ...siteColumns(list, opts) },
    {
      name: 'Posts',
      columns: [
        { header: 'Website', width: 26 },
        { header: '#', width: 5 },
        { header: 'Post date', width: 12 },
        { header: 'Days ago', width: 10 },
        { header: 'Title', width: 56 },
        { header: 'URL', width: 56 },
        { header: 'Category', width: 24 },
        { header: 'Author', width: 22 },
        { header: 'In Google', width: 13 },
        { header: 'Noindex tag', width: 11 },
      ],
      rows: postRows(list),
    },
    { name: 'Summary', columns: [{ header: 'Metric', width: 34 }, { header: 'Count', width: 20 }], rows: summary },
  ]);
}

const plainCell = (c) => {
  const v = c && typeof c === 'object' ? c.v : c;
  return v == null ? '' : String(v);
};

/** Tab-separated table for pasting into Google Sheets or Excel. */
export function blogTsv(list, opts) {
  const { columns, rows } = siteColumns(list, opts);
  const cell = (c) => plainCell(c).replace(/[\t\r\n]+/g, ' ');
  return [columns.map((c) => c.header).join('\t'), ...rows.map((r) => r.map(cell).join('\t'))].join('\n');
}

export function blogCsv(list, opts) {
  const { columns, rows } = siteColumns(list, opts);
  const cell = (c) => {
    const raw = plainCell(c);
    const s = /^[\s\u0000-\u001f]*[=+\-@]/.test(raw) ? `'${raw}` : raw; // no formulas from scraped text
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [columns.map((c) => cell(c.header)).join(','), ...rows.map((r) => r.map(cell).join(','))].join('\r\n');
}
