import test from 'node:test';
import assert from 'node:assert/strict';
import { formatReport, recording, recover, search } from './index.ts';

const note = {
  ...recording('file:///old/recording-123456789abc.m4a', 12000, 0),
  summary: 'Agreed',
  transcript: '비공개',
  actionItems: ['Send minutes'],
};
test('local search includes speech and tasks, but exports contain only the report', () => {
  assert.equal(search([note], '비공개').length, 1);
  assert.equal(search([note], 'send MINUTES').length, 1);
  assert.match(formatReport(note), /Send minutes/);
  assert.doesNotMatch(formatReport(note), /비공개|file:/);
  assert.throws(() => formatReport({ ...note, transcriptCutoffMismatch: true }));
  assert.throws(() => formatReport({ ...note, summary: '' }));
});
test('recover recordings across iOS sandbox moves without losing a report or duplicating a note', () => {
  const moved = 'file:///new/recording-123456789abc.m4a';
  const files = [
    { audioUri: moved, createdAt: 5 },
    { audioUri: 'file:///new/recording-456.m4a', createdAt: 9 },
  ];
  const recovered = recover([note], files);
  assert.equal(recovered.length, 2);
  assert.deepEqual(
    recovered.find((m) => m.id === note.id),
    { ...note, audioUri: moved },
  );
  assert.deepEqual(recover(recovered, files), recovered);
  assert.match(note.id, /^1970-01-01T00-00-00.000Z_Mobile_[a-zA-Z0-9]+$/);
});

test('an uploaded original cannot export around a desktop cutoff, including after restart', () => {
  const original = { ...note, published: true };
  assert.throws(() => formatReport(JSON.parse(JSON.stringify(original))));
  const updated = { ...original, origin: 'drive' as const, summary: 'Shorter' };
  assert.match(formatReport(updated), /Shorter/);
  assert.throws(() => formatReport({ ...updated, transcriptCutoffMismatch: true }));
});

test('a truncated file invalidates a prior duration even without a sandbox move', () => {
  assert.equal(
    recover([note], [{ audioUri: note.audioUri!, createdAt: 0, durationMs: 0 }])[0].durationMs,
    0,
  );
});
