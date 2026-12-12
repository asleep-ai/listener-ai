import * as fs from 'fs';
import assert from 'node:assert/strict';
// adb-style integration test: drive the listener CLI as an external process
// (analogous to `adb shell am start INTENT`), with a sandboxed dataPath and
// a stubbed GeminiService, then assert on the resulting transcription folder.
//
// Catches things service-layer tests can't: CLI argument parsing, ref
// resolution, the wiring between CLI -> readTranscription -> concat ->
// transcribe -> saveTranscription, and the mergedFrom round-trip.
import { after, before, describe, it } from 'node:test';
import * as path from 'path';
import { KNOWN_CONFIG_KEYS } from './configKeys';
import { withMeetingLock } from './meetingLock';
import { __saveTranscriptionLegacyV1ForTests, saveTranscription } from './outputService';
import { execFileAsync, findFfmpegSync, makeOpusWebm, makeTempDir, rmDir } from './test-helpers';
import { createTranscriptCutoff } from './transcriptCutoff';

const ffmpegPath = findFfmpegSync();

let dataPath: string;
let cliPath: string;

before(() => {
  dataPath = makeTempDir('cli-merge');
  // Compiled CLI lives next to this compiled test under dist/.
  cliPath = path.join(__dirname, 'cli.js');
});

after(() => rmDir(dataPath));

describe('listener CLI basics', () => {
  let basicsDataPath: string;

  before(() => {
    basicsDataPath = makeTempDir('cli-basics');
  });

  after(() => rmDir(basicsDataPath));

  function runCli(
    args: string[],
  ): Promise<{ stdout: string; stderr: string; code: number | null }> {
    return new Promise((resolve) => {
      const { spawn } = require('child_process') as typeof import('child_process');
      const child = spawn('node', [cliPath, ...args], {
        env: {
          ...process.env,
          NODE_ENV: 'test',
          LISTENER_AI_PROVIDER: '',
          LISTENER_DATA_PATH: basicsDataPath,
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString();
      });
      child.on('close', (code: number | null) => {
        resolve({ stdout, stderr, code });
      });
    });
  }

  it('--version prints version on stdout and exits 0', async () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf-8'),
    ) as { version: string };
    const { stdout, code } = await runCli(['--version']);
    assert.equal(code, 0);
    assert.equal(stdout.trim(), `listener ${pkg.version}`);
  });

  it('-V is an alias for --version', async () => {
    const { stdout, code } = await runCli(['-V']);
    assert.equal(code, 0);
    assert.match(stdout, /^listener \d/);
  });

  it('unrelated commands do not touch interrupted meeting recovery', async () => {
    const scratch = path.join(basicsDataPath, '.regenerate-google-auth');
    fs.mkdirSync(path.join(scratch, 'new'), { recursive: true });
    fs.writeFileSync(
      path.join(scratch, 'swap.json'),
      JSON.stringify({ pid: 2147483647, target: '/missing/note', staged: 'new' }),
    );

    try {
      const { stdout, code } = await runCli(['google', 'status']);
      assert.equal(code, 0);
      assert.match(stdout, /googleOAuthConfigured=/);
      const usage = await runCli(['usage', '--month', '2026-05']);
      assert.equal(usage.code, 0);
      assert.match(usage.stdout, /Usage for 2026-05/);
      const transcript = await runCli(['transcript']);
      assert.equal(transcript.code, 1);
      assert.match(transcript.stderr, /No audio file specified/);
      assert.doesNotMatch(transcript.stderr, /regeneration/i);
      assert.ok(fs.existsSync(scratch));
    } finally {
      rmDir(scratch);
    }
  });

  it('--help exits 0 and writes to stdout', async () => {
    const { stdout, stderr, code } = await runCli(['--help']);
    assert.equal(code, 0);
    assert.match(stdout, /Usage: listener/);
    assert.equal(stderr, '');
  });

  it('no args exits 1 and writes to stderr', async () => {
    const { stdout, stderr, code } = await runCli([]);
    assert.equal(code, 1);
    assert.match(stderr, /Usage: listener/);
    assert.equal(stdout, '');
  });

  it('config set + get round-trips knownWords as comma-separated', async () => {
    const set = await runCli(['config', 'set', 'knownWords', 'foo, bar ,baz']);
    assert.equal(set.code, 0);
    const get = await runCli(['config', 'get', 'knownWords']);
    assert.equal(get.code, 0);
    assert.equal(get.stdout.trim(), 'foo,bar,baz');
  });

  it('config set rejects invalid boolean', async () => {
    const { stderr, code } = await runCli(['config', 'set', 'recordSystemAudio', 'yes']);
    assert.equal(code, 1);
    assert.match(stderr, /must be "true" or "false"/);
  });

  it('config set + get round-trips boolean', async () => {
    await runCli(['config', 'set', 'recordSystemAudio', 'true']);
    const { stdout } = await runCli(['config', 'get', 'recordSystemAudio']);
    assert.equal(stdout.trim(), 'true');
  });

  it('config set + get round-trips aiProvider', async () => {
    const set = await runCli(['config', 'set', 'aiProvider', 'chatgpt']);
    assert.equal(set.code, 0);
    const get = await runCli(['config', 'get', 'aiProvider']);
    assert.equal(get.code, 0);
    assert.equal(get.stdout.trim(), 'chatgpt');
  });

  it('config set aiProvider codex migrates to chatgpt with a warning', async () => {
    const set = await runCli(['config', 'set', 'aiProvider', 'codex']);
    assert.equal(set.code, 0);
    assert.match(set.stderr, /replaced by "chatgpt"/);
    assert.match(set.stderr, /listener chatgpt login/);
    const get = await runCli(['config', 'get', 'aiProvider']);
    assert.equal(get.stdout.trim(), 'chatgpt');
  });

  it('config refuses the retired Codex keys with their replacement', async () => {
    const { stderr, code } = await runCli(['config', 'set', 'codexModel', 'gpt-5.5']);
    assert.equal(code, 1);
    assert.match(stderr, /codexModel was removed/);
    assert.match(stderr, /chatgptModel/);
  });

  it('listener codex is a deprecated redirect that never runs the old flow', async () => {
    const { stderr, code } = await runCli(['codex', 'refresh']);
    assert.equal(code, 1);
    assert.match(stderr, /deprecated/);
    assert.match(stderr, /listener chatgpt/);
  });

  it('config set + get round-trips liveSttProvider', async () => {
    const set = await runCli(['config', 'set', 'liveSttProvider', 'openai']);
    assert.equal(set.code, 0);
    const get = await runCli(['config', 'get', 'liveSttProvider']);
    assert.equal(get.code, 0);
    assert.equal(get.stdout.trim(), 'openai');
  });

  it('config set rejects invalid liveSttProvider', async () => {
    const { stderr, code } = await runCli(['config', 'set', 'liveSttProvider', 'claude']);
    assert.equal(code, 1);
    assert.match(stderr, /liveSttProvider must be one of/);
  });

  it('config set + get round-trips transcriptionProvider', async () => {
    const set = await runCli(['config', 'set', 'transcriptionProvider', 'soniox']);
    assert.equal(set.code, 0);
    const get = await runCli(['config', 'get', 'transcriptionProvider']);
    assert.equal(get.code, 0);
    assert.equal(get.stdout.trim(), 'soniox');
    // Leave the shared sandbox on the default so later cases aren't routed to
    // a backend they have no credentials for.
    await runCli(['config', 'set', 'transcriptionProvider', 'auto']);
  });

  it('config set rejects invalid transcriptionProvider', async () => {
    const { stderr, code } = await runCli(['config', 'set', 'transcriptionProvider', 'whisper']);
    assert.equal(code, 1);
    assert.match(stderr, /transcriptionProvider must be one of/);
  });

  it('config list masks sonioxApiKey', async () => {
    await runCli(['config', 'set', 'sonioxApiKey', 'soniox-SECRET1234']);
    const { stdout } = await runCli(['config', 'list']);
    const line = stdout.split('\n').find((l) => l.startsWith('sonioxApiKey='));
    assert.ok(line, 'expected sonioxApiKey in config list');
    assert.equal(line, 'sonioxApiKey=****1234');
    assert.doesNotMatch(line!, /SECRET/);
  });

  it('config set rejects invalid aiProvider', async () => {
    const { stderr, code } = await runCli(['config', 'set', 'aiProvider', 'openai']);
    assert.equal(code, 1);
    assert.match(stderr, /aiProvider must be "gemini" or "chatgpt"/);
  });

  it('config unset clears the stored value', async () => {
    await runCli(['config', 'set', 'geminiModel', 'gemini-2.5-flash']);
    const before = await runCli(['config', 'get', 'geminiModel']);
    assert.equal(before.stdout.trim(), 'gemini-2.5-flash');
    const unset = await runCli(['config', 'unset', 'geminiModel']);
    assert.equal(unset.code, 0);
    const after = await runCli(['config', 'get', 'geminiModel']);
    // Falls back to the default model returned by ConfigService.getGeminiModel().
    assert.equal(after.stdout.trim(), 'gemini-4-hydrogen');
  });

  it('config list masks slackWebhookUrl', async () => {
    await runCli([
      'config',
      'set',
      'slackWebhookUrl',
      'https://hooks.slack.com/services/SECRET123',
    ]);
    const { stdout } = await runCli(['config', 'list']);
    const line = stdout.split('\n').find((l) => l.startsWith('slackWebhookUrl='));
    assert.ok(line, 'expected slackWebhookUrl in config list');
    assert.match(line!, /^slackWebhookUrl=\*\*\*\*/);
    assert.doesNotMatch(line!, /SECRET123/);
  });

  it('config unset on unknown key fails with non-zero exit', async () => {
    const { code, stderr } = await runCli(['config', 'unset', 'bogusKey']);
    assert.equal(code, 1);
    assert.match(stderr, /Unknown key/);
  });

  it('config list emits every known key, once, in declaration order', async () => {
    const { stdout, code } = await runCli(['config', 'list']);
    assert.equal(code, 0);
    const printed = stdout
      .split('\n')
      .filter((l) => l.length > 0)
      .map((l) => l.slice(0, l.indexOf('=')));
    assert.deepStrictEqual(printed, [...KNOWN_CONFIG_KEYS]);
  });

  it('config set + get round-trips geminiThinkingLevel and rejects unknown levels', async () => {
    const set = await runCli(['config', 'set', 'geminiThinkingLevel', 'high']);
    assert.equal(set.code, 0);
    const get = await runCli(['config', 'get', 'geminiThinkingLevel']);
    assert.equal(get.stdout.trim(), 'high');
    const bad = await runCli(['config', 'set', 'geminiThinkingLevel', 'deep']);
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /geminiThinkingLevel must be one of: low, medium, high/);
  });

  it('config set rejects a non-canonical integer spelling', async () => {
    const { code, stderr } = await runCli(['config', 'set', 'maxRecordingMinutes', '5.9']);
    assert.equal(code, 1);
    assert.match(stderr, /maxRecordingMinutes must be a non-negative integer/);
  });

  it('usage prints empty summary when no usage.jsonl exists', async () => {
    const { stdout, code } = await runCli(['usage', '--month', '2026-05']);
    assert.equal(code, 0);
    assert.match(stdout, /Usage for 2026-05/);
    assert.match(stdout, /No API calls recorded/);
  });

  it('usage --json emits a parseable JSON document', async () => {
    const { stdout, code } = await runCli(['usage', '--month', '2026-05', '--json']);
    assert.equal(code, 0);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.month, '2026-05');
    assert.equal(parsed.totalUsd, 0);
    assert.ok(Array.isArray(parsed.byModel));
  });

  it('usage rolls up entries from usage.jsonl', async () => {
    const jsonl = path.join(basicsDataPath, 'usage.jsonl');
    fs.writeFileSync(
      jsonl,
      `${JSON.stringify({ timestamp: '2026-05-10T10:00:00.000Z', modelId: 'gemini-2.5-pro', kind: 'summary', usage: { input: 1_000_000 }, usd: 1.25 })}\n${JSON.stringify({ timestamp: '2026-05-15T10:00:00.000Z', modelId: 'gpt-4o-transcribe', kind: 'transcription', usage: { audioSeconds: 60 }, usd: 0.006 })}\n`,
      'utf-8',
    );
    const { stdout, code } = await runCli(['usage', '--month', '2026-05']);
    assert.equal(code, 0);
    assert.match(stdout, /Total: \$1\.26/);
    assert.match(stdout, /gemini-2\.5-pro/);
    assert.match(stdout, /gpt-4o-transcribe/);
  });

  it('usage rejects malformed --month', async () => {
    const { code, stderr } = await runCli(['usage', '--month', 'not-a-month']);
    assert.equal(code, 1);
    assert.match(stderr, /Invalid month/);
  });
});

