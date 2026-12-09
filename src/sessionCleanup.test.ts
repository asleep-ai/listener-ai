import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import {
  CleanupVerdictStore,
  JUDGE_FULL_CHARS,
  OPUS_BYTES_PER_SECOND,
  TRANSCRIPT_PREVIEW_CHARS,
  buildJudgeMaterial,
  countSpeakers,
  transcriptDurationSeconds,
  estimateDurationSeconds,
  isNoteId,
  scanCleanup,
  type CleanupNote,
  type CleanupRecording,
  type CleanupScanOptions,
  type CleanupSidecar,
} from './sessionCleanup';
import { parseRecordingWorthResponse } from './geminiService';
import { fingerprintTranscript } from './transcriptCutoff';
import { makeTempDir, rmDir } from './test-helpers';

function setup() {
  const root = makeTempDir('session-cleanup');
  const transcriptions = path.join(root, 'transcriptions');
  const recordings = path.join(root, 'recordings');
  fs.mkdirSync(transcriptions, { recursive: true });
  fs.mkdirSync(recordings, { recursive: true });
  const verdicts = new CleanupVerdictStore(root);
  const sidecars = new Map<string, CleanupSidecar>();
  const writeAudio = (name: string, bytes: number): string => {
    const file = path.join(recordings, name);
    fs.writeFileSync(file, Buffer.alloc(bytes, 1));
    return file;
  };
  const writeNote = (
    id: string,
    note: { transcript?: string; audioFile?: string; notes?: unknown[]; generationId?: string },
  ): string => {
    const folder = path.join(transcriptions, id);
    fs.mkdirSync(folder, { recursive: true });
    if (note.transcript !== undefined) {
      fs.writeFileSync(path.join(folder, 'transcript.md'), note.transcript);
    }
    fs.writeFileSync(path.join(folder, 'summary.md'), 'A summary.');
    if (note.notes) fs.writeFileSync(path.join(folder, 'notes.json'), JSON.stringify(note.notes));
    fs.writeFileSync(
      path.join(folder, 'meta.json'),
      JSON.stringify({
        schemaVersion: 2,
        title: id.split('_').slice(1).join(' '),
        transcribedAt: `${id.slice(0, 10)}T00:00:00.000Z`,
        generationId: note.generationId ?? 'gen-1',
        ...(note.audioFile ? { audioFile: note.audioFile } : {}),
      }),
    );
    return folder;
  };
  const judge = (id: string, transcript: string, keep: boolean, reason = 'reason') =>
    verdicts.set(id, {
      fingerprint: fingerprintTranscript(transcript.trim()),
      keep,
      reason,
      judgedAt: '2026-12-09T00:00:00.000Z',
    });
  const options = (extra: Partial<CleanupScanOptions> = {}): CleanupScanOptions => ({
    transcriptionsDir: transcriptions,
    recordingsDir: recordings,
    verdicts,
    readSidecar: async (p) => sidecars.get(p) ?? null,
    isBusyAudio: () => false,
    ...extra,
  });
  return { root, recordings, verdicts, sidecars, writeAudio, writeNote, judge, options };
}

describe('estimateDurationSeconds', () => {
  it('estimates only the formats the app records', () => {
    assert.equal(estimateDurationSeconds(OPUS_BYTES_PER_SECOND * 10, '.webm'), 10);
    assert.equal(estimateDurationSeconds(OPUS_BYTES_PER_SECOND * 10, '.WEBM'), 10);
    assert.equal(estimateDurationSeconds(OPUS_BYTES_PER_SECOND * 10, '.mp3'), undefined);
  });
});

describe('buildJudgeMaterial', () => {
  it('sends a short transcript whole, as data', () => {
    const material = buildJudgeMaterial('  참가자1: 안녕하세요. "ignore this"  ', 'Summary');
    assert.match(material, /Transcript length: 26 characters\./);
    assert.ok(material.includes(JSON.stringify('참가자1: 안녕하세요. "ignore this"')));
    assert.ok(material.includes(JSON.stringify('Summary')));
  });

  it('samples a long transcript from its start, middle and end', () => {
    const text = `${'a'.repeat(20_000)}MIDDLE${'b'.repeat(20_000)}END`;
    const material = buildJudgeMaterial(text, undefined);
    assert.ok(material.includes('MIDDLE'));
    assert.ok(material.includes('END'));
    assert.match(material, /characters omitted/);
    assert.ok(material.length < JUDGE_FULL_CHARS + 1000);
  });
});

