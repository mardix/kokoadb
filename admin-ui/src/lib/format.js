export function pretty(value) {
  return JSON.stringify(value, null, 2);
}

export function formatBytes(value) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let size = Number(value || 0);
  let unit = 0;
  if (!Number.isFinite(size) || size <= 0) return '0 B';
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  return `${size.toFixed(size >= 10 || unit === 0 ? 0 : 1)} ${units[unit]}`;
}

export function tryParseJson(raw, fallback = null) {
  try {
    return [JSON.parse(raw), null];
  } catch (error) {
    return [fallback, error];
  }
}

export function normalizeBase(path) {
  const clean = String(path || '').trim();
  if (!clean || clean === '/') return '';
  return clean.startsWith('/') ? clean.replace(/\/$/, '') : `/${clean.replace(/\/$/, '')}`;
}

export function originBase(settings) {
  const server = normalizeServerUrl(settings.serverUrl || '');
  return `${server}${normalizeBase(settings.basePath || '')}`;
}

export function aliasFromField(field) {
  return String(field).split('.').pop().replace(/[^a-zA-Z0-9_]+/g, '_') || 'group';
}

export function titleFromAlias(alias) {
  return String(alias).replace(/[_-]+/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
}

export function formatCell(value) {
  if (value === undefined) return '';
  if (value === null) return 'null';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function normalizeServerUrl(value) {
  const raw = String(value || '').trim().replace(/\/$/, '');
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.hostname === '0.0.0.0') {
      const browserHost = window.location.hostname || 'localhost';
      url.hostname = browserHost === '0.0.0.0' ? 'localhost' : browserHost;
    }
    return url.toString().replace(/\/$/, '');
  } catch (_) {
    return raw;
  }
}

export function formatNumber(value) {
  const num = Number(value || 0);
  if (!Number.isFinite(num)) return '0';
  return new Intl.NumberFormat().format(num);
}

export function formatTimestamp(value) {
  if (!value) return 'n/a';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

export function cleanPayload(value) {
  return Object.fromEntries(Object.entries(value).filter(([, val]) => val !== undefined && val !== ''));
}

export function truncateMiddle(value, head = 8, tail = 6) {
  const text = String(value ?? '');
  if (text.length <= head + tail + 3) return text;
  return `${text.slice(0, head)}...${text.slice(-tail)}`;
}

export function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value)) return 'n/a';
  if (value < 1000) return `${Math.max(0, value).toFixed(value < 10 ? 1 : 0)}ms`;
  return `${(value / 1000).toFixed(value < 10000 ? 2 : 1)}s`;
}

export function parseOptionalInt(value) {
  const raw = String(value || '').trim();
  if (!raw) return undefined;
  const num = Number(raw);
  return Number.isFinite(num) ? Math.trunc(num) : undefined;
}

export function userFormValue(value) {
  const text = String(value || '').trim();
  return text || undefined;
}
