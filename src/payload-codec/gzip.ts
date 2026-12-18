import { gzip } from 'pako/lib/deflate.js';
import ZStream from 'pako/lib/zlib/zstream.js';
import { inflate, inflateEnd, inflateInit2 } from 'pako/lib/zlib/inflate.js';
import { checkAbort, DecodeFailure, type DecodeLimits, type PayloadCodec } from './protocol';

const CHUNK = 32 * 1024;
const Z_OK = 0, Z_STREAM_END = 1, Z_MEM_ERROR = -4;

// Drive the low-level inflater so the first member boundary is observable.
// windowBits=15+16 accepts gzip only and verifies CRC32 and ISIZE in zlib.
async function gunzip(input: Uint8Array, { maxBytes, signal }: DecodeLimits): Promise<Uint8Array> {
  checkAbort(signal);
  const stream = new ZStream();
  if (inflateInit2(stream, 31) !== Z_OK) throw new DecodeFailure('resource-limit');
  try {
    stream.input = input;
    const chunks: Uint8Array[] = [];
    let size = 0, work = 0;
    for (;;) {
      checkAbort(signal);
      const start = stream.next_in;
      stream.avail_in = Math.min(CHUNK, input.length - start);
      stream.next_out = 0;
      stream.avail_out = CHUNK;
      stream.output = new Uint8Array(CHUNK);
      const result = inflate(stream, 0);
      if (result === Z_MEM_ERROR) throw new DecodeFailure('resource-limit');
      if (result !== Z_OK && result !== Z_STREAM_END) throw new DecodeFailure('corrupt');
      size += stream.next_out;
      if (size > maxBytes) throw new DecodeFailure('resource-limit');
      if (stream.next_out) chunks.push(stream.output.subarray(0, stream.next_out));
      if (result === Z_STREAM_END) {
        if (stream.next_in !== input.length) throw new DecodeFailure('corrupt');
        break;
      }
      if (start === stream.next_in && !stream.next_out) throw new DecodeFailure('corrupt');
      work += stream.next_in - start + stream.next_out;
      if (work >= 256 * 1024) {
        work = 0;
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
    }
    const output = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.length; }
    return output;
  } finally {
    inflateEnd(stream);
  }
}

export function gzipJson(options: { level?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 } = {}): PayloadCodec {
  const level = options.level ?? 1;
  if (!Number.isInteger(level) || level < 0 || level > 9) throw new RangeError('Invalid gzip level');
  return { name: 'gzip-json@1', encode: bytes => gzip(bytes, { level }), decode: gunzip };
}
