import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, it } from 'node:test';
import {
  OPUS_BYTES_PER_SECOND,
  TRANSCRIPT_PREVIEW_CHARS,
  type CleanupSidecar,
  classifyCleanup,
  estimateDurationSeconds,
  findCleanupCandidates,
  parseFfmpegDuration,
} from './sessionCleanup';
import { makeTempDir, rmDir } from './test-helpers';

describe('parseFfmpegDuration', () => {
  it('reads the header duration', () => {
    assert.equal(parseFfmpegDuration('  Duration: 00:01:05.50, start: 0.000000'), 65.5);
    assert.equal(parseFfmpegDuration('  Duration: 01:00:00.00, bitrate: 64 kb/s'), 3600);
  });

  it('treats N/A or no header as unknown', () => {
    assert.equal(parseFfmpegDuration('  Duration: N/A, start: 0.000000'), undefined);
    assert.equal(parseFfmpegDuration('Invalid data found when processing input'), undefined);
  });
});

describe('estimateDurationSeconds', () => {
  it('estimates only the formats the app records', () => {
    assert.equal(estimateDurationSeconds(OPUS_BYTES_PER_SECOND * 10, '.webm'), 10);
    assert.equal(estimateDurationSeconds(OPUS_BYTES_PER_SECOND * 10, '.WEBM'), 10);
    assert.equal(estimateDurationSeconds(OPUS_BYTES_PER_SECOND * 10, '.mp3'), undefined);
  });
});

describe('classifyCleanup', () => {
  it('flags recordings under the threshold', () => {
    assert.deepEqual(classifyCleanup({ durationSeconds: 12, transcribed: false }, 60), ['short']);
    assert.deepEqual(classifyCleanup({ durationSeconds: 60, transcribed: false }, 60), []);
  });

  it('flags a transcription that came back blank, never an untranscribed recording', () => {
    assert.deepEqual(
      classifyCleanup({ durationSeconds: 600, transcribed: true, transcriptText: ' \n ' }, 60),
      ['empty-transcript'],
    );
    assert.deepEqual(classifyCleanup({ durationSeconds: 600, transcribed: false }, 60), []);
    assert.deepEqual(
      classifyCleanup({ durationSeconds: 600, transcribed: true, transcriptText: 'hi' }, 60),
      [],
    );
  });

  it('keeps a recording whose length is unknown unless its transcript is empty', () => {
    assert.deepEqual(classifyCleanup({ transcribed: false }, 60), []);
  });
});

