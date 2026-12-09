import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { findFfmpegSync, makeOpusWebm, makeTempDir, rmDir } from './test-helpers';
import {
  parseMp4MovieDurationSeconds,
  parseWebmDurationSeconds,
  readAudioDurationSeconds,
} from './audioDuration';

const ffmpegPath = findFfmpegSync();

// id bytes + size vint + body
function element(id: number[], body: Buffer, unknownSize = false): Buffer {
  const size = unknownSize
    ? Buffer.from([0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    : Buffer.from([0x10 | (body.length >> 24), body.length >> 16, body.length >> 8, body.length]);
  return Buffer.concat([Buffer.from(id), size, body]);
}

function float64(value: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeDoubleBE(value);
  return b;
}

const EBML = element(
  [0x1a, 0x45, 0xdf, 0xa3],
  Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]),
);

describe('parseWebmDurationSeconds', () => {
  it('reads Duration from Segment Info, scaled by TimecodeScale', () => {
    const info = element(
      [0x15, 0x49, 0xa9, 0x66],
      Buffer.concat([
        element([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40])), // 1,000,000 ns
        element([0x44, 0x89], float64(754_250)),
      ]),
    );
    const seekHead = element([0x11, 0x4d, 0x9b, 0x74], Buffer.alloc(12));
    const file = Buffer.concat([
      EBML,
      element([0x18, 0x53, 0x80, 0x67], Buffer.concat([seekHead, info])),
    ]);
    assert.equal(parseWebmDurationSeconds(file), 754.25);
  });

  it('returns undefined for a live-written file with no Duration, or a non-WebM file', () => {
    const info = element(
      [0x15, 0x49, 0xa9, 0x66],
      element([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40])),
    );
    const cluster = element([0x1f, 0x43, 0xb6, 0x75], Buffer.alloc(32), true);
    const live = Buffer.concat([
      EBML,
      element([0x18, 0x53, 0x80, 0x67], Buffer.concat([info, cluster]), true),
    ]);
    assert.equal(parseWebmDurationSeconds(live), undefined);
    assert.equal(parseWebmDurationSeconds(Buffer.alloc(4000, 1)), undefined);
    assert.equal(parseWebmDurationSeconds(Buffer.alloc(0)), undefined);
  });
});

describe('parseMp4MovieDurationSeconds', () => {
  it('reads version 0 and version 1 movie headers', () => {
    const v0 = Buffer.alloc(8 + 4 + 16);
    v0.writeUInt32BE(v0.length, 0);
    v0.write('mvhd', 4, 'latin1');
    v0.writeUInt32BE(1000, 20); // timescale
    v0.writeUInt32BE(90_500, 24); // duration
    assert.equal(parseMp4MovieDurationSeconds(v0), 90.5);
    const v1 = Buffer.alloc(8 + 4 + 28);
    v1.writeUInt32BE(v1.length, 0);
    v1.write('mvhd', 4, 'latin1');
    v1[8] = 1;
    v1.writeUInt32BE(48_000, 28);
    v1.writeBigUInt64BE(48_000n * 3600n, 32);
    assert.equal(parseMp4MovieDurationSeconds(v1), 3600);
    assert.equal(parseMp4MovieDurationSeconds(Buffer.alloc(4)), undefined);
  });
});

describe(
  'readAudioDurationSeconds',
  { skip: !ffmpegPath ? 'ffmpeg not installed' : undefined },
  () => {
    let dir: string;
    before(() => {
      dir = makeTempDir('webm-duration');
    });
    after(() => rmDir(dir));

    it('reads the length ffmpeg wrote into a real file', async () => {
      const file = await makeOpusWebm(ffmpegPath!, dir, 'tone.webm', 440, 3);
      const seconds = readAudioDurationSeconds(file);
      assert.ok(seconds !== undefined && Math.abs(seconds - 3) < 0.1, `got ${seconds}`);
    });

    it('reads the movie header of an m4a, wherever moov sits', async () => {
      const webm = await makeOpusWebm(ffmpegPath!, dir, 'src.webm', 440, 2);
      for (const [name, flags] of [
        ['end.m4a', []],
        ['front.m4a', ['-movflags', '+faststart']],
      ] as const) {
        const out = path.join(dir, name);
        execFileSync(ffmpegPath!, [
          '-y',
          '-loglevel',
          'error',
          '-i',
          webm,
          '-c:a',
          'aac',
          ...flags,
          out,
        ]);
        const seconds = readAudioDurationSeconds(out);
        assert.ok(seconds !== undefined && Math.abs(seconds - 2) < 0.1, `${name}: got ${seconds}`);
      }
    });

    it('returns undefined for a missing file', () => {
      assert.equal(readAudioDurationSeconds(path.join(dir, 'missing.webm')), undefined);
    });
  },
);
