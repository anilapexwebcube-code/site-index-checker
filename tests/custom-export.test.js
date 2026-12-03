import test from 'node:test';
import assert from 'node:assert/strict';
import { buildXlsx } from '../lib/xlsx.js';
import { mergeCustomMetrics } from '../lib/custom-metrics.js';
import {
  aggregateCustomMetric,
  buildCustomExportTable,
  CUSTOM_EXPORT_FIELDS,
  CUSTOM_METRIC_COLUMNS,
  groupCustomResults,
} from '../lib/custom-export.js';

const custom = (target, value) => ({ kind: 'custom', target, metrics: { visits: value } });

test('exposes all 20 export fields', () => {
  assert.equal(CUSTOM_EXPORT_FIELDS.length, 20);
  assert.deepEqual(CUSTOM_EXPORT_FIELDS.slice(0, 5).map(({ label }) => label), [
    'Domain', 'Tool', 'Status', 'Engine', 'Indexed results',
  ]);
});

test('groups case-insensitive domain results into one row group', () => {
  const groups = groupCustomResults([
    custom('Example.com', '10'),
    custom('example.COM.', '20'),
    custom('other.example', '30'),
  ]);
  assert.equal(groups.length, 2);
  assert.deepEqual(groups[0].items.map((item) => item.target), ['Example.com', 'example.COM.']);
});

test('deduplicates equivalent metric values before selecting the maximum of at most two', () => {
  assert.equal(aggregateCustomMetric([
    custom('example.com', '1.2K'),
    custom('example.com', '1200'),
    custom('example.com', '1.5K'),
  ], 'visits'), '1.5K');
});

test('uses the median for odd counts and upper-middle for even counts', () => {
  assert.equal(aggregateCustomMetric([
    custom('example.com', '10'),
    custom('example.com', '20'),
    custom('example.com', '30'),
    custom('example.com', '40'),
    custom('example.com', '50'),
  ], 'visits'), '30');
  assert.equal(aggregateCustomMetric([
    custom('example.com', '10'),
    custom('example.com', '20'),
    custom('example.com', '30'),
    custom('example.com', '40'),
  ], 'visits'), '30');
});

test('builds one complete export row per domain and honors selected fields', () => {
  const items = [
    { ...custom('Example.com', '10'), service: 'Provider A', state: 'success', url: 'https://a.example/{domain}' },
    { ...custom('example.COM.', '20'), service: 'Provider B', state: 'success', url: 'https://b.example/{domain}' },
  ];
  const selected = new Set(CUSTOM_EXPORT_FIELDS.map(({ key }) => key));
  const table = buildCustomExportTable(items, selected, (group) => ({
    domain: group.target,
    tool: [...new Set(group.items.map((item) => item.service))].join('; '),
    visits: aggregateCustomMetric(group.items, 'visits'),
  }));
  assert.equal(table.fields.length, 20);
  assert.equal(table.groups.length, 1);
  assert.equal(table.rows.length, 1);
  assert.equal(table.rows[0].length, 20);
  assert.equal(table.rows[0][table.fields.findIndex(({ key }) => key === 'tool')], 'Provider A; Provider B');
  assert.equal(table.rows[0][table.fields.findIndex(({ key }) => key === 'visits')], '20');

  const partial = buildCustomExportTable(items, new Set(['domain', 'visits']), (group) => ({
    domain: group.target,
    visits: aggregateCustomMetric(group.items, 'visits'),
  }));
  assert.deepEqual(partial.fields.map(({ key }) => key), ['domain', 'visits']);
  assert.deepEqual(partial.rows, [['Example.com', '20']]);
});

test('metric metadata defines exactly the twelve metric export fields', () => {
  assert.equal(CUSTOM_METRIC_COLUMNS.length, 12);
});

test('writes one XLSX domain row with exactly 20 columns', async () => {
  const items = [
    { ...custom('Example.com', '10'), service: 'Provider A', state: 'success', url: 'https://a.example/' },
    { ...custom('example.COM.', '20'), service: 'Provider B', state: 'success', url: 'https://b.example/' },
  ];
  const table = buildCustomExportTable(
    items,
    new Set(CUSTOM_EXPORT_FIELDS.map(({ key }) => key)),
    (group) => Object.fromEntries([
      ['domain', group.target],
      ['visits', aggregateCustomMetric(group.items, 'visits')],
    ])
  );
  const blob = buildXlsx([{
    name: 'Results',
    columns: table.fields.map(({ label, width }) => ({ header: label, width })),
    rows: table.rows,
  }]);
  const buffer = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(buffer.buffer);
  const decoder = new TextDecoder();
  let worksheet = '';
  for (let offset = 0; offset + 30 <= buffer.length;) {
    if (view.getUint32(offset, true) !== 0x04034b50) break;
    const size = view.getUint32(offset + 18, true);
    const nameLength = view.getUint16(offset + 26, true);
    const extraLength = view.getUint16(offset + 28, true);
    const dataStart = offset + 30 + nameLength + extraLength;
    const name = decoder.decode(buffer.subarray(offset + 30, offset + 30 + nameLength));
    if (name === 'xl/worksheets/sheet1.xml') {
      worksheet = decoder.decode(buffer.subarray(dataStart, dataStart + size));
      break;
    }
    offset = dataStart + size;
  }
  assert.match(worksheet, /<dimension ref="A1:T2"\/>/);
  const header = worksheet.match(/<row r="1"[^>]*>(.*?)<\/row>/);
  assert.ok(header);
  assert.equal((header[1].match(/<c /g) || []).length, 20);
  assert.match(worksheet, /<row r="2">/);
  assert.doesNotMatch(worksheet, /<row r="3">/);
});

test('merges later valid metrics without losing earlier values', () => {
  assert.deepEqual(
    mergeCustomMetrics(
      { domainRating: '42', backlinks: 'not-a-number' },
      { linkingWebsites: '1.2K', domainRating: '43', unexpected: '999' },
      ['domainRating', 'backlinks', 'linkingWebsites']
    ),
    { domainRating: '43', linkingWebsites: '1.2K' }
  );
});
