import type { Field } from './storage';

const aliases = new Map<string, Field>([
  ['geminiApiKey', 'gemini'],
  ['GEMINI_API_KEY', 'gemini'],
  ['notionApiKey', 'notion'],
  ['NOTION_API_KEY', 'notion'],
  ['notionDatabaseId', 'database'],
  ['NOTION_DATABASE_ID', 'database'],
  ['slackWebhookUrl', 'slack'],
  ['SLACK_WEBHOOK_URL', 'slack'],
]);

export class InvalidSetting extends Error {
  field: Field;
  constructor(field: Field) {
    super('Check the copied settings and try again.');
    this.field = field;
  }
}

function invalid(): never {
  throw new Error('Check the copied settings and try again.');
}

function identify(value: string): [Field, string] {
  if (/^(?:AIza[\w-]{35}|AQ\.[\w-]{16,})$/.test(value)) return ['gemini', value];
  if (/^(?:secret|ntn)_[\w-]{16,}$/.test(value)) return ['notion', value];
  if (/^https:\/\/hooks\.slack\.com\/services\/[\w-]+\/[\w-]+\/[\w-]+$/.test(value))
    return ['slack', value];

  // The view ID in ?v= belongs to the view, not the database.
  const url =
    /^https:\/\/(?:(?:www\.)?notion\.so|[a-z0-9-]+\.notion\.site)\/([^?#\\\s]+?)\/?(?:[?#]\S*)?$/i.exec(
      value,
    );
  const segment = url ? url[1].split('/').pop()! : value;
  const id = /(?:^|-)([a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(segment);
  if (!id || (!url && id[1] !== value)) invalid();
  return ['database', id[1].replaceAll('-', '').toLowerCase()];
}

function entries(input: string): [string, unknown][] {
  if (input.startsWith('{')) {
    const object: unknown = JSON.parse(input);
    if (!object || typeof object !== 'object' || Array.isArray(object)) invalid();
    const pairs = Object.entries(object);
    // JSON.parse collapses duplicate keys. Count separators outside strings in this flat object.
    const separators = input.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length - 1;
    if (separators !== pairs.length) invalid();
    return pairs;
  }

  const pairs: [string, string][] = [];
  for (const line of input.split(/\r?\n/)) {
    const text = line.trim();
    if (!text || text.startsWith('#')) continue;
    const match = /^(?:export\s+)?(\w+)\s*=\s*(.*)$/.exec(text);
    if (!match) invalid();
    pairs.push([match[1], match[2].replace(/^(['"])(.*)\1$/, '$2')]);
  }
  return pairs;
}

export function parseSettings(input: string): Partial<Record<Field, string>> {
  try {
    if (input.length > 16384) invalid();
    const text = input.trim();
    if (!text.startsWith('{') && !text.startsWith('#') && !/^(?:export\s+)?\w+\s*=/.test(text)) {
      const [field, value] = identify(text);
      return { [field]: value };
    }
    const result: Partial<Record<Field, string>> = {};
    const pairs = entries(text);
    if (!pairs.length) invalid();
    for (const [key, raw] of pairs) {
      const field = aliases.get(key);
      if (!field || result[field] || typeof raw !== 'string') invalid();
      try {
        const [kind, value] = identify(raw.trim());
        if (kind !== field) invalid();
        result[field] = value;
      } catch {
        throw new InvalidSetting(field);
      }
    }
    return result;
  } catch (error) {
    if (error instanceof InvalidSetting) throw error;
    // JSON syntax errors may include a fragment of the clipboard.
    return invalid();
  }
}
