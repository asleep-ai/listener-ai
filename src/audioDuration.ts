import * as fs from 'fs';

// Reads the length an audio file declares in its header, without decoding:
// the Duration in a WebM/Matroska Segment Info, or the movie header (mvhd) of
// an MP4/M4A. App recordings get the WebM Duration from the header remux after
// a recording stops; a raw MediaRecorder file (remux skipped, no ffmpeg) has
// none, and then this returns undefined.

const EBML_HEADER = 0x1a45dfa3;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const TIMECODE_SCALE = 0x2ad7b1;
const DURATION = 0x4489;
const CLUSTER = 0x1f43b675;

// Info sits before the first Cluster; this is far more than any header needs.
const HEADER_BYTES = 256 * 1024;

type Vint = { value: number; length: number; unknown: boolean };

function readVint(buf: Buffer, pos: number, keepMarker: boolean): Vint | undefined {
  if (pos >= buf.length) return undefined;
  const first = buf[pos];
  let length = 1;
  while (length <= 8 && !(first & (0x80 >> (length - 1)))) length++;
  if (length > 8 || pos + length > buf.length) return undefined;
  let value = keepMarker ? first : first & (0xff >> length);
  let allOnes = value === 0xff >> length;
  for (let i = 1; i < length; i++) {
    value = value * 256 + buf[pos + i];
    if (buf[pos + i] !== 0xff) allOnes = false;
  }
  return { value, length, unknown: !keepMarker && allOnes };
}

function readUint(buf: Buffer, pos: number, size: number): number {
  let value = 0;
  for (let i = 0; i < size; i++) value = value * 256 + buf[pos + i];
  return value;
}

/** Duration in seconds declared by the file's header, or undefined. */
export function parseWebmDurationSeconds(buf: Buffer): number | undefined {
  // Not a Matroska file at all.
  if (readVint(buf, 0, true)?.value !== EBML_HEADER) return undefined;
  let pos = 0;
  let end = buf.length;
  let scale = 1_000_000;
  let duration: number | undefined;
  let inInfo = false;
  let infoEnd = 0;
  while (pos < end) {
    if (inInfo && pos >= infoEnd) break;
    const id = readVint(buf, pos, true);
    if (!id) break;
    const size = readVint(buf, pos + id.length, false);
    if (!size) break;
    const body = pos + id.length + size.length;
    if (id.value === SEGMENT) {
      // Descend; a live-written Segment has an unknown size.
      end = size.unknown ? buf.length : Math.min(buf.length, body + size.value);
      pos = body;
      continue;
    }
    if (id.value === INFO && !size.unknown) {
      inInfo = true;
      infoEnd = Math.min(buf.length, body + size.value);
      pos = body;
      continue;
    }
    if (id.value === CLUSTER || size.unknown) break;
    if (body + size.value > buf.length) break;
    if (inInfo && id.value === TIMECODE_SCALE && size.value >= 1 && size.value <= 8) {
      scale = readUint(buf, body, size.value);
    } else if (inInfo && id.value === DURATION) {
      if (size.value === 4) duration = buf.readFloatBE(body);
      else if (size.value === 8) duration = buf.readDoubleBE(body);
    }
    pos = body + size.value;
  }
  if (duration === undefined || !Number.isFinite(duration) || duration <= 0 || scale <= 0) {
    return undefined;
  }
  return (duration * scale) / 1e9;
}

/** Duration in seconds from an MP4 `moov` box's `mvhd`, or undefined. */
export function parseMp4MovieDurationSeconds(moov: Buffer): number | undefined {
  let pos = 0;
  while (pos + 8 <= moov.length) {
    const size = moov.readUInt32BE(pos);
    const type = moov.toString('latin1', pos + 4, pos + 8);
    if (size < 8 || pos + size > moov.length) return undefined;
    if (type === 'mvhd') {
      const version = moov[pos + 8];
      const body = pos + 12;
      let timescale: number;
      let duration: number;
      if (version === 1) {
        if (size < 12 + 28) return undefined;
        timescale = moov.readUInt32BE(body + 16);
        duration = Number(moov.readBigUInt64BE(body + 20));
      } else {
        if (size < 12 + 16) return undefined;
        timescale = moov.readUInt32BE(body + 8);
        duration = moov.readUInt32BE(body + 12);
      }
      return timescale > 0 && duration > 0 ? duration / timescale : undefined;
    }
    pos += size;
  }
  return undefined;
}

const MAX_MOOV_BYTES = 16 * 1024 * 1024;

// Walks the top-level boxes (moov may sit after mdat) and reads only moov.
function readMp4DurationSeconds(fd: number, fileSize: number): number | undefined {
  const header = Buffer.alloc(16);
  let pos = 0;
  while (pos + 8 <= fileSize) {
    if (fs.readSync(fd, header, 0, 16, pos) < 8) return undefined;
    let size = header.readUInt32BE(0);
    const type = header.toString('latin1', 4, 8);
    let headerSize = 8;
    if (size === 1) {
      size = Number(header.readBigUInt64BE(8));
      headerSize = 16;
    } else if (size === 0) {
      size = fileSize - pos;
    }
    if (size < headerSize) return undefined;
    if (type === 'moov') {
      const length = size - headerSize;
      if (length > MAX_MOOV_BYTES) return undefined;
      const moov = Buffer.alloc(length);
      fs.readSync(fd, moov, 0, length, pos + headerSize);
      return parseMp4MovieDurationSeconds(moov);
    }
    pos += size;
  }
  return undefined;
}

/** The audio's length as its header declares it, or undefined. */
export function readAudioDurationSeconds(filePath: string): number | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(HEADER_BYTES);
    const read = fs.readSync(fd, buf, 0, HEADER_BYTES, 0);
    const head = buf.subarray(0, read);
    if (read >= 8 && head.toString('latin1', 4, 8) === 'ftyp') {
      return readMp4DurationSeconds(fd, fs.fstatSync(fd).size);
    }
    return parseWebmDurationSeconds(head);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