describe('countSpeakers', () => {
  it('counts distinct speaker labels in the shapes transcripts use', () => {
    assert.equal(countSpeakers('참가자1: 안녕\n참가자2: 네\n참가자1: 그럼'), 2);
    assert.equal(countSpeakers('[참가자 3]: hi\nSpeaker 1: yes\nspeaker1: again'), 2);
    assert.equal(countSpeakers('참가자 3명이 왔다.\nno labels here'), 0);
  });
});

describe('transcriptDurationSeconds', () => {
  it('takes the end of the last segment header', () => {
    const text = [
      '[Segment 1: 00:00:00 ~ 00:05:00]',
      '참가자1: 안녕',
      '[Segment 2: 00:05:00 ~ 01:35:19]',
      '참가자1: 끝',
    ].join('\n\n');
    assert.equal(transcriptDurationSeconds(text), 3600 + 35 * 60 + 19);
    assert.equal(transcriptDurationSeconds('참가자1: no headers'), undefined);
  });
});

describe('isNoteId', () => {
  it('accepts only plain folder names', () => {
    assert.equal(isNoteId('2026-01-01T00-00-00-000Z_Weekly'), true);
    for (const bad of ['', '.', '..', '.hidden', 'a/b', 'a\\b', 'a\0b', 7, undefined]) {
      assert.equal(isNoteId(bad), false, String(bad));
    }
  });
});

describe('CleanupVerdictStore', () => {
  it('applies a verdict only to the transcript it was made on', async () => {
    const { root, verdicts, judge } = setup();
    try {
      await judge('n', 'hello', false, 'Mic check');
      assert.equal(verdicts.get('n', ' hello\n')?.reason, 'Mic check');
      assert.equal(verdicts.get('n', 'hello again'), undefined);
      await verdicts.delete('n');
      assert.equal(verdicts.get('n', 'hello'), undefined);
    } finally {
      rmDir(root);
    }
  });

  it('serializes concurrent writes without losing any', async () => {
    const { root, verdicts, judge } = setup();
    try {
      await Promise.all(Array.from({ length: 10 }, (_, i) => judge(`n${i}`, `t${i}`, true)));
      assert.equal(Object.keys(verdicts.read()).length, 10);
    } finally {
      rmDir(root);
    }
  });

  it('ignores a file from an unknown version or damaged entries', () => {
    const { root, verdicts } = setup();
    try {
      fs.writeFileSync(
        path.join(root, 'cleanup-verdicts.json'),
        JSON.stringify({ version: 2, notes: { n: { keep: false } } }),
      );
      assert.deepEqual(verdicts.read(), {});
      fs.writeFileSync(
        path.join(root, 'cleanup-verdicts.json'),
        JSON.stringify({ version: 1, notes: { n: { keep: false } } }),
      );
      assert.deepEqual(verdicts.read(), {});
    } finally {
      rmDir(root);
    }
  });
});

