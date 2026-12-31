import * as SQLite from 'expo-sqlite';
import * as SecureStore from 'expo-secure-store';
import { recover, type Meeting } from '../../packages/core/index.ts';
import { listRecordings } from './recorder';

let db: SQLite.SQLiteDatabase;
export function save(note: Meeting) {
  db.runSync(
    'INSERT OR REPLACE INTO meetings (id, body) VALUES (?, ?)',
    note.id,
    JSON.stringify(note),
  );
}
export function load() {
  db = SQLite.openDatabaseSync('listener.db');
  db.execSync('CREATE TABLE IF NOT EXISTS meetings (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  db.execSync('CREATE TABLE IF NOT EXISTS progress (id TEXT PRIMARY KEY, body TEXT NOT NULL)');
  const saved = db
    .getAllSync<{ body: string }>('SELECT body FROM meetings')
    .map((row) => JSON.parse(row.body) as Meeting);
  const notes = recover(saved, listRecordings());
  db.withTransactionSync(() =>
    notes.forEach((note, i) => {
      if (note !== saved[i]) save(note);
    }),
  );
  return notes;
}
export const labels = {
  gemini: 'Gemini API key',
  notion: 'Notion API key',
  database: 'Notion database ID',
  slack: 'Slack incoming webhook URL',
};
export type Field = keyof typeof labels;
export const fields = Object.keys(labels) as Field[];
export const empty = { gemini: '', notion: '', database: '', slack: '' };
export async function credentials() {
  const result = { ...empty };
  for (const field of fields)
    result[field] = (await SecureStore.getItemAsync('listener.' + field)) ?? '';
  return result;
}
export async function store(values: typeof empty) {
  for (const field of fields) {
    const key = 'listener.' + field;
    const value = values[field].trim();
    if (value)
      await SecureStore.setItemAsync(key, value, {
        keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
      });
    else await SecureStore.deleteItemAsync(key);
  }
}

export function checkpoint(id: string) {
  const row = db.getFirstSync<{ body: string }>('SELECT body FROM progress WHERE id=?', id);
  return {
    segments: row ? (JSON.parse(row.body) as string[]) : [],
    save: (segments: string[]) => {
      db.runSync(
        'INSERT OR REPLACE INTO progress (id,body) VALUES (?,?)',
        id,
        JSON.stringify(segments),
      );
    },
  };
}

export function complete(note: Meeting) {
  db.withTransactionSync(() => {
    save(note);
    db.runSync('DELETE FROM progress WHERE id=?', note.id);
  });
}
