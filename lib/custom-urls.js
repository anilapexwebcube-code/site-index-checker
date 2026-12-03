export const LEGACY_DEFAULT_CUSTOM_URLS = [
  'https://www.vefogix.com/api/admin_vfx/project/publisher_sites/?q={domain}',
  'https://ahrefs.com/traffic-checker/?input={domain}',
];

export const PREVIOUS_DEFAULT_CUSTOM_URLS = [
  LEGACY_DEFAULT_CUSTOM_URLS[0],
  'https://moz.com/domain-analysis?site={domain}',
  'https://ahrefs.com/website-authority-checker/?input={domain}',
  LEGACY_DEFAULT_CUSTOM_URLS[1],
];

export const DEFAULT_CUSTOM_URLS = [
  'https://moz.com/domain-analysis?site={domain}',
  'https://ahrefs.com/website-authority-checker/?input={domain}',
  LEGACY_DEFAULT_CUSTOM_URLS[1],
];

export function storedCustomUrls(value) {
  if (typeof value !== 'string') return DEFAULT_CUSTOM_URLS.join('\n');
  const saved = value.replace(/\r\n/g, '\n').trim();
  if ([LEGACY_DEFAULT_CUSTOM_URLS, PREVIOUS_DEFAULT_CUSTOM_URLS].some((urls) => saved === urls.join('\n'))) {
    return DEFAULT_CUSTOM_URLS.join('\n');
  }
  return value;
}

export const MAX_CUSTOM_TEMPLATES = 10;
export const MAX_CUSTOM_TABS = 500;
const MAX_CUSTOM_DELAY_MS = 240_000;

export function customTabLimit(delay) {
  const wait = Number(delay) || 0;
  return Math.min(MAX_CUSTOM_TABS, wait > 0 ? Math.max(1, Math.floor(MAX_CUSTOM_DELAY_MS / wait)) : MAX_CUSTOM_TABS);
}

export function parseCustomUrlTemplates(value) {
  const templates = String(value ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (!templates.length) throw new Error('Add at least one URL template.');
  if (templates.length > MAX_CUSTOM_TEMPLATES) throw new Error(`Use no more than ${MAX_CUSTOM_TEMPLATES} URL templates.`);

  for (const [index, template] of templates.entries()) {
    if (template.length > 2048) throw new Error(`URL template ${index + 1} is too long.`);
    if (!template.includes('{domain}')) throw new Error(`URL template ${index + 1} must include {domain}.`);
    const supported = template.split('{domain}').join('').split('{searchEngine}').join('');
    if (/[{}]/.test(supported)) throw new Error(`URL template ${index + 1} has an unsupported placeholder.`);

    let url;
    try {
      url = new URL(template.split('{domain}').join('example.com').split('{searchEngine}').join('www.google.com'));
    } catch {
      throw new Error(`URL template ${index + 1} is not a valid URL.`);
    }
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
      throw new Error(`URL template ${index + 1} must be a valid HTTP or HTTPS URL without credentials.`);
    }
  }

  return templates;
}

export function buildCustomUrls(domains, templates, engine = 'google') {
  const searchEngine = engine === 'bing' ? 'www.bing.com' : 'www.google.com';
  return domains.flatMap((domain) =>
    templates.map((template) =>
      template.split('{domain}').join(domain).split('{searchEngine}').join(searchEngine)
    )
  );
}

export function isAhrefsTrafficUrl(value) {
  return customDataProvider(value) === 'ahrefs-traffic';
}

export function customDataProvider(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return null;
    const ahrefs = url.hostname === 'ahrefs.com' || url.hostname.endsWith('.ahrefs.com');
    const input = url.searchParams.get('input');
    if (ahrefs && input && url.pathname.startsWith('/traffic-checker')) return 'ahrefs-traffic';
    if (ahrefs && input && url.pathname.startsWith('/website-authority-checker')) return 'ahrefs-authority';
    if (url.hostname === 'moz.com' && url.searchParams.get('site') && url.pathname.startsWith('/domain-analysis')) return 'moz-domain-analysis';
    return null;
  } catch {
    return null;
  }
}
