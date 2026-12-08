export function sqlConnectionDetails(origin, db, info) {
  const host = (info.loopback_host || new URL(origin).hostname).replace(/^\[|\]$/g, '');
  const authority = host.includes(':') ? `[${host}]:${info.port}` : `${host}:${info.port}`;
  const sslMode = info.tls_required ? 'verify-full' : 'disable';
  const target = `${authority}/${encodeURIComponent(db)}`;
  const user = encodeURIComponent(info.username);
  return {
    host,
    sslMode,
    uri: `postgresql://${user}@${target}?sslmode=${sslMode}`,
    jdbcUrl: `jdbc:postgresql://${target}?user=${user}&sslmode=${sslMode}`
  };
}
