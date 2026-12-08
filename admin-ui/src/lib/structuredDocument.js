import { parseDocument, stringify } from 'yaml';

export function parseStructuredDocument(text, format = 'json') {
  try {
    const value = format === 'yaml' ? parseYaml(text) : JSON.parse(text);
    JSON.stringify(value, (_, item) => {
      if (typeof item === 'number' && !Number.isFinite(item)) {
        throw new Error('Numbers must be finite to be sent as JSON.');
      }
      return item;
    });
    return value;
  } catch (error) {
    throw new Error(`Invalid ${format.toUpperCase()}: ${error.message}`);
  }
}

function parseYaml(text) {
  const document = parseDocument(text, { schema: 'core', stringKeys: true });
  const error = document.errors[0] || document.warnings[0];
  if (error) throw error;
  // Gateway bodies are plain JSON values; don't expand YAML references.
  return document.toJS({ maxAliasCount: 0 });
}

export function formatStructuredDocument(value, format = 'json') {
  return format === 'yaml'
    ? stringify(value, { indent: 2, lineWidth: 0 })
    : JSON.stringify(value, null, 2);
}
