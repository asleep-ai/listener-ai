import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Meeting } from '../../packages/core/index.ts';
import { analyze, sendNotion, sendSlack } from './providers.ts';

const recording: Meeting = {
  id: 'meeting1',
  title: 'Untitled',
  transcribedAt: '2026-12-31T01:02:03.000Z',
  summary: '',
  keyPoints: [],
  actionItems: [],
  transcript: '',
  audioUri: 'file:///recording.m4a',
  durationMs: 1000,
  origin: 'mobile',
};
const report = {
  title: 'Launch',
  summary: 'Launch is planned',
  keyPoints: ['Budget approved'],
  actionItems: ['Team to review'],
};
const meeting = { ...recording, ...report, transcript: 'sensitive transcript' };
const webhook = 'https://hooks.slack.com/services/T123/B123/private';
const google = 'https://generativelanguage.googleapis.com';
const uri = google + '/v1beta/files/abc';

const file = {
  size: 52_000_000,
  async upload(url: string, options: { headers: Record<string, string> }) {
    assert.equal(url, google + '/upload/session');
    assert.equal(options.headers['X-Goog-Upload-Command'], 'upload, finalize');
    assert.equal(options.headers['x-goog-api-key'], undefined);
    return {
      status: 200,
      body: JSON.stringify({ file: { name: 'files/abc', uri, state: 'ACTIVE' } }),
    };
  },
};

function response(text: string, finishReason = 'STOP') {
  return Response.json({
    candidates: [
      { finishReason, content: { parts: [{ thought: true, text: 'thought' }, { text }] } },
    ],
  });
}
function uploadSession(url = google + '/upload/session') {
  return new Response(null, { headers: { 'X-Goog-Upload-URL': url } });
}

test('uploads once, transcribes by time range, removes the upload and summarizes text only', async (t) => {
  const requests: RequestInit[] = [];
  const results = [
    uploadSession(),
    response(meeting.transcript),
    response('[NO_SPEECH]'),
    new Response(),
    response(JSON.stringify({ ...report, audioUri: 'tampered', origin: 'drive' })),
  ];
  const mock = t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(init);
    return results.shift();
  });
  const result = await analyze({ ...recording, durationMs: 301_000 }, 'key', async () => file);
  assert.equal(result.title, report.title);
  assert.ok(result.summary.includes(report.summary));
  assert.match(result.transcript, /sensitive transcript/);
  assert.doesNotMatch(result.transcript, /thought|NO_SPEECH/);
  assert.equal(result.audioUri, recording.audioUri);
  assert.equal(result.origin, 'mobile');
  assert.equal(requests.length, 5);
  assert.match(JSON.stringify(requests[0].headers), /52000000/);
  const range = (idx: number) =>
    JSON.parse(String(requests[idx].body)).contents[0].parts[0].audioMetadata;
  assert.deepEqual(range(1), { startOffset: '0s', endOffset: '300s' });
  assert.deepEqual(range(2), { startOffset: '300s' });
  assert.equal(requests[3].method, 'DELETE');
  assert.equal(mock.mock.calls[3].arguments[0], uri);
  assert.match(String(requests[4].body), /sensitive transcript/);
  assert.doesNotMatch(String(requests[4].body), /fileUri/);
});

test('silence, truncation and malformed summaries fail explicitly without leaking upload URLs', async (t) => {
  const results = [
    uploadSession(),
    response('[NO_SPEECH]'),
    new Response(),
    uploadSession(),
    response('partial', 'MAX_TOKENS'),
    new Response(),
    uploadSession(),
    response('speech'),
    new Response(),
    response('{"title":"bad"}'),
    uploadSession('https://elsewhere.test/upload'),
  ];
  const mock = t.mock.method(globalThis, 'fetch', async () => results.shift());
  const run = () => analyze(recording, 'key', async () => file);
  await assert.rejects(run, /No intelligible speech/);
  await assert.rejects(run, /incomplete/);
  await assert.rejects(run, /report/);
  await assert.rejects(run, /upload URL/);
  assert.equal(mock.mock.calls.filter((call) => call.arguments[1]?.method === 'DELETE').length, 3);
  assert.equal(results.length, 0);
});

test('report sharing excludes raw content, chunks long Notion paragraphs and escapes Slack mentions', async (t) => {
  const requests: RequestInit[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(init);
    return new Response('ok');
  });
  await sendSlack({ ...meeting, summary: '<!channel> check' }, webhook);
  await sendNotion({ ...meeting, summary: '가'.repeat(4001) }, 'token', 'abc');
  assert.equal(requests.length, 2);
  for (const { body } of requests) {
    assert.doesNotMatch(String(body), /sensitive transcript|recording.m4a|<!channel>/);
    assert.match(String(body), /Team to review/);
  }
  assert.match(String(requests[0].body), /&lt;!channel&gt;/);
  const page = JSON.parse(String(requests[1].body));
  assert.equal(page.parent.database_id, 'abc');
  assert.ok(page.children.length >= 3);
  for (const block of page.children) {
    assert.ok(block.paragraph.rich_text[0].text.content.length <= 2000);
  }
});

