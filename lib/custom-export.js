export const CUSTOM_METRIC_COLUMNS = [
  { key: 'visits', label: 'Visits' },
  { key: 'uniqueVisitors', label: 'Unique visitors' },
  { key: 'pageViews', label: 'Page views' },
  { key: 'organicTraffic', label: 'Organic traffic' },
  { key: 'domainAuthority', label: 'DA' },
  { key: 'pageAuthority', label: 'PA (home)' },
  { key: 'spamScore', label: 'Spam Score' },
  { key: 'domainRating', label: 'DR' },
  { key: 'backlinks', label: 'Backlinks' },
  { key: 'linkingWebsites', label: 'Linking websites' },
  { key: 'linkingRootDomains', label: 'Linking root domains' },
  { key: 'rankingKeywords', label: 'Ranking keywords' },
];

export const CUSTOM_EXPORT_FIELDS = [
  { key: 'domain', label: 'Domain', width: 32 },
  { key: 'tool', label: 'Tool', width: 20 },
  { key: 'status', label: 'Status', width: 18 },
  { key: 'engine', label: 'Engine', width: 12 },
  { key: 'indexedResults', label: 'Indexed results', width: 16 },
  ...CUSTOM_METRIC_COLUMNS.map((column) => ({ ...column, width: 18 })),
  { key: 'details', label: 'Details', width: 42 },
  { key: 'url', label: 'URL', width: 48 },
  { key: 'checkedAt', label: 'Checked at', width: 20 },
];

export function groupCustomResults(items) {
  const groups = new Map();
  items.forEach((item, index) => {
    const target = String(item.target || '').trim();
    const key = target ? target.toLowerCase().replace(/\.$/, '') : `__missing_${index}`;
    if (!groups.has(key)) groups.set(key, { target, items: [] });
    groups.get(key).items.push(item);
  });
  return [...groups.values()];
}

export function buildCustomExportTable(items, selectedKeys, valuesForGroup, transformCell = (_, __, value) => value) {
  const fields = CUSTOM_EXPORT_FIELDS.filter(({ key }) => selectedKeys.has(key));
  const groups = groupCustomResults(items);
  const rows = groups.map((group) => {
    const values = valuesForGroup(group);
    return fields.map((field) => transformCell(group, field, values[field.key] ?? '', values));
  });
  return { fields, groups, rows };
}

function parseMetricNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const match = String(value).trim().replace(/,/g, '').match(/^([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*([kmb])?\s*%?$/i);
  if (!match) return null;
  const multiplier = { k: 1e3, m: 1e6, b: 1e9 }[match[2]?.toLowerCase()] || 1;
  const number = Number(match[1]) * multiplier;
  return Number.isFinite(number) ? number : null;
}

export function aggregateCustomMetric(items, key) {
  const numericValues = new Map();
  const otherValues = new Set();
  for (const item of items) {
    if (item.kind !== 'custom') continue;
    const value = item.metrics?.[key];
    if (value == null || String(value).trim() === '') continue;
    const number = parseMetricNumber(value);
    if (number == null) otherValues.add(String(value).trim());
    else if (!numericValues.has(number)) numericValues.set(number, value);
  }

  const sorted = [...numericValues.entries()].sort(([a], [b]) => a - b);
  let selected = '';
  if (sorted.length) {
    const index = sorted.length <= 2 ? sorted.length - 1 : Math.floor(sorted.length / 2);
    selected = String(sorted[index][1]).trim();
  }
  if (!selected) return [...otherValues].join('; ');
  return otherValues.size ? `${selected}; ${[...otherValues].join('; ')}` : selected;
}
