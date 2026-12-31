import assert from 'node:assert/strict';
import test from 'node:test';
import { createTranscriptCutoff } from '../../src/transcriptCutoff.ts';
import type { Meeting } from '../../packages/core/index.ts';
import { downloadDriveAudio, syncDrive } from './drive.ts';

const folder = 'application/vnd.google-apps.folder';
const local: Meeting = {
  id: '2026-12-31T10-01-02.000Z_Mobile_abc',
  origin: 'mobile',
  transcribedAt: '2026-12-31T10:01:02.000Z',
  title: '회의',
  summary: '결정',
  keyPoints: ['첫\n항목'],
  actionItems: ['후속'],
  transcript: '대화',
  audioUri: 'file:///private/a.m4a',
};
const md5 = 'a'.repeat(32);

function fakeDrive(t: test.TestContext) {
  const files: {
    name: string;
    id: string;
    mimeType: string;
    parent: string;
    body: string;
    version: number;
    size?: string;
    md5Checksum?: string;
    shared?: boolean;
    ownedByMe?: boolean;
    appProperties?: Record<string, string>;
    status?: number;
  }[] = [];
  function add(name: string, parent = '', body = '', mimeType = folder) {
    const id = String(files.length + 1);
    files.push({ id, name, parent, mimeType, body, version: 1 });
    return id;
  }
  let downloads = 0;
  let writes = 0;
  let pending: { name: string; parents: string[]; mimeType: string };
  const root = add('Listener.AI');
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://www.googleapis.com');
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer token');
    const body = String(init.body ?? '');
    const id = url.pathname.split('/').at(-1);
    const file = files.find((f) => f.id === id);
    if (init.method === 'POST') {
      writes++;
      const meta = JSON.parse(body);
      if (url.searchParams.get('uploadType') === 'resumable') {
        pending = meta;
        return new Response('', {
          headers: { Location: 'https://www.googleapis.com/upload/drive/v3/files?upload_id=1' },
        });
      }
      const id = add(meta.name, meta.parents?.[0], '', meta.mimeType);
      Object.assign(files.at(-1)!, { ownedByMe: true, appProperties: meta.appProperties });
      return Response.json({ id });
    }
    if (init.method === 'PUT') {
      writes++;
      const id = add(pending.name, pending.parents[0]!, body, pending.mimeType);
      return Response.json({ id });
    }
    if (init.method === 'PATCH') {
      writes++;
      assert.ok(file?.name.startsWith('.'));
      file!.name = JSON.parse(body).name;
      return Response.json(file);
    }
    if (file) {
      downloads++;
      return new Response(file.body, { status: file.status });
    }
    const query = url.searchParams.get('q')!;
    const parent = /'([^']+)' in parents/.exec(query)?.[1] ?? '';
    const rows = files.filter((f) => f.parent === parent);
    const index = Number(url.searchParams.get('pageToken') ?? '0');
    return Response.json({
      files: rows.slice(index, index + 1),
      nextPageToken: index + 1 < rows.length ? String(index + 1) : undefined,
    });
  });
  return {
    root,
    files,
    add,
    downloads: () => downloads,
    writes: () => writes,
    audio: async () => {
      const id = add(pending.name, pending.parents[0]!, '', pending.mimeType);
      Object.assign(files.at(-1)!, { size: '20', md5Checksum: md5 });
      return { id, size: 20, md5 };
    },
  };
}

test('publishes one v2 snapshot with cloud-only audio and reuses unchanged files', async (t) => {
  const d = fakeDrive(t);
  const [note] = await syncDrive('token', [local], d.audio);
  assert.ok(note);
  assert.equal(note.origin, 'drive');
  assert.equal(note.id, local.id);
  assert.deepEqual(note.keyPoints, ['첫 항목']);
  assert.deepEqual(note.actionItems, ['후속']);
  assert.equal(note.audioUri, undefined);
  assert.equal(note.driveAudio?.md5, md5);
  const meta = d.files.find((f) => f.name === 'meta.json')!.body;
  assert.equal(JSON.parse(meta).schemaVersion, 1);
  assert.ok(!meta.includes('private'));
  assert.ok(JSON.parse(meta).audioFile.endsWith('/' + note.driveAudio?.name));
  const before = [d.downloads(), d.writes()];
  assert.deepEqual(await syncDrive('token', [local, note], d.audio), [note]);
  assert.deepEqual([d.downloads(), d.writes()], before);
});

test('reads desktop cutoffs, refuses stale export, skips tombstones, never replaces desktop edits', async (t) => {
  const d = fakeDrive(t);
  const remote = d.add(local.id, d.root);
  const transcript = 'kept private';
  const cutoff = createTranscriptCutoff(transcript, 4);
  d.add(
    'meta.json',
    remote,
    JSON.stringify({
      schemaVersion: 1,
      title: 'Desktop',
      transcribedAt: local.transcribedAt,
      transcriptCutoff: cutoff,
    }),
    'application/json',
  );
  d.add('summary.md', remote, 'report', 'text/markdown');
  d.add('transcript.md', remote, transcript, 'text/markdown');
  const file = d.files.at(-1)!;
  const [note] = await syncDrive('token', [local]);
  assert.ok(note);
  assert.equal(note.title, 'Desktop');
  assert.equal(note.transcript, 'kept');
  file.body += ' changed';
  file.version++;
  assert.equal((await syncDrive('token', [local, note]))[0]?.transcriptCutoffMismatch, true);
  d.add(local.id + '.json', d.add('.listener-tombstones', d.root), '{}', 'application/json');
  assert.deepEqual(await syncDrive('token', [local, note]), []);
  assert.equal(d.writes(), 0);
});

