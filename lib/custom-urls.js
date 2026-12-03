export const DEFAULT_CUSTOM_URLS = [
  'https://www.vefogix.com/api/admin_vfx/project/publisher_sites/?q={domain}',
  'https://ahrefs.com/traffic-checker/?input={domain}',
];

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
  try {
    const url = new URL(value);
    return (
      url.protocol === 'https:' &&
      (url.hostname === 'ahrefs.com' || url.hostname.endsWith('.ahrefs.com')) &&
      url.pathname.startsWith('/traffic-checker')
    );
  } catch {
    return false;
  }
}
