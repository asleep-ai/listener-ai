import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSettings } from './importSettings.ts';

const gemini = 'AIza' + 'aB3-_'.repeat(7);
const notion = 'ntn_' + 'aBc12'.repeat(9);
const database = '0123456789abcdef0123456789abcdef';
const dashed = '01234567-89ab-cdef-0123-456789abcdef';
const slack = 'https://hooks.slack.com/services/T_example/B_example/fake_test_value';
const link = 'https://www.notion.so/team/Weekly-notes-' + database + '?v=' + '7'.repeat(32);
const expected = { gemini, notion, database, slack };

test('accepts desktop settings JSON and quoted dotenv entries with CRLF', () => {
  assert.deepEqual(
    parseSettings(
      JSON.stringify(
        {
          geminiApiKey: gemini,
          notionApiKey: notion,
          notionDatabaseId: dashed,
          slackWebhookUrl: slack,
        },
        null,
        2,
      ),
    ),
    expected,
  );
  assert.deepEqual(
    parseSettings(
      [
        '# Mobile',
        'export GEMINI_API_KEY="' + gemini + '"',
        "NOTION_API_KEY = '" + notion + "'",
        'NOTION_DATABASE_ID=' + link,
        '',
        'SLACK_WEBHOOK_URL=' + slack,
      ].join('\r\n'),
    ),
    expected,
  );
});

test('single values and partial imports leave unrelated settings untouched', () => {
  const authKey = 'AQ.' + 'test_123-'.repeat(6);
  const legacy = 'secret_' + 'fake123'.repeat(6);
  for (const [raw, patch] of [
    [authKey, { gemini: authKey }],
    [legacy, { notion: legacy }],
    [slack, { slack }],
    [gemini, { gemini }],
    [notion, { notion }],
    [dashed, { database }],
    [database, { database }],
    [link, { database }],
    ['https://demo.notion.site/' + database, { database }],
    ['GEMINI_API_KEY=' + gemini, { gemini }],
    [JSON.stringify({ notionApiKey: notion }), { notion }],
  ] as const)
    assert.deepEqual(parseSettings('  ' + raw + '\n'), patch);
});

test('rejects the whole import on ambiguity, invalid input, or unknown fields without echoing secrets', () => {
  for (const raw of [
    '',
    '# nothing',
    'null',
    '[]',
    '{}',
    'GEMINI_API_KEY=',
    'GEMINI_API_KEY=••••',
    'GEMINI_API_KEY=AIza****',
    'NOTION_API_KEY=' + gemini,
    gemini + '\n' + notion,
    'NOTION_API_KEY=' + notion + '\nOTHER=unknown',
    'NOTION_API_KEY=' + notion + '\nNOTION_API_KEY=' + notion,
    '{"notionApiKey":"' + notion + '","notionApiKey":"' + notion + '"}',
    '{"notionApiKey":"' + notion + '","\\u006eotionApiKey":"' + notion + '"}',
    JSON.stringify({ geminiApiKey: gemini, GEMINI_API_KEY: gemini }),
    JSON.stringify({ geminiApiKey: [gemini] }),
    '{"geminiApiKey":false}',
    '{"constructor":"x"}',
    '{"geminiApiKey":"' + gemini + '",',
    JSON.stringify({ admin: notion }),
    'https://www.notion.so.evil.test/' + database,
    'https://evil.test/?url=' + link,
    'https://notion.so@evil.test/' + database,
    'https://notion.so/missing?v=' + database,
    'https://notion.so/' + database + '/more',
    'https://hooks.slack.com.evil.test/services/a/b/c',
    slack + '?secret=1',
    slack.replace('https:', 'http:'),
    'not-a-key',
    'x'.repeat(20000),
  ]) {
    assert.throws(() => parseSettings(raw), {
      message: 'Check the copied settings and try again.',
    });
  }
});

test('a mismatched value reports only the expected field', () => {
  assert.throws(() => parseSettings('NOTION_API_KEY=' + gemini), {
    field: 'notion',
    message: 'Check the copied settings and try again.',
  });
});