describe('listener show / export across v1 + v2 folders', () => {
  let showDataPath: string;
  let cliPath2: string;

  before(() => {
    showDataPath = makeTempDir('cli-show');
    cliPath2 = path.join(__dirname, 'cli.js');
  });

  after(() => rmDir(showDataPath));

  function runCli(
    args: string[],
    extraEnv: Record<string, string> = {},
  ): Promise<{ stdout: string; stderr: string; code: number | null }> {
    return new Promise((resolve) => {
      const { spawn } = require('child_process') as typeof import('child_process');
      const child = spawn('node', [cliPath2, ...args], {
        env: {
          ...process.env,
          NODE_ENV: 'test',
          LISTENER_AI_PROVIDER: '',
          LISTENER_DATA_PATH: showDataPath,
          ...extraEnv,
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString();
      });
      child.on('close', (code: number | null) => {
        resolve({ stdout, stderr, code });
      });
    });
  }

  it('show on a v2 folder prints synthesized markdown with all sections', async () => {
    const folderPath = saveTranscription({
      title: 'Show Test',
      result: {
        transcript: 't',
        summary: 'Summary text.',
        keyPoints: ['KP1', 'KP2'],
        actionItems: ['AI1'],
        emoji: 'X',
      },
      dataPath: showDataPath,
    });

    const { stdout, code } = await runCli(['show', path.basename(folderPath)]);
    assert.equal(code, 0);
    assert.match(stdout, /^# Show Test/);
    assert.match(stdout, /## Summary\n[\s\S]*Summary text\./);
    assert.match(stdout, /## Key Points\n[\s\S]*- KP1\n- KP2/);
    assert.match(stdout, /## Action Items\n[\s\S]*- AI1/);
  });

  it('waits for a note swap before exporting its files', async () => {
    const folderPath = saveTranscription({
      title: 'Export Lock',
      result: {
        transcript: 'Locked transcript.',
        summary: 'Locked summary.',
        keyPoints: [],
        actionItems: [],
        emoji: 'X',
      },
      dataPath: showDataPath,
    });
    const exportDir = path.join(showDataPath, 'export-lock-output');
    let release!: () => void;
    let ready!: () => void;
    const acquired = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const held = withMeetingLock(
      folderPath,
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
          ready();
        }),
    );
    await acquired;
    try {
      let settled = false;
      const pending = runCli(['export', path.basename(folderPath), exportDir]).then((result) => {
        settled = true;
        return result;
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 200));
      assert.equal(settled, false);
      release();
      const result = await pending;
      assert.equal(result.code, 0, result.stderr);
      assert.match(fs.readFileSync(path.join(exportDir, 'summary.md'), 'utf-8'), /Locked summary/);
      assert.match(
        fs.readFileSync(path.join(exportDir, 'transcript.md'), 'utf-8'),
        /Locked transcript/,
      );
    } finally {
      release();
      await held;
    }
  });

  it('hides transcript quality from show while retaining it in raw JSON export', async () => {
    const folderPath = saveTranscription({
      title: 'Quality Metadata',
      result: {
        transcript: 't',
        summary: 'Summary text.',
        keyPoints: [],
        actionItems: [],
        emoji: 'X',
        customFields: {
          decisions: ['DECISION_SENTINEL'],
          transcriptQuality: { modelNotes: ['QUALITY_SENTINEL'] },
        },
      },
      dataPath: showDataPath,
    });

    const shown = await runCli(['show', path.basename(folderPath)]);
    assert.equal(shown.code, 0);
    assert.match(shown.stdout, /## Decisions/);
    assert.match(shown.stdout, /DECISION_SENTINEL/);
    assert.doesNotMatch(shown.stdout, /Transcript Quality/);
    assert.doesNotMatch(shown.stdout, /QUALITY_SENTINEL/);

    const exported = await runCli(['export', path.basename(folderPath), '--json']);
    assert.equal(exported.code, 0);
    const json = JSON.parse(exported.stdout);
    assert.deepEqual(json.customFields.transcriptQuality, {
      modelNotes: ['QUALITY_SENTINEL'],
    });
  });

  it('show renders object-valued custom fields readably, never as [object Object]', async () => {
    const folderPath = saveTranscription({
      title: 'Object Custom Fields',
      result: {
        transcript: 't',
        summary: 'Summary text.',
        keyPoints: [],
        actionItems: [],
        emoji: 'X',
        customFields: {
          decisions: [{ what: 'ship v2', who: 'Alice' }, 'plain decision'],
          budget: { amount: 5, currency: 'USD' },
          transcriptQuality: { cleaned: true, modelNotes: ['QUALITY_SENTINEL'] },
        },
      },
      dataPath: showDataPath,
    });

    const { stdout, code } = await runCli(['show', path.basename(folderPath)]);
    assert.equal(code, 0);
    assert.doesNotMatch(stdout, /\[object Object\]/);
    assert.match(
      stdout,
      /## Decisions\n\n- \{"what":"ship v2","who":"Alice"\}\n- plain decision\n/,
    );
    assert.match(stdout, /## Budget\n[\s\S]*"amount": 5[\s\S]*"currency": "USD"/);
    assert.doesNotMatch(stdout, /Transcript Quality/);
    assert.doesNotMatch(stdout, /QUALITY_SENTINEL/);
  });

  it('show on a v1 folder still prints its frontmatter body', async () => {
    const folderPath = __saveTranscriptionLegacyV1ForTests({
      title: 'V1 Show',
      result: {
        transcript: 't',
        summary: 'Legacy summary.',
        keyPoints: ['LK1'],
        actionItems: ['LA1'],
        emoji: 'L',
      },
      dataPath: showDataPath,
    });
    const { stdout, code } = await runCli(['show', path.basename(folderPath)]);
    assert.equal(code, 0);
    assert.match(stdout, /## Summary/);
    assert.match(stdout, /Legacy summary\./);
    assert.match(stdout, /## Key Points/);
    assert.match(stdout, /- LK1/);
  });

  it('export --json works for both v1 and v2 (same shape)', async () => {
    const v2Path = saveTranscription({
      title: 'V2 Export',
      result: {
        transcript: 'tx',
        summary: 'S',
        keyPoints: ['K'],
        actionItems: ['A'],
        emoji: 'E',
      },
      dataPath: showDataPath,
    });
    const v1Path = __saveTranscriptionLegacyV1ForTests({
      title: 'V1 Export',
      result: {
        transcript: 'tx',
        summary: 'S',
        keyPoints: ['K'],
        actionItems: ['A'],
        emoji: 'E',
      },
      dataPath: showDataPath,
    });

    const v2 = await runCli(['export', path.basename(v2Path), '--json']);
    const v1 = await runCli(['export', path.basename(v1Path), '--json']);
    assert.equal(v2.code, 0);
    assert.equal(v1.code, 0);

    const v2Json = JSON.parse(v2.stdout);
    const v1Json = JSON.parse(v1.stdout);

    // Field-by-field equivalence (excluding title and date which differ by fixture).
    assert.equal(v2Json.summary, v1Json.summary);
    assert.deepEqual(v2Json.keyPoints, v1Json.keyPoints);
    assert.deepEqual(v2Json.actionItems, v1Json.actionItems);
  });

  it('export --json --transcript includes transcript on both formats', async () => {
    const folderPath = saveTranscription({
      title: 'V2 ExportTx',
      result: {
        transcript: 'transcript body',
        summary: 's',
        keyPoints: [],
        actionItems: [],
        emoji: 'E',
      },
      dataPath: showDataPath,
    });
    const { stdout, code } = await runCli([
      'export',
      path.basename(folderPath),
      '--json',
      '--transcript',
    ]);
    assert.equal(code, 0);
    const json = JSON.parse(stdout);
    assert.equal(json.transcript, 'transcript body');
  });

  it('export keeps raw JSON complete and cuts the markdown transcript at a saved cutoff', async () => {
    const transcript = 'Speaker 1: KEPT_BODY\nSpeaker 2: EXCLUDED_TAIL';
    const folderPath = saveTranscription({
      title: 'V2 Cutoff Export',
      result: { transcript, summary: 's', keyPoints: [], actionItems: [], emoji: 'E' },
      dataPath: showDataPath,
    });
    const metaPath = path.join(folderPath, 'meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    meta.transcriptCutoff = createTranscriptCutoff(transcript, transcript.indexOf('Speaker 2'));
    fs.writeFileSync(metaPath, JSON.stringify(meta));

    const json = await runCli(['export', path.basename(folderPath), '--json', '--transcript']);
    assert.equal(json.code, 0);
    const parsed = JSON.parse(json.stdout);
    assert.equal(parsed.transcript, transcript, 'raw JSON keeps the full transcript');
    assert.equal(parsed.transcriptCutoff.offset, transcript.indexOf('Speaker 2'));

    const md = await runCli(['export', path.basename(folderPath), '--transcript']);
    assert.equal(md.code, 0);
    assert.match(md.stdout, /KEPT_BODY/);
    assert.doesNotMatch(md.stdout, /EXCLUDED_TAIL/);
    assert.match(md.stdout, /full transcript is kept in transcript\.md/);
  });

  it('warns on stderr when a saved cutoff no longer matches, keeping local output whole', async () => {
    const transcript = 'Speaker 1: KEPT_BODY\nSpeaker 2: TAIL_TEXT';
    const folderPath = saveTranscription({
      title: 'V2 Cutoff Mismatch',
      result: { transcript, summary: 's', keyPoints: [], actionItems: [], emoji: 'E' },
      dataPath: showDataPath,
    });
    const metaPath = path.join(folderPath, 'meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    meta.transcriptCutoff = createTranscriptCutoff(
      'Speaker 1: OTHER\nSpeaker 2: TRANSCRIPT',
      'Speaker 1: OTHER\n'.length,
    );
    fs.writeFileSync(metaPath, JSON.stringify(meta));
    const ref = path.basename(folderPath);

    const md = await runCli(['export', ref, '--transcript']);
    assert.equal(md.code, 0);
    assert.match(md.stderr, /saved transcript cutoff no longer matches transcript\.md/);
    assert.match(md.stdout, /TAIL_TEXT/, 'the full local transcript is still exported');

    const json = await runCli(['export', ref, '--json', '--transcript']);
    assert.equal(json.code, 0);
    assert.match(json.stderr, /no longer matches/);
    assert.equal(JSON.parse(json.stdout).transcript, transcript);

    const show = await runCli(['show', ref]);
    assert.equal(show.code, 0);
    assert.match(show.stderr, /no longer matches/);

    // A cutoff with the wrong shape is ignored like an absent one: no warning.
    meta.transcriptCutoff = null;
    fs.writeFileSync(metaPath, JSON.stringify(meta));
    const malformed = await runCli(['export', ref, '--transcript']);
    assert.equal(malformed.code, 0);
    assert.doesNotMatch(malformed.stderr, /no longer matches/);
    assert.match(malformed.stdout, /TAIL_TEXT/);
  });

  it('list shows mixed v1 + v2 folders', async () => {
    const { stdout, code } = await runCli(['list', '--limit', '0']);
    assert.equal(code, 0);
    assert.match(stdout, /Show Test/);
    assert.match(stdout, /V1 Show/);
    assert.match(stdout, /V2 Export/);
    assert.match(stdout, /V1 Export/);
  });

  it('migrate <ref> converts a v1 folder to v2 in place', async () => {
    const v1Path = __saveTranscriptionLegacyV1ForTests({
      title: 'To Migrate',
      result: {
        transcript: 'mtx',
        summary: 'mig summary',
        keyPoints: ['mk1'],
        actionItems: ['ma1'],
        emoji: 'M',
      },
      dataPath: showDataPath,
    });

    // Sanity: v1 fixture has no meta.json yet
    assert.ok(!fs.existsSync(path.join(v1Path, 'meta.json')));

    // LISTENER_SKIP_AUTO_MIGRATE: otherwise the runtime's startup
    // auto-migration converts the fixture before `listener migrate` even runs.
    const { code, stderr } = await runCli(['migrate', path.basename(v1Path)], {
      LISTENER_SKIP_AUTO_MIGRATE: '1',
    });
    assert.equal(code, 0);
    assert.match(stderr, /1 migrated/);
    assert.ok(fs.existsSync(path.join(v1Path, 'meta.json')));

    // After migration, show still works and prints synthesized markdown.
    const show = await runCli(['show', path.basename(v1Path)]);
    assert.equal(show.code, 0);
    assert.match(show.stdout, /^# To Migrate/);
    assert.match(show.stdout, /mig summary/);
  });

  it('migrate --dry-run reports without modifying disk', async () => {
    const v1Path = __saveTranscriptionLegacyV1ForTests({
      title: 'Dry Run',
      result: {
        transcript: 'dry',
        summary: 'dry summary',
        keyPoints: [],
        actionItems: [],
        emoji: 'D',
      },
      dataPath: showDataPath,
    });

    const { code, stdout } = await runCli(['migrate', path.basename(v1Path), '--dry-run'], {
      LISTENER_SKIP_AUTO_MIGRATE: '1',
    });
    assert.equal(code, 0);
    assert.match(stdout, /would migrate/);
    assert.ok(!fs.existsSync(path.join(v1Path, 'meta.json')));
  });
});

describe('listener transcript (CLI integration)', () => {
  let transcriptDataPath: string;

  before(() => {
    transcriptDataPath = makeTempDir('cli-transcript');
  });

  after(() => rmDir(transcriptDataPath));

  function runCli(
    args: string[],
    extraEnv: Record<string, string> = {},
  ): Promise<{ stdout: string; stderr: string; code: number | null }> {
    return new Promise((resolve) => {
      const { spawn } = require('child_process') as typeof import('child_process');
      const child = spawn('node', [cliPath, ...args], {
        env: {
          ...process.env,
          NODE_ENV: 'test',
          LISTENER_AI_PROVIDER: 'gemini',
          LISTENER_DATA_PATH: transcriptDataPath,
          LISTENER_TEST_MODE: '1',
          GEMINI_API_KEY: 'test-mode-key',
          // A developer's real keys must not decide whether the Soniox or
          // OpenAI credential gates below fire.
          SONIOX_API_KEY: '',
          OPENAI_API_KEY: '',
          ...extraEnv,
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString();
      });
      child.on('close', (code: number | null) => {
        resolve({ stdout, stderr, code });
      });
    });
  }

  function makeAudio(name: string): string {
    const audioPath = path.join(transcriptDataPath, name);
    fs.writeFileSync(audioPath, '');
    return audioPath;
  }

  it('prints transcript to stdout and creates no transcription folder', async () => {
    const audio = makeAudio('stdout.mp3');
    const { stdout, stderr, code } = await runCli(['transcript', audio]);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /Stubbed transcript\./);

    const store = path.join(transcriptDataPath, 'transcriptions');
    const entries = fs.existsSync(store) ? fs.readdirSync(store) : [];
    assert.equal(entries.length, 0, 'transcript subcommand must not write to the store');
  });

  it('writes to --output <file> and prints the file path on stdout', async () => {
    const audio = makeAudio('file-out.mp3');
    const outFile = path.join(transcriptDataPath, 'out.txt');
    const { stdout, stderr, code } = await runCli(['transcript', audio, '--output', outFile]);
    assert.equal(code, 0, stderr);
    assert.equal(stdout.trim(), outFile);
    assert.match(fs.readFileSync(outFile, 'utf-8'), /Stubbed transcript\./);
  });

  it('-o is an alias for --output and a directory target writes <basename>.transcript.md', async () => {
    const audio = makeAudio('meeting.mp3');
    const outDir = path.join(transcriptDataPath, 'transcripts-out');
    fs.mkdirSync(outDir, { recursive: true });

    const { stdout, stderr, code } = await runCli(['transcript', audio, '-o', outDir]);
    assert.equal(code, 0, stderr);
    const expected = path.join(outDir, 'meeting.transcript.md');
    assert.equal(stdout.trim(), expected);
    assert.match(fs.readFileSync(expected, 'utf-8'), /Stubbed transcript\./);
  });

  it('accepts --prompt and still emits the transcript on stdout', async () => {
    const audio = makeAudio('with-prompt.mp3');
    const { stdout, stderr, code } = await runCli([
      'transcript',
      audio,
      '--prompt',
      'Translate to English while transcribing',
    ]);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /Stubbed transcript\./);
  });

  it('errors when no audio file is given', async () => {
    const { stderr, code } = await runCli(['transcript']);
    assert.equal(code, 1);
    assert.match(stderr, /No audio file specified/);
  });

  it('errors when the audio file does not exist', async () => {
    const { stderr, code } = await runCli(['transcript', '/nonexistent/path/audio.mp3']);
    assert.equal(code, 1);
    assert.match(stderr, /File not found/);
  });

  it('errors when the output parent directory does not exist', async () => {
    const audio = makeAudio('bad-parent.mp3');
    const bogus = path.join(transcriptDataPath, 'no-such-dir', 'out.txt');
    const { stderr, code } = await runCli(['transcript', audio, '--output', bogus]);
    assert.equal(code, 1);
    assert.match(stderr, /Output directory does not exist/);
  });

  it('refuses the retired transcriptionProvider=codex with the explicit OpenAI path', async () => {
    const set = await runCli(['config', 'set', 'transcriptionProvider', 'codex']);
    assert.equal(set.code, 1);
    assert.match(set.stderr, /Codex transcription was removed/);
    assert.match(set.stderr, /transcriptionProvider openai/);
  });

  it('ChatGPT without a sign-in stops before any transcription, ignoring the Gemini key', async () => {
    const audio = makeAudio('needs-chatgpt.mp3');
    const { stderr, stdout, code } = await runCli(['transcript', audio], {
      LISTENER_AI_PROVIDER: 'chatgpt',
    });
    assert.equal(code, 1);
    assert.match(stderr, /Not signed in with ChatGPT/);
    assert.doesNotMatch(stdout + stderr, /Stubbed/);
  });

  it('names OpenAI, not Gemini, when transcriptionProvider is openai without a key', async () => {
    await runCli(['config', 'set', 'transcriptionProvider', 'openai']);
    try {
      const audio = makeAudio('needs-openai.mp3');
      const { stderr, code } = await runCli(['transcript', audio]);
      assert.equal(code, 1);
      assert.match(stderr, /transcriptionProvider is openai/);
      assert.match(stderr, /openaiApiKey/);
      assert.doesNotMatch(stderr, /Gemini API key not found/);
    } finally {
      await runCli(['config', 'set', 'transcriptionProvider', 'auto']);
    }
  });

  // Soniox has no prompt parameter at all -- the glossary rides `context.terms`
  // instead -- so a --prompt on that backend is silently dropped. Warn once
  // rather than let the user assume the instruction was applied.
  it('warns that --prompt is ignored on the Soniox backend', async () => {
    await runCli(['config', 'set', 'transcriptionProvider', 'soniox']);
    await runCli(['config', 'set', 'sonioxApiKey', 'soniox-test-key']);
    try {
      const audio = makeAudio('soniox-prompt.mp3');
      const { stdout, stderr, code } = await runCli([
        'transcript',
        audio,
        '--prompt',
        'Transcribe verbatim',
      ]);
      assert.equal(code, 0, stderr);
      assert.match(stderr, /--prompt is ignored by the Soniox backend/);
      assert.match(stdout, /Stubbed transcript\./);

      // Same command without --prompt stays quiet.
      const plain = await runCli(['transcript', audio]);
      assert.equal(plain.code, 0, plain.stderr);
      assert.doesNotMatch(plain.stderr, /--prompt is ignored/);
    } finally {
      await runCli(['config', 'unset', 'sonioxApiKey']);
      await runCli(['config', 'set', 'transcriptionProvider', 'auto']);
    }
  });

  it('errors when transcriptionProvider is soniox without a Soniox key', async () => {
    await runCli(['config', 'set', 'transcriptionProvider', 'soniox']);
    try {
      const audio = makeAudio('needs-soniox.mp3');
      const { stderr, code } = await runCli(['transcript', audio]);
      assert.equal(code, 1);
      assert.match(stderr, /Soniox API key not found/);
      assert.match(stderr, /config set sonioxApiKey/);
    } finally {
      await runCli(['config', 'set', 'transcriptionProvider', 'auto']);
    }
  });
});

describe('listener <file> (CLI integration)', () => {
  let fileDataPath: string;

  before(() => {
    fileDataPath = makeTempDir('cli-file');
  });

  after(() => rmDir(fileDataPath));

  function runCli(
    args: string[],
  ): Promise<{ stdout: string; stderr: string; code: number | null }> {
    return new Promise((resolve) => {
      const { spawn } = require('child_process') as typeof import('child_process');
      const child = spawn('node', [cliPath, ...args], {
        env: {
          ...process.env,
          NODE_ENV: 'test',
          LISTENER_AI_PROVIDER: 'gemini',
          LISTENER_DATA_PATH: fileDataPath,
          LISTENER_TEST_MODE: '1',
          GEMINI_API_KEY: 'test-mode-key',
          SONIOX_API_KEY: '',
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString();
      });
      child.on('close', (code: number | null) => {
        resolve({ stdout, stderr, code });
      });
    });
  }

  it('forwards the configured summaryPrompt to the summary stage, like the GUI', async () => {
    const audio = path.join(fileDataPath, 'meeting.mp3');
    fs.writeFileSync(audio, '');

    const set = await runCli(['config', 'set', 'summaryPrompt', 'CUSTOM_SUMMARY_PROMPT_SENTINEL']);
    assert.equal(set.code, 0, set.stderr);

    const { stdout, stderr, code } = await runCli([audio]);
    assert.equal(code, 0, stderr);
    assert.match(stderr, /Stubbed summary prompt: CUSTOM_SUMMARY_PROMPT_SENTINEL/);

    const folderPath = stdout.trim();
    assert.ok(folderPath.startsWith(fileDataPath), `unexpected output folder ${folderPath}`);
    assert.ok(fs.existsSync(path.join(folderPath, 'meta.json')));
  });

  it('forwards the default summary prompt when none is configured', async () => {
    const audio = path.join(fileDataPath, 'default.mp3');
    fs.writeFileSync(audio, '');

    const unset = await runCli(['config', 'unset', 'summaryPrompt']);
    assert.equal(unset.code, 0, unset.stderr);

    const { stderr, code } = await runCli([audio]);
    assert.equal(code, 0, stderr);
    assert.match(stderr, /Stubbed summary prompt: \S/);
    assert.doesNotMatch(stderr, /CUSTOM_SUMMARY_PROMPT_SENTINEL/);
  });
});

describe(
  'listener merge (CLI integration)',
  { skip: !ffmpegPath ? 'ffmpeg not installed' : undefined },
  () => {
    it('merges two transcribed sources end-to-end and writes mergedFrom frontmatter', async () => {
      const recordingsDir = path.join(dataPath, 'recordings');
      fs.mkdirSync(recordingsDir, { recursive: true });

      const audioA = await makeOpusWebm(ffmpegPath!, recordingsDir, 'partA.webm', 440);
      const audioB = await makeOpusWebm(ffmpegPath!, recordingsDir, 'partB.webm', 880);

      const folderA = saveTranscription({
        title: 'Part One',
        result: {
          transcript: 'Part one body.',
          summary: 'Part one summary.',
          keyPoints: ['a1'],
          actionItems: ['a-action'],
          emoji: 'A',
          suggestedTitle: 'Part One',
        },
        audioFilePath: audioA,
        dataPath,
      });
      const folderB = saveTranscription({
        title: 'Part Two',
        result: {
          transcript: 'Part two body.',
          summary: 'Part two summary.',
          keyPoints: ['b1'],
          actionItems: ['b-action'],
          emoji: 'B',
          suggestedTitle: 'Part Two',
        },
        audioFilePath: audioB,
        dataPath,
      });

      const folderNameA = path.basename(folderA);
      const folderNameB = path.basename(folderB);

      const env = {
        ...process.env,
        NODE_ENV: 'test',
        LISTENER_AI_PROVIDER: 'gemini',
        LISTENER_DATA_PATH: dataPath,
        LISTENER_TEST_MODE: '1',
        GEMINI_API_KEY: 'test-mode-key',
      };

      const { stdout } = await execFileAsync(
        'node',
        [cliPath, 'merge', folderNameA, folderNameB, '--title', 'Combined Meeting'],
        { env },
      );

      const resultFolder = stdout.trim();
      assert.ok(fs.existsSync(resultFolder), `result folder ${resultFolder} should exist`);
      assert.ok(
        resultFolder.startsWith(dataPath),
        `result folder must live inside the test dataPath, got ${resultFolder}`,
      );

      // v2 layout: structured data lives in meta.json, not in summary.md frontmatter.
      const metaPath = path.join(resultFolder, 'meta.json');
      assert.ok(fs.existsSync(metaPath), 'meta.json should exist (v2 layout)');
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
      // User-provided --title beats the stub's suggestedTitle.
      assert.equal(meta.title, 'Combined Meeting');
      assert.equal(meta.suggestedTitle, 'Stubbed Title');
      assert.deepEqual(meta.merge?.sourceIds, [folderNameA, folderNameB]);

      const mergedAudioPath: string = meta.audioFile ?? '';
      assert.ok(
        mergedAudioPath.endsWith('.webm'),
        `merged audio should be webm, got ${mergedAudioPath}`,
      );
      assert.ok(
        fs.existsSync(mergedAudioPath),
        `merged audio file should exist on disk: ${mergedAudioPath}`,
      );

      assert.ok(fs.existsSync(folderA), 'source folder A should be preserved');
      assert.ok(fs.existsSync(folderB), 'source folder B should be preserved');
    });

    it('merges notes whose meta.audioFile kept the pre-rename Untitled path (#209)', async () => {
      const legacyDataPath = makeTempDir('cli-merge-legacy');
      try {
        const recordingsDir = path.join(legacyDataPath, 'recordings');
        const metadataDir = path.join(legacyDataPath, 'metadata');
        fs.mkdirSync(recordingsDir, { recursive: true });
        fs.mkdirSync(metadataDir, { recursive: true });

        // Reproduce the pre-fix GUI order: save with the Untitled path, then
        // rename the audio and move the sidecar to the renamed recording.
        const folders: string[] = [];
        const renamedPaths: string[] = [];
        for (const [i, [title, freq]] of (
          [
            ['Alpha', 440],
            ['Beta', 880],
          ] as const
        ).entries()) {
          const ts = `2025-07-10T0${i}-00-00-000Z`;
          const untitledName = `Untitled_Meeting_${ts}.webm`;
          const untitled = await makeOpusWebm(ffmpegPath!, recordingsDir, untitledName, freq);
          const folder = saveTranscription({
            title,
            result: {
              transcript: `${title} body.`,
              summary: `${title} summary.`,
              keyPoints: [],
              actionItems: [],
              emoji: '',
            },
            audioFilePath: untitled,
            dataPath: legacyDataPath,
          });
          const renamed = path.join(recordingsDir, `${title}_${ts}.webm`);
          fs.renameSync(untitled, renamed);
          fs.writeFileSync(
            path.join(metadataDir, `${title}_${ts}.json`),
            JSON.stringify({ filePath: renamed, title, transcriptionPath: folder }),
          );
          folders.push(folder);
          renamedPaths.push(renamed);
        }

        const env = {
          ...process.env,
          NODE_ENV: 'test',
          LISTENER_AI_PROVIDER: 'gemini',
          LISTENER_DATA_PATH: legacyDataPath,
          LISTENER_TEST_MODE: '1',
          GEMINI_API_KEY: 'test-mode-key',
        };
        const { stdout } = await execFileAsync(
          'node',
          [cliPath, 'merge', path.basename(folders[0]), path.basename(folders[1])],
          { env },
        );

        const resultFolder = stdout.trim();
        const meta = JSON.parse(fs.readFileSync(path.join(resultFolder, 'meta.json'), 'utf-8'));
        assert.deepEqual(
          meta.merge?.sourceIds,
          folders.map((f) => path.basename(f)),
        );
        assert.ok(fs.existsSync(meta.audioFile), 'merged audio should exist');
        folders.forEach((folder, i) => {
          const sourceMeta = JSON.parse(fs.readFileSync(path.join(folder, 'meta.json'), 'utf-8'));
          assert.equal(sourceMeta.audioFile, renamedPaths[i], 'source note repaired in place');
          assert.ok(fs.existsSync(renamedPaths[i]), 'source recording preserved');
        });
      } finally {
        rmDir(legacyDataPath);
      }
    });

    it('still refuses to merge a note whose missing audio has no matching sidecar', async () => {
      const orphanDataPath = makeTempDir('cli-merge-orphan');
      try {
        const recordingsDir = path.join(orphanDataPath, 'recordings');
        fs.mkdirSync(recordingsDir, { recursive: true });
        const present = await makeOpusWebm(ffmpegPath!, recordingsDir, 'Present.webm', 440);
        const folderA = saveTranscription({
          title: 'Present',
          result: { transcript: 'a', summary: 'a', keyPoints: [], actionItems: [], emoji: '' },
          audioFilePath: present,
          dataPath: orphanDataPath,
        });
        const missing = path.join(recordingsDir, 'Untitled_Meeting_2025-07-10T00-00-00-000Z.webm');
        const folderB = saveTranscription({
          title: 'Orphan',
          result: { transcript: 'b', summary: 'b', keyPoints: [], actionItems: [], emoji: '' },
          audioFilePath: missing,
          dataPath: orphanDataPath,
        });

        const env = {
          ...process.env,
          NODE_ENV: 'test',
          LISTENER_AI_PROVIDER: 'gemini',
          LISTENER_DATA_PATH: orphanDataPath,
          LISTENER_TEST_MODE: '1',
          GEMINI_API_KEY: 'test-mode-key',
        };
        await assert.rejects(
          execFileAsync(
            'node',
            [cliPath, 'merge', path.basename(folderA), path.basename(folderB)],
            {
              env,
            },
          ),
          (err: { stderr?: string }) => /source audio missing/.test(err.stderr ?? ''),
        );
        const metaB = JSON.parse(fs.readFileSync(path.join(folderB, 'meta.json'), 'utf-8'));
        assert.equal(metaB.audioFile, missing, 'no guess without sidecar evidence');
      } finally {
        rmDir(orphanDataPath);
      }
    });
  },
);

// The browser sign-in is replaced in the CLI subprocess by a preload that
// patches the auth prototype; nothing reaches OpenAI or opens a browser.
describe('listener codex login (deprecated alias) provider selection', () => {
  let aliasDir: string;
  let preloadPath: string;

  before(() => {
    aliasDir = makeTempDir('cli-codex-alias');
    preloadPath = path.join(aliasDir, 'stub-chatgpt-signin.js');
    fs.writeFileSync(
      preloadPath,
      `const { ChatGPTAuth } = require(${JSON.stringify(path.join(__dirname, 'chatgptAuth.js'))});
const mode = process.env.STUB_CHATGPT_SIGNIN;
ChatGPTAuth.prototype.signIn = async () => {
  if (mode === 'fail') throw new Error('stub sign-in failed');
  return { connected: true, planEnabled: mode === 'plan', profileId: 'p1', email: 'user@example.com' };
};
ChatGPTAuth.prototype.listModels = async () => [{ slug: 'gpt-stub', display_name: 'Stub' }];
if (process.env.STUB_CHATGPT_SIGNOUT) {
  ChatGPTAuth.prototype.signOut = async () => JSON.parse(process.env.STUB_CHATGPT_SIGNOUT);
}
`,
    );
  });

  after(() => rmDir(aliasDir));

  function runCli(
    args: string[],
    dataDir: string,
    mode: 'plan' | 'identity' | 'fail',
    signOutResult?: object,
  ): Promise<{ stdout: string; stderr: string; code: number | null }> {
    return new Promise((resolve) => {
      const { spawn } = require('child_process') as typeof import('child_process');
      const child = spawn('node', ['--require', preloadPath, cliPath, ...args], {
        env: {
          ...process.env,
          NODE_ENV: 'test',
          LISTENER_AI_PROVIDER: '',
          LISTENER_DATA_PATH: dataDir,
          STUB_CHATGPT_SIGNIN: mode,
          STUB_CHATGPT_SIGNOUT: signOutResult ? JSON.stringify(signOutResult) : '',
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString();
      });
      child.on('close', (code: number | null) => resolve({ stdout, stderr, code }));
    });
  }

  async function aiProviderAfter(
    args: string[],
    mode: 'plan' | 'identity' | 'fail',
  ): Promise<{ provider: string; code: number | null; stderr: string }> {
    const dataDir = fs.mkdtempSync(path.join(aliasDir, 'data-'));
    const login = await runCli(args, dataDir, mode);
    const get = await runCli(['config', 'get', 'aiProvider'], dataDir, mode);
    return { provider: get.stdout.trim(), code: login.code, stderr: login.stderr };
  }

  it('selects ChatGPT after a sign-in that granted plan usage, as the old command did', async () => {
    const result = await aiProviderAfter(['codex', 'login'], 'plan');
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /deprecated/);
    assert.match(result.stderr, /Set aiProvider=chatgpt/);
    assert.equal(result.provider, 'chatgpt');
  });

  it('leaves the selection unchanged after a failed sign-in', async () => {
    const result = await aiProviderAfter(['codex', 'login'], 'fail');
    assert.equal(result.code, 1);
    assert.equal(result.provider, 'gemini');
  });

  it('leaves the selection unchanged after an identity-only sign-in', async () => {
    const result = await aiProviderAfter(['codex', 'login'], 'identity');
    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.provider, 'gemini');
  });

  it('reports an identity-only sign-out as signed out, not as nothing to remove', async () => {
    const dataDir = fs.mkdtempSync(path.join(aliasDir, 'data-'));
    const result = await runCli(['chatgpt', 'logout'], dataDir, 'identity', {
      revoked: false,
      signedIn: false,
      removed: true,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /^Signed out of ChatGPT\.$/m);
    assert.doesNotMatch(result.stderr, /No ChatGPT sign-in to remove/);
    assert.doesNotMatch(result.stderr, /did not confirm the revocation/);
  });

  it('reports nothing to remove when no sign-in was stored', async () => {
    const dataDir = fs.mkdtempSync(path.join(aliasDir, 'data-'));
    const result = await runCli(['chatgpt', 'logout'], dataDir, 'identity', {
      revoked: false,
      signedIn: false,
      removed: false,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /No ChatGPT sign-in to remove/);
  });

  it('never selects a provider from `listener chatgpt login` itself', async () => {
    const result = await aiProviderAfter(['chatgpt', 'login'], 'plan');
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stderr, /listener config set aiProvider chatgpt/);
    assert.equal(result.provider, 'gemini');
  });
});

// Exercise the real CLI enumeration while replacing only the cloud boundary.
describe('listener google upload privacy', () => {
  it('keeps live hint sidecars local while uploading other regular meeting files', async () => {
    const uploadDataPath = makeTempDir('cli-upload-privacy');
    try {
      const folderPath = saveTranscription({
        title: 'Upload privacy',
        result: {
          transcript: 'Speech',
          summary: 'Summary',
          keyPoints: [],
          actionItems: [],
          emoji: '',
        },
        dataPath: uploadDataPath,
      });
      fs.writeFileSync(path.join(folderPath, 'live-hints.json'), 'private hint evidence');
      fs.writeFileSync(path.join(folderPath, 'attachment.txt'), 'meeting attachment');
      fs.writeFileSync(path.join(folderPath, '.hidden'), 'hidden');
      fs.mkdirSync(path.join(folderPath, 'nested'));
      const capturedPath = path.join(uploadDataPath, 'uploaded.json');
      const preloadPath = path.join(uploadDataPath, 'stub-drive.js');
      fs.writeFileSync(
        preloadPath,
        `
const fs = require('fs');
global.fetch = async () => { throw new Error('Network forbidden in CLI upload test'); };
const { ConfigService } = require(${JSON.stringify(path.join(__dirname, 'configService.js'))});
ConfigService.prototype.getGoogleOAuth = () => ({ accessToken: 'stub' });
const drive = require(${JSON.stringify(path.join(__dirname, 'services/googleDriveService.js'))});
drive.uploadMeetingFolder = async ({ files }) => {
  fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify(files.map(f => ({ name: f.name, content: f.content.toString() }))));
  return { uploaded: files.map(f => ({ name: f.name, id: 'stub' })) };
};
`,
      );
      await execFileAsync(
        'node',
        ['--require', preloadPath, cliPath, 'google', 'upload', path.basename(folderPath)],
        {
          env: { ...process.env, NODE_ENV: 'test', LISTENER_DATA_PATH: uploadDataPath },
        },
      );
      const uploaded = JSON.parse(fs.readFileSync(capturedPath, 'utf-8')) as {
        name: string;
        content: string;
      }[];
      assert.deepEqual(uploaded.map((f) => f.name).sort(), [
        'attachment.txt',
        'meta.json',
        'summary.md',
        'transcript.md',
      ]);
      assert.equal(
        uploaded.find((f) => f.name === 'attachment.txt')?.content,
        'meeting attachment',
      );
      assert.equal(
        fs.readFileSync(path.join(folderPath, 'live-hints.json'), 'utf-8'),
        'private hint evidence',
      );
    } finally {
      rmDir(uploadDataPath);
    }
  });
});

// Local storage management through the CLI, against the real recordings/ +
// transcriptions/ layout. A preload swaps GoogleDriveClient's methods for an
// in-memory Drive persisted to a JSON file, so state survives across the
// separate CLI processes and no network is touched.
describe('listener storage (CLI integration)', () => {
  let storageDataPath: string;
  let preloadPath: string;
  let drivePath: string;

  before(() => {
    storageDataPath = makeTempDir('cli-storage');
    drivePath = path.join(storageDataPath, 'fake-drive.json');
    preloadPath = path.join(storageDataPath, 'stub-drive.js');
    fs.writeFileSync(
      preloadPath,
      `
const fs = require('fs');
const crypto = require('crypto');
global.fetch = async () => { throw new Error('Network forbidden in CLI storage test'); };
const { ConfigService } = require(${JSON.stringify(path.join(__dirname, 'configService.js'))});
const creds = { email: 'a@example.com', refresh: 'r', access: 'a', expires: Date.now() + 1e9 };
ConfigService.prototype.getGoogleOAuth = () => creds;
ConfigService.prototype.readPersistedGoogleOAuth = () => creds;
const { GoogleDriveClient, GoogleDriveError } = require(${JSON.stringify(path.join(__dirname, 'services/googleDriveService.js'))});
const file = ${JSON.stringify(drivePath)};
const load = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf-8')) : { seq: 0, files: {}, trashed: [] });
const save = (s) => fs.writeFileSync(file, JSON.stringify(s));
const meta = (f) => { const { content, ...m } = f; return m; };
const P = GoogleDriveClient.prototype;
P.ensureFolder = async function (name, parentId) {
  const s = load();
  let f = Object.values(s.files).find((x) => x.name === name && x.mimeType === 'application/vnd.google-apps.folder' && (x.parents[0] || null) === (parentId || null) && !x.trashed);
  if (!f) { f = { id: 'f' + ++s.seq, name, mimeType: 'application/vnd.google-apps.folder', parents: parentId ? [parentId] : [] }; s.files[f.id] = f; save(s); }
  return meta(f);
};
P.findFile = async function ({ name, parentId }) {
  return Object.values(load().files).map(meta).find((x) => x.name === name && x.parents.includes(parentId) && !x.trashed);
};
P.listFolder = async function (id) { return Object.values(load().files).filter((x) => x.parents.includes(id) && !x.trashed).map(meta); };
P.uploadFile = async function ({ name, parentId, content, mimeType }) {
  const s = load();
  const buf = Buffer.from(content);
  let f = Object.values(s.files).find((x) => x.name === name && x.parents.includes(parentId) && !x.trashed);
  if (!f) { f = { id: 'x' + ++s.seq, name, mimeType, parents: [parentId] }; s.files[f.id] = f; }
  f.content = buf.toString('base64'); f.size = String(buf.length);
  f.md5Checksum = crypto.createHash('md5').update(buf).digest('hex');
  f.modifiedTime = new Date(Date.now() + s.seq).toISOString();
  save(s); return meta(f);
};
P.getFile = async function (id) { const f = load().files[id]; if (!f) throw new GoogleDriveError(404, '{}', 'nf'); return meta(f); };
P.downloadFile = async function (id) { const f = load().files[id]; if (!f) throw new GoogleDriveError(404, '{}', 'nf'); return Buffer.from(f.content || '', 'base64'); };
P.trashFile = async function (id) { const s = load(); s.trashed.push(id); if (s.files[id]) s.files[id].trashed = true; save(s); };
P.deleteFile = async function (id) { const s = load(); delete s.files[id]; save(s); };
`,
    );
  });

  after(() => rmDir(storageDataPath));

  async function cli(args: string[], extraEnv: Record<string, string> = {}) {
    return execFileAsync('node', ['--require', preloadPath, cliPath, ...args], {
      env: {
        ...process.env,
        NODE_ENV: 'test',
        LISTENER_AI_PROVIDER: 'gemini',
        LISTENER_DATA_PATH: storageDataPath,
        ...extraEnv,
      },
    });
  }

  async function status() {
    const { stdout } = await cli(['storage', 'status', '--json']);
    return JSON.parse(stdout) as Record<string, number>;
  }

  const result = {
    transcript: 'Body.',
    summary: 'Summary.',
    keyPoints: [],
    actionItems: [],
    emoji: '',
  };

  it('backs up, frees, survives the next sync, and restores the recording', async () => {
    const recordingsDir = path.join(storageDataPath, 'recordings');
    fs.mkdirSync(recordingsDir, { recursive: true });
    const audio = path.join(recordingsDir, 'Standup_2026-05-01T00-00-00-000Z.webm');
    fs.writeFileSync(audio, Buffer.from('standup audio '.repeat(200)));
    const bytes = fs.readFileSync(audio);
    const folder = saveTranscription({
      title: 'Standup',
      result,
      audioFilePath: audio,
      dataPath: storageDataPath,
    });
    const ref = path.basename(folder);

    assert.equal((await status()).notBackedUpFiles, 1);

    await cli(['google', 'sync']);
    const afterSync = await status();
    assert.equal(afterSync.eligibleFiles, 1);
    assert.equal(afterSync.eligibleBytes, bytes.length);

    const dry = await cli(['storage', 'free', ref, '--dry-run']);
    assert.match(dry.stderr, /Would remove 1/);
    assert.ok(fs.existsSync(audio));

    const freed = await cli(['storage', 'free', ref]);
    assert.match(freed.stderr, /Removed 1 local recording/);
    assert.equal(fs.existsSync(audio), false);
    assert.ok(fs.existsSync(path.join(folder, 'meta.json')), 'note kept');

    await cli(['google', 'sync']);
    const drive = JSON.parse(fs.readFileSync(drivePath, 'utf-8'));
    assert.deepEqual(drive.trashed, [], 'nothing trashed on Drive');
    assert.equal(
      Object.values(drive.files as Record<string, { name: string }>).filter(
        (f) => f.name === path.basename(audio),
      ).length,
      1,
    );
    const cloud = await status();
    assert.equal(cloud.cloudOnlyFiles, 1);
    assert.equal(cloud.eligibleFiles, 0);

    const restored = await cli(['storage', 'restore', ref]);
    assert.equal(restored.stdout.trim(), audio);
    assert.deepEqual(fs.readFileSync(audio), bytes);
  });

  it('refuses to free an original outside recordings/', async () => {
    const outside = path.join(storageDataPath, 'elsewhere.m4a');
    fs.writeFileSync(outside, 'original');
    const folder = saveTranscription({
      title: 'Imported',
      result,
      audioFilePath: outside,
      dataPath: storageDataPath,
    });
    const { stderr } = await cli(['storage', 'free', path.basename(folder)]);
    assert.match(stderr, /Kept elsewhere\.m4a: not-managed/);
    assert.ok(fs.existsSync(outside));
    assert.ok((await status()).externalFiles >= 1);
  });

  it(
    'merge downloads a cloud-only source before concatenating',
    { skip: !ffmpegPath ? 'ffmpeg not installed' : undefined },
    async () => {
      const recordingsDir = path.join(storageDataPath, 'recordings');
      fs.mkdirSync(recordingsDir, { recursive: true });
      const a = await makeOpusWebm(
        ffmpegPath!,
        recordingsDir,
        'MergeA_2026-06-01T00-00-00-000Z.webm',
        440,
      );
      const b = await makeOpusWebm(
        ffmpegPath!,
        recordingsDir,
        'MergeB_2026-06-01T00-00-00-000Z.webm',
        880,
      );
      const fa = saveTranscription({
        title: 'Merge A',
        result,
        audioFilePath: a,
        dataPath: storageDataPath,
      });
      const fb = saveTranscription({
        title: 'Merge B',
        result,
        audioFilePath: b,
        dataPath: storageDataPath,
      });
      await cli(['google', 'sync']);
      await cli(['storage', 'free', path.basename(fa)]);
      assert.equal(fs.existsSync(a), false);

      const merged = await cli(
        ['merge', path.basename(fa), path.basename(fb), '--title', 'Merged'],
        {
          LISTENER_TEST_MODE: '1',
          GEMINI_API_KEY: 'test-mode-key',
        },
      );
      assert.match(merged.stderr, /Downloading audio/);
      assert.ok(fs.existsSync(a), 'source restored');
      assert.ok(fs.existsSync(merged.stdout.trim()));
    },
  );

  it('google upload sends the linked recording but not an outside original', async () => {
    const recordingsDir = path.join(storageDataPath, 'recordings');
    const audio = path.join(recordingsDir, 'Upload_2026-07-01T00-00-00-000Z.webm');
    fs.writeFileSync(audio, 'upload audio');
    const folder = saveTranscription({
      title: 'Upload',
      result,
      audioFilePath: audio,
      dataPath: storageDataPath,
    });
    await cli(['google', 'upload', path.basename(folder)]);
    // A symlink in recordings/ pointing at an original elsewhere is not sent.
    const outside = path.join(storageDataPath, 'private-original.webm');
    fs.writeFileSync(outside, 'private');
    const link = path.join(recordingsDir, 'Linked_2026-07-02T00-00-00-000Z.webm');
    fs.symlinkSync(outside, link);
    const linkedFolder = saveTranscription({
      title: 'Linked',
      result,
      audioFilePath: link,
      dataPath: storageDataPath,
    });
    await cli(['google', 'upload', path.basename(linkedFolder)]);
    const drive = JSON.parse(fs.readFileSync(drivePath, 'utf-8'));
    const names = Object.values(drive.files as Record<string, { name: string }>).map((f) => f.name);
    assert.ok(names.includes(path.basename(audio)));
    assert.equal(names.includes(path.basename(link)), false);
  });

  it('google upload never replaces a different Drive copy of the note audio', async () => {
    const crypto = await import('node:crypto');
    const recordingsDir = path.join(storageDataPath, 'recordings');
    fs.mkdirSync(recordingsDir, { recursive: true });
    const name = 'Foreign_2026-09-09T00-00-00-000Z.webm';
    // A note from another device names this path; here it holds unrelated audio.
    fs.writeFileSync(path.join(recordingsDir, name), 'unrelated local audio');
    const folder = saveTranscription({
      title: 'Foreign upload',
      result,
      audioFilePath: path.join(recordingsDir, name),
      dataPath: storageDataPath,
    });
    const meeting = path.basename(folder);
    const original = Buffer.from('the meeting original audio');
    const drive = fs.existsSync(drivePath)
      ? JSON.parse(fs.readFileSync(drivePath, 'utf-8'))
      : { seq: 0, files: {}, trashed: [] };
    const folders = Object.values(drive.files as Record<string, any>);
    let app = folders.find((f) => f.name === 'Listener.AI' && f.parents.length === 0);
    if (!app) {
      app = {
        id: 'app-seeded',
        name: 'Listener.AI',
        mimeType: 'application/vnd.google-apps.folder',
        parents: [],
      };
      drive.files[app.id] = app;
    }
    drive.files['meeting-seeded'] = {
      id: 'meeting-seeded',
      name: meeting,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [app.id],
    };
    drive.files['audio-seeded'] = {
      id: 'audio-seeded',
      name,
      mimeType: 'audio/webm',
      parents: ['meeting-seeded'],
      content: original.toString('base64'),
      size: String(original.length),
      md5Checksum: crypto.createHash('md5').update(original).digest('hex'),
    };
    fs.writeFileSync(drivePath, JSON.stringify(drive));

    const { stderr } = await cli(['google', 'upload', meeting]);
    assert.match(stderr, /Kept the Google Drive copy of Foreign_/);
    const after = JSON.parse(fs.readFileSync(drivePath, 'utf-8'));
    assert.equal(
      Buffer.from(after.files['audio-seeded'].content, 'base64').toString(),
      original.toString(),
      'the Drive original is unchanged',
    );
    assert.ok(
      Object.values(after.files as Record<string, any>).some(
        (f) => f.name === 'meta.json' && f.parents.includes('meeting-seeded'),
      ),
      'the note files were still uploaded',
    );
  });

  it('transcript-only reads hold a read lease (recorded as a use)', async () => {
    const recordingsDir = path.join(storageDataPath, 'recordings');
    const audio = path.join(recordingsDir, 'Plain_2026-08-01T00-00-00-000Z.webm');
    fs.writeFileSync(audio, 'plain audio');
    await cli(['transcript', audio], { LISTENER_TEST_MODE: '1', GEMINI_API_KEY: 'test-mode-key' });
    const { readLocalAudioRecord } = await import('./services/localAudioStorage');
    assert.ok(readLocalAudioRecord(storageDataPath, audio)?.lastUsedAt);
  });
});