test('an interrupted audio upload never publishes an incomplete desktop folder', async (t) => {
  const d = fakeDrive(t);
  await assert.rejects(
    syncDrive('token', [local], async () => {
      throw new Error('offline');
    }),
    /offline/,
  );
  assert.equal(
    d.files.some((f) => f.name === local.id),
    false,
  );
});

test('private meetings cannot upload to shared or ambiguous app folders', async (t) => {
  const d = fakeDrive(t);
  d.files[0]!.shared = true;
  await assert.rejects(syncDrive('token', [local], d.audio));
  d.files[0]!.shared = false;
  d.add('Listener.AI');
  await assert.rejects(syncDrive('token', [local], d.audio));
  assert.equal(d.writes(), 0);
});

test('a tombstone arriving during upload wins, even across paginated lists', async (t) => {
  const d = fakeDrive(t);
  await assert.rejects(
    syncDrive('token', [local], async () => {
      const audio = await d.audio();
      d.add(local.id + '.json', d.add('.listener-tombstones', d.root), '{}', 'application/json');
      return audio;
    }),
    /changed during upload/,
  );
  assert.equal(
    d.files.some((f) => f.name === local.id),
    false,
  );
});

test('never uploads remote cache, raw recordings or unsafe folder names', async (t) => {
  const d = fakeDrive(t);
  assert.deepEqual(
    await syncDrive('token', [
      { ...local, origin: 'drive' },
      { ...local, transcript: '' },
      { ...local, id: '../unsafe' },
    ]),
    [],
  );
  assert.equal(d.writes(), 0);
  await assert.rejects(
    downloadDriveAudio('token', {
      ...local,
      driveAudio: { id: '../invalid', size: 32, md5, name: 'a.m4a' },
    }),
    /unavailable/,
  );
});

test('skips individual malformed, duplicate, incomplete and oversized notes but surfaces provider errors', async (t) => {
  const d = fakeDrive(t);
  const metadata = JSON.stringify({
    schemaVersion: 1,
    title: 'Desktop',
    transcribedAt: local.transcribedAt,
  });
  function make(name: string, body = metadata) {
    const id = d.add(name, d.root);
    d.add('meta.json', id, body, 'application/json');
    d.add('summary.md', id, 'Report', 'text/markdown');
    d.add('transcript.md', id, 'Kept', 'text/markdown');
    return id;
  }
  make('broken', '{');
  make('unknown', '{}');
  d.add('incomplete', d.root);
  d.add('meta.json', make('duplicate'), metadata, 'application/json');
  make('oversize');
  d.files.at(-1)!.size = String(20 * 1024 * 1024);
  make('okay');
  let skipped = 0;
  const result = await syncDrive('token', [], undefined, () => skipped++);
  assert.deepEqual(
    result.map((n) => n.id),
    ['okay'],
  );
  assert.equal(skipped, 5);
  d.files.at(-1)!.status = 403;
  await assert.rejects(
    syncDrive('token', [], undefined, () => skipped++),
    /403/,
  );
});

test('reuses verified staged media and matching text after an interrupted upload without trusting names alone', async (t) => {
  const d = fakeDrive(t);
  await assert.rejects(
    syncDrive('token', [local], async () => {
      await d.audio();
      throw new Error('lost connection');
    }),
    /lost connection/,
  );
  const stage = d.files.find((f) => f.name.startsWith('.upload-'))!;
  d.add('summary.md', stage.id, 'Changed', 'text/markdown');
  const before = d.writes();
  const verify = async () => ({ size: 20, md5 });
  await assert.rejects(syncDrive('token', [local], d.audio, undefined, verify), /changed/i);
  const summary = d.files.at(-1)!;
  summary.body = local.summary + '\n';
  await assert.rejects(
    syncDrive('token', [local], d.audio, undefined, async () => ({ size: 19, md5 })),
    /changed/i,
  );
  stage.ownedByMe = false;
  await assert.rejects(syncDrive('token', [local], d.audio, undefined, verify), /stage/i);
  assert.equal(d.writes(), before);
  stage.ownedByMe = true;
  const result = await syncDrive('token', [local], d.audio, undefined, verify);
  assert.equal(result.length, 1);
  assert.equal(result[0]?.id, local.id);
  assert.equal(d.files.filter((f) => f.name.endsWith('.m4a')).length, 1);
  assert.equal(d.files.filter((f) => f.name === 'summary.md').length, 1);
  assert.equal(d.files.filter((f) => f.name.startsWith('.upload-')).length, 0);
});

test('an unexpected file during upload keeps the stage private and unpublished', async (t) => {
  const d = fakeDrive(t);
  await assert.rejects(
    syncDrive('token', [local], async () => {
      const audio = await d.audio();
      d.add('other.md', d.files.at(-1)!.parent, 'unrelated', 'text/markdown');
      return audio;
    }),
    /changed/i,
  );
  assert.equal(
    d.files.some((f) => f.name === local.id),
    false,
  );
  assert.equal(d.files.filter((f) => f.name === 'other.md').length, 1);
});