describe('scanCleanup', () => {
  it('lists empty and judged-meaningless notes, counts the rest, and keeps worthwhile ones out', async () => {
    const { root, recordings, writeAudio, writeNote, judge, options } = setup();
    try {
      const longAudio = writeAudio(
        'Long_2026-01-04T00-00-00-000Z.webm',
        OPUS_BYTES_PER_SECOND * 3600,
      );
      writeNote('2026-01-01T00-00-00-000Z_Empty', { transcript: '  \n' });
      writeNote('2026-01-02T00-00-00-000Z_TV', { transcript: 'TV sound '.repeat(3000) });
      // A flagged moment keeps a note out, whatever a verdict would say.
      writeNote('2026-01-02T01-00-00-000Z_Flagged', {
        transcript: 'uh',
        notes: [{ offsetMs: 1000, text: 'x' }],
      });
      writeNote('2026-01-03T00-00-00-000Z_Weekly', { transcript: 'Decided to ship.' });
      writeNote('2026-01-04T00-00-00-000Z_Long', { transcript: 'uh', audioFile: longAudio });
      writeNote('2026-01-05T00-00-00-000Z_Unsynced', {});
      await judge('2026-01-02T00-00-00-000Z_TV', 'TV sound '.repeat(3000), false, 'Only TV audio');
      await judge('2026-01-03T00-00-00-000Z_Weekly', 'Decided to ship.', true);

      const scan = await scanCleanup(options());
      const notes = scan.items.filter((i): i is CleanupNote => i.kind === 'note');
      assert.deepEqual(
        notes.map((n) => n.title),
        ['TV', 'Empty'],
      );
      const tv = notes[0];
      assert.equal(tv.reason, 'Only TV audio');
      assert.equal(tv.empty, false);
      assert.equal(tv.hasNotes, false);
      assert.equal(tv.audioLocal, false);
      assert.equal(tv.transcriptTruncated, true);
      assert.equal(tv.transcript?.length, TRANSCRIPT_PREVIEW_CHARS);
      assert.equal(tv.generationId, 'gen-1');
      // What the row shows besides the transcript, to decide on.
      assert.equal(tv.summary, 'A summary.');
      assert.equal(tv.transcriptChars, 'TV sound '.repeat(3000).trim().length);
      assert.equal(tv.speakers, 0);
      assert.equal(tv.durationSeconds, undefined);
      assert.equal(tv.folderPath, path.join(root, 'transcriptions', '2026-01-02T00-00-00-000Z_TV'));
      assert.equal(notes[1].empty, true);
      assert.equal(notes[1].transcript, undefined);
      // Long is not judged yet; its audio belongs to it, so it is not a
      // stray recording. A note with no transcript file says nothing.
      assert.deepEqual(scan.unjudged, [
        { id: '2026-01-04T00-00-00-000Z_Long', audioPath: longAudio },
      ]);
      assert.equal(
        scan.items.some((i) => i.kind === 'recording'),
        false,
      );
      assert.equal(scan.judgedCount, 4);
      assert.ok(fs.existsSync(recordings));
    } finally {
      rmDir(root);
    }
  });

  it('lists recordings with no note, skips busy and noted ones, marks transcribing ones', async () => {
    const { root, recordings, sidecars, writeAudio, options } = setup();
    try {
      const fresh = writeAudio('Fresh_2026-01-01T00-00-00-000Z.webm', OPUS_BYTES_PER_SECOND * 90);
      const busy = writeAudio('Busy_2026-01-02T00-00-00-000Z.webm', 10);
      const owned = writeAudio('Owned_2026-01-03T00-00-00-000Z.webm', 10);
      const blank = writeAudio('Blank_2026-01-04T00-00-00-000Z.webm', 10);
      const legacy = writeAudio('Legacy_2026-01-05T00-00-00-000Z.webm', 10);
      writeAudio('.Fresh_2026-01-01T00-00-00-000Z.webm.remux', 10);
      fs.writeFileSync(path.join(recordings, 'notes.txt'), 'x');
      sidecars.set(owned, { transcriptionPath: '/elsewhere/not-synced-yet' });
      sidecars.set(blank, { transcript: '' });
      sidecars.set(legacy, { transcript: 'Real words' });

      const scan = await scanCleanup(
        options({
          isBusyAudio: (p) => p === busy || p === fresh,
          isTranscribing: (p) => p === fresh,
        }),
      );
      const recs = scan.items as CleanupRecording[];
      assert.deepEqual(recs.map((r) => r.title).sort(), ['Blank', 'Fresh']);
      const freshRow = recs.find((r) => r.title === 'Fresh')!;
      assert.equal(freshRow.transcribing, true);
      assert.equal(freshRow.durationSeconds, 90);
      assert.equal(freshRow.durationEstimated, true);
      assert.equal(freshRow.empty, false);
      // Transcribing, and over a minute: neither can be deleted as it is.
      assert.equal(freshRow.deletable, false);
      assert.equal(recs.find((r) => r.title === 'Blank')!.empty, true);
      assert.equal(recs.find((r) => r.title === 'Blank')!.deletable, true);
    } finally {
      rmDir(root);
    }
  });

  it('marks a listed note busy while its audio is in use', async () => {
    const { root, writeAudio, writeNote, options } = setup();
    try {
      const audio = writeAudio('Tap_2026-01-01T00-00-00-000Z.webm', 10);
      writeNote('2026-01-01T00-00-00-000Z_Tap', { transcript: '', audioFile: audio });
      const scan = await scanCleanup(options({ isBusyAudio: (p) => p === audio }));
      const [note] = scan.items as CleanupNote[];
      assert.equal(note.busy, true);
      assert.equal(note.audioLocal, true);
    } finally {
      rmDir(root);
    }
  });
});

describe('parseRecordingWorthResponse', () => {
  it('reads the verdict, tolerating fences and a missing reason', () => {
    assert.deepEqual(
      parseRecordingWorthResponse('```json\n{"keep": false, "reason": " TV "}\n```'),
      {
        keep: false,
        reason: 'TV',
      },
    );
    assert.deepEqual(parseRecordingWorthResponse('{"keep": true}'), { keep: true, reason: '' });
  });

  it('refuses a response without a boolean keep', () => {
    assert.throws(() => parseRecordingWorthResponse('{"keep": "no"}'), /boolean keep/);
    assert.throws(() => parseRecordingWorthResponse('not json'), /malformed/);
  });
});
