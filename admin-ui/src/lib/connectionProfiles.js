export function connectionEndpoint(settings) {
  const server = String(settings?.serverUrl || '').replace(/\/+$/, '');
  return `${server}${normalizeBasePath(settings?.basePath)}`;
}

export function normalizeBasePath(value) {
  const path = String(value ?? '/_/kdb').trim().replace(/^\/+|\/+$/g, '');
  return path ? `/${path}` : '';
}
