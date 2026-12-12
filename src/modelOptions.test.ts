import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { getModel } from './piAiClient';
import { MODEL_PRICING } from './services/usageTracker';

// Bundle the actual renderer module with the project's compiler.
describe('renderer model options', () => {
  let options: {
    CURATED_MODELS: Record<string, readonly string[]>;
    BACKEND_DEFAULTS: Record<string, string>;
    chooseInitial(field: string, saved: string | undefined): { kind: string; value: string };
  };

  before(async () => {
    const { build } = require('vite');
    const output = await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        write: false,
        minify: false,
        lib: { entry: path.resolve('renderer/services/model-options.ts'), formats: ['cjs'] },
      },
    });
    const code = output[0].output.find((chunk: any) => chunk.type === 'chunk').code;
    const module = { exports: {} as any };
    vm.runInNewContext(code, { module, exports: module.exports });
    options = module.exports;
  });

  it('curates only OpenAI transcription models that usage can price', () => {
    for (const model of options.CURATED_MODELS.openaiTranscriptionModel) {
      assert.ok(MODEL_PRICING[model], `${model} has no MODEL_PRICING entry`);
    }
    assert.ok(MODEL_PRICING[options.BACKEND_DEFAULTS.openaiTranscriptionModel]);
  });

  it('curates only Gemini models that usage can price', () => {
    for (const field of ['geminiModel', 'geminiFlashModel']) {
      for (const model of [...options.CURATED_MODELS[field], options.BACKEND_DEFAULTS[field]]) {
        assert.ok(MODEL_PRICING[model], `${model} has no MODEL_PRICING entry`);
      }
    }
  });

  it('curates only summary models the bundled pi-ai catalog knows', async () => {
    // Summary calls go through pi-ai, which falls back to the default for an
    // id missing from its bundled catalog, so a curated choice must resolve
    // to itself or picking it would silently run another model.
    for (const model of options.CURATED_MODELS.geminiModel) {
      assert.equal((await getModel('gemini', model)).id, model);
    }
  });

  it('keeps a saved retired Gemini model as a custom model', () => {
    assert.deepEqual(
      { ...options.chooseInitial('geminiModel', 'gemini-2.5-pro') },
      { kind: 'custom', value: 'gemini-2.5-pro' },
    );
  });

  it('keeps a saved gpt-transcribe selection as a custom model', () => {
    // Spread: the bundle's objects come from another realm.
    assert.deepEqual(
      { ...options.chooseInitial('openaiTranscriptionModel', 'gpt-transcribe') },
      {
        kind: 'custom',
        value: 'gpt-transcribe',
      },
    );
  });
});