describe('findCleanupCandidates', () => {
  function setup() {
    const root = makeTempDir('session-cleanup');
    const recordings = path.join(root, 'recordings');
    const transcriptions = path.join(root, 'transcriptions');
    fs.mkdirSync(recordings, { recursive: true });
    fs.mkdirSync(transcriptions, { recursive: true });
    const write = (name: string, bytes: number) => {
      const p = path.join(recordings, name);
      fs.writeFileSync(p, Buffer.alloc(bytes, 1));
      return p;
    };
    const note = (name: string, transcript: string, notes?: unknown[]) => {
      const folder = path.join(transcriptions, name);
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'transcript.md'), transcript);
      if (notes) fs.writeFileSync(path.join(folder, 'notes.json'), JSON.stringify(notes));
      return folder;
    };
    return { root, recordings, write, note };
  }

  it('offers short and empty recordings, skips busy and long ones', async () => {
    const { root, recordings, write, note } = setup();
    try {
      const tiny = write(
        'Untitled_Meeting_2026-01-01T00-00-00-000Z.webm',
        OPUS_BYTES_PER_SECOND * 5,
      );
      const long = write('Weekly_2026-01-02T00-00-00-000Z.webm', OPUS_BYTES_PER_SECOND * 600);
      const silent = write('Silent_2026-01-03T00-00-00-000Z.webm', OPUS_BYTES_PER_SECOND * 600);
      const busy = write('Busy_2026-01-04T00-00-00-000Z.webm', 10);
      const flagged = write('Flagged_2026-01-05T00-00-00-000Z.webm', OPUS_BYTES_PER_SECOND * 3);
      const imported = write('Imported_2026-01-06T00-00-00-000Z.mp3', 10);
      write('Skip_2026-01-07T00-00-00-000Z.txt', 10);
      // An interrupted header remux leaves a dot-prefixed temp copy.
      write('.remux-Untitled_Meeting_2026-01-08T00-00-00-000Z.webm', 10);
      const silentFolder = note('silent-note', '\n');
      const flaggedFolder = note('flagged-note', 'Hello there', [
        { offsetMs: 1000, text: 'keep this' },
      ]);
      const sidecars: Record<string, CleanupSidecar> = {
        [silent]: { transcriptionPath: silentFolder },
        [flagged]: { transcriptionPath: flaggedFolder },
      };

      const candidates = await findCleanupCandidates({
        recordingsDir: recordings,
        thresholdSeconds: 60,
        readSidecar: async (p) => sidecars[p] ?? null,
        isBusy: (p) => p === busy,
        isContainedTranscriptionPath: (p): p is string => typeof p === 'string',
      });

      const byPath = new Map(candidates.map((c) => [c.path, c]));
      assert.deepEqual([...byPath.keys()].sort(), [flagged, silent, tiny].sort());
      assert.deepEqual(byPath.get(tiny)!.reasons, ['short']);
      assert.equal(byPath.get(tiny)!.durationEstimated, true);
      assert.equal(byPath.get(tiny)!.title, 'Untitled_Meeting');
      assert.deepEqual(byPath.get(silent)!.reasons, ['empty-transcript']);
      // The transcript travels with the row so it can be read before deleting.
      assert.equal(byPath.get(silent)!.transcribed, true);
      assert.equal(byPath.get(silent)!.transcript, undefined);
      assert.equal(byPath.get(flagged)!.transcript, 'Hello there');
      assert.equal(byPath.get(tiny)!.transcribed, false);
      assert.equal(byPath.get(flagged)!.hasNotes, true);
      assert.equal(byPath.get(tiny)!.hasNotes, false);
      assert.equal(byPath.has(long), false);
      // An mp3 has no size estimate and no probe here, so its length is unknown.
      assert.equal(byPath.has(imported), false);
    } finally {
      rmDir(root);
    }
  });

  it('probes only possibly-short files and trusts the header over the estimate', async () => {
    const { root, recordings, write } = setup();
    try {
      // Silence compresses below the nominal rate: small file, long recording.
      const quietButLong = write('A_2026-01-01T00-00-00-000Z.webm', OPUS_BYTES_PER_SECOND * 10);
      const smallMp3 = write('B_2026-01-02T00-00-00-000Z.mp3', 10);
      const shortMp3 = write('C_2026-01-03T00-00-00-000Z.mp3', 10);
      const big = write('D_2026-01-04T00-00-00-000Z.webm', OPUS_BYTES_PER_SECOND * 600);
      const probed: string[] = [];
      const durations: Record<string, number> = {
        [quietButLong]: 900,
        [smallMp3]: 900,
        [shortMp3]: 20,
      };
      const candidates = await findCleanupCandidates({
        recordingsDir: recordings,
        thresholdSeconds: 60,
        readSidecar: async () => null,
        probeDuration: async (p) => {
          probed.push(p);
          return durations[p];
        },
        isBusy: () => false,
        isContainedTranscriptionPath: (p): p is string => typeof p === 'string',
      });
      assert.deepEqual(
        candidates.map((c) => [c.path, c.durationSeconds, c.durationEstimated]),
        [[shortMp3, 20, undefined]],
      );
      assert.equal(probed.includes(big), false);
    } finally {
      rmDir(root);
    }
  });

  it('lists a recording being transcribed as transcribing instead of hiding it', async () => {
    const { root, recordings, write } = setup();
    try {
      const audio = write('Busy_2026-01-01T00-00-00-000Z.webm', OPUS_BYTES_PER_SECOND * 5);
      const base = {
        recordingsDir: recordings,
        thresholdSeconds: 60,
        readSidecar: async () => null,
        isBusy: () => true,
        isContainedTranscriptionPath: (p: string | undefined): p is string => typeof p === 'string',
      };
      const [listed] = await findCleanupCandidates({ ...base, isTranscribing: (p) => p === audio });
      assert.equal(listed.transcribing, true);
      // Without the hook (the delete path) a busy recording is never offered.
      assert.deepEqual(await findCleanupCandidates(base), []);
    } finally {
      rmDir(root);
    }
  });

  it('caps the transcript preview', async () => {
    const { root, recordings, write, note } = setup();
    try {
      const audio = write('Long_talk_2026-01-01T00-00-00-000Z.webm', OPUS_BYTES_PER_SECOND * 5);
      const folder = note('long-talk', `  ${'가'.repeat(TRANSCRIPT_PREVIEW_CHARS + 10)}  `);
      const [candidate] = await findCleanupCandidates({
        recordingsDir: recordings,
        thresholdSeconds: 60,
        readSidecar: async (p) => (p === audio ? { transcriptionPath: folder } : null),
        isBusy: () => false,
        isContainedTranscriptionPath: (p): p is string => typeof p === 'string',
      });
      assert.equal(candidate.transcript?.length, TRANSCRIPT_PREVIEW_CHARS);
      assert.equal(candidate.transcriptTruncated, true);
    } finally {
      rmDir(root);
    }
  });

  it('does not treat a missing note folder as an empty transcript', async () => {
    const { root, recordings, write } = setup();
    try {
      const audio = write('Gone_2026-01-01T00-00-00-000Z.webm', OPUS_BYTES_PER_SECOND * 600);
      const candidates = await findCleanupCandidates({
        recordingsDir: recordings,
        thresholdSeconds: 60,
        readSidecar: async () => ({
          transcriptionPath: path.join(root, 'transcriptions', 'missing'),
        }),
        isBusy: () => false,
        isContainedTranscriptionPath: (p): p is string => typeof p === 'string',
      });
      assert.equal(
        candidates.some((c) => c.path === audio),
        false,
      );
    } finally {
      rmDir(root);
    }
  });
});
