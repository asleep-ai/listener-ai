// A background notification can stop recording while JS is suspended. Only
// finalized M4A files with media, a track and a finite movie duration qualify.
export function durationFromM4a(
  fileSize: number,
  read: (offset: number, size: number) => Uint8Array,
): number {
  function view(offset: number, size: number) {
    const bytes = read(offset, size);
    if (bytes.length !== size) return null;
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  function uint64(bytes: DataView, offset: number) {
    return bytes.getUint32(offset) * 2 ** 32 + bytes.getUint32(offset + 4);
  }

  let remaining = 64;
  let media = false;
  let track = false;
  let ms = 0;
  function scan(pos: number, end: number, inMovie: boolean): boolean {
    while (pos < end) {
      if (--remaining < 0 || end - pos < 8) return false;
      const header = view(pos, 8);
      if (!header) return false;
      const type = header.getUint32(4);
      let size = header.getUint32(0);
      let body = pos + 8;
      if (size === 1) {
        if (end - body < 8) return false;
        const extended = view(body, 8);
        if (!extended) return false;
        size = uint64(extended, 0);
        body += 8;
      } else if (!size) {
        size = end - pos;
      }
      const next = pos + size;
      if (next > end || next < body) return false;
      if (!inMovie && type === 0x6d646174) media ||= next > body; // mdat
      if (!inMovie && type === 0x6d6f6f76 && !scan(body, next, true)) return false; // moov
      if (inMovie && type === 0x7472616b) track ||= next > body; // trak
      if (inMovie && type === 0x6d766864) {
        // mvhd
        if (next - body < 100) return false;
        const movie = view(body, 32);
        if (!movie) return false;
        const version = movie.getUint8(0);
        if (version > 1 || (version === 1 && next - body < 112)) return false;
        const scale = movie.getUint32(version ? 20 : 12);
        const units = version ? uint64(movie, 24) : movie.getUint32(16);
        if (!scale || !Number.isSafeInteger(units) || (!version && units === 0xffffffff))
          return false;
        ms = Math.round((units * 1000) / scale);
      }
      pos = next;
    }
    return true;
  }
  return scan(0, fileSize, false) && media && track && Number.isSafeInteger(ms) ? ms : 0;
}
