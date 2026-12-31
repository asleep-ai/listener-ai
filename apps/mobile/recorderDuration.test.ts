import assert from 'node:assert/strict';
import test from 'node:test';
import { durationFromM4a } from './recorderDuration.ts';

function box(name: string, ...data: Buffer[]) {
  const bytes = Buffer.concat([Buffer.alloc(8), ...data]);
  bytes.writeUInt32BE(bytes.length);
  bytes.write(name, 4);
  return bytes;
}

function movie(version: number, units: number, scale: number) {
  const header = Buffer.alloc(version === 1 ? 112 : 100);
  header[0] = version;
  if (version === 1) {
    header.writeUInt32BE(scale, 20);
    header.writeBigUInt64BE(BigInt(units), 24);
  } else {
    header.writeUInt32BE(scale, 12);
    header.writeUInt32BE(units, 16);
  }
  return box('moov', box('mvhd', header), box('trak', box('mdia')));
}

const media = box('mdat', Buffer.alloc(50000));

function duration(bytes: Buffer) {
  return durationFromM4a(bytes.length, (offset, size) => {
    assert.ok(size <= 32);
    assert.ok(offset + size <= bytes.length);
    return bytes.subarray(offset, offset + size);
  });
}

test('notification stop uses the container timescale even if JS slept through capture', () => {
  assert.equal(duration(Buffer.concat([media, movie(0, 44100 * 95, 44100)])), 95000);
  assert.equal(duration(Buffer.concat([movie(1, 2 ** 32 + 10, 48000), media])), 89478486);
});

test('incomplete or unknown-length recordings are retained with zero duration', () => {
  const moov = movie(0, 1000, 1000);
  for (const bytes of [
    media,
    moov,
    Buffer.concat([media, moov]).subarray(0, -1),
    Buffer.concat([moov, media]).subarray(0, -1),
    Buffer.concat([box('mdat'), moov]),
    Buffer.concat([media, movie(0, 0xffffffff, 1)]),
    Buffer.concat([media, movie(0, 5, 0)]),
  ])
    assert.equal(duration(bytes), 0);
});

test('seeks over extended-size media without reading its payload', () => {
  const size = 2 ** 32 + 200;
  const mediaHeader = Buffer.alloc(16);
  mediaHeader.writeUInt32BE(1);
  mediaHeader.write('mdat', 4);
  mediaHeader.writeBigUInt64BE(BigInt(size), 8);
  const moov = movie(1, 6000, 1000);
  const ms = durationFromM4a(size + moov.length, (offset, length) => {
    assert.ok(offset < 16 || offset >= size);
    return offset < 16
      ? mediaHeader.subarray(offset, offset + length)
      : moov.subarray(offset - size, offset - size + length);
  });
  assert.equal(ms, 6000);
});

test('bounds repeated seeks and rejects truncated reads', () => {
  let reads = 0;
  assert.equal(
    durationFromM4a(100000, () => {
      reads++;
      return box('free');
    }),
    0,
  );
  assert.ok(reads <= 64);
  assert.equal(
    durationFromM4a(100, () => Buffer.alloc(1)),
    0,
  );
});
