import assert from 'node:assert/strict';
import test from 'node:test';
import { applyDraft, importDraft } from './importDraft.ts';

test('import opts out of overwriting existing values and preserves omitted fields', () => {
  const values = { gemini: 'old', notion: '', database: 'keep', slack: '' };
  const draft = importDraft(values, { gemini: 'replacement', notion: 'new' });
  assert.deepEqual(draft.selected, ['notion']);
  assert.deepEqual(applyDraft(values, draft), { ...values, notion: 'new' });
  assert.deepEqual(applyDraft(values, { ...draft, selected: ['gemini'] }), {
    ...values,
    gemini: 'replacement',
  });
  assert.equal(values.gemini, 'old');
  assert.equal(values.notion, '');
});