test('refuses stale reports and arbitrary destinations and sanitizes transport errors', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error(webhook);
  });
  const stale = { ...meeting, transcriptCutoffMismatch: true };
  await assert.rejects(sendSlack(stale, webhook));
  await assert.rejects(sendNotion(stale, 'token', 'id'));
  await assert.rejects(sendSlack(meeting, 'https://hooks.slack.com.evil.test/services/abc'));
  await assert.rejects(analyze(recording, ''));
  assert.equal(mock.mock.calls.length, 0);
  await assert.rejects(
    sendSlack(meeting, webhook),
    (error: Error) => !error.message.includes('private'),
  );
});

test('rejects missing audio before upload and avoids leaking API errors or changing billing paths', async (t) => {
  const results = [
    uploadSession(),
    new Response('sensitive request', { status: 429 }),
    new Response(),
  ];
  const mock = t.mock.method(globalThis, 'fetch', async () => results.shift());
  await assert.rejects(
    analyze({ ...recording, origin: 'drive' }, 'key', async () => file),
    /local recording/,
  );
  await assert.rejects(
    analyze(recording, 'key', async () => ({ ...file, size: 0 })),
    /empty/,
  );
  assert.equal(mock.mock.calls.length, 0);
  await assert.rejects(
    analyze(recording, 'key', async () => file),
    (error: Error) => error.message.includes('429') && !error.message.includes('sensitive'),
  );
  assert.equal(mock.mock.calls.length, 3);
  assert.equal(mock.mock.calls[2].arguments[1]?.method, 'DELETE');
});

test('keeps a complete report if temporary upload removal fails', async (t) => {
  const results = [
    uploadSession(),
    response(meeting.transcript),
    new Response(null, { status: 500 }),
    response(JSON.stringify(report)),
  ];
  t.mock.method(globalThis, 'fetch', async () => results.shift());
  const result = await analyze(recording, 'key', async () => file);
  assert.deepEqual(result, meeting);
});

test('checkpoints successful ranges and resumes from a failed range, then retries only the summary', async (t) => {
  const long = { ...recording, durationMs: 601_000 };
  const snapshots: string[][] = [];
  const results = [
    uploadSession(),
    response('[NO_SPEECH]'),
    response('start'),
    new Response(null, { status: 429 }),
    new Response(),
    uploadSession(),
    response('finish'),
    new Response(),
    response('{}'),
    response(JSON.stringify(report)),
  ];
  const mock = t.mock.method(globalThis, 'fetch', async () => results.shift());
  const open = t.mock.fn(async () => file);
  const run = () =>
    analyze(long, 'key', open, {
      segments: snapshots.at(-1) ?? [],
      save: (segments) => snapshots.push(segments),
    });
  await assert.rejects(run, /429/);
  assert.deepEqual(snapshots, [
    ['[Segment 1: 00:00:00 ~ 00:05:00]\n\n'],
    ['[Segment 1: 00:00:00 ~ 00:05:00]\n\n', '[Segment 2: 00:05:00 ~ 00:10:00]\n\nstart'],
  ]);
  await assert.rejects(run, /report/);
  assert.equal(snapshots[2][2], '[Segment 3: 00:10:00 ~ 00:10:01]\n\nfinish');
  assert.match(String(mock.mock.calls[6].arguments[1]?.body), /"startOffset":"600s"/);
  const final = await run();
  assert.equal(final.transcript, snapshots[2].join('\n\n---\n\n'));
  assert.match(final.summary, /No transcript for segments 1\./);
  assert.equal(snapshots.length, 3);
  assert.equal(open.mock.calls.length, 2);
  assert.equal(mock.mock.calls.length, 10);
});

test('an explicit retry rechecks a fully silent checkpoint without automatically repeating a paid call', async (t) => {
  const results = [
    uploadSession(),
    response('[NO_SPEECH]'),
    new Response(),
    uploadSession(),
    response(meeting.transcript),
    new Response(),
    response(JSON.stringify(report)),
  ];
  const mock = t.mock.method(globalThis, 'fetch', async () => results.shift());
  let saved: string[] = [];
  const run = () =>
    analyze(recording, 'key', async () => file, {
      segments: saved,
      save: (segments) => {
        saved = segments;
      },
    });
  await assert.rejects(run(), /No intelligible speech/);
  assert.equal(mock.mock.calls.length, 3);
  assert.deepEqual(await run(), meeting);
  assert.equal(mock.mock.calls.length, 7);
});

test('refuses out-of-order cached segments before contacting Gemini', async (t) => {
  const mock = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('unexpected');
  });
  await assert.rejects(
    analyze({ ...recording, durationMs: 301_000 }, 'key', async () => file, {
      segments: ['[Segment 2: 00:05:00 ~ 00:05:01]\n\nsecond turn'],
      save: () => assert.fail(),
    }),
    /progress does not match/,
  );
  assert.equal(mock.mock.calls.length, 0);
});
