// Private bindings for the pinned pako version. No dependency in public declarations.
declare module 'pako/lib/deflate.js' {
  export function gzip(data: Uint8Array, options: { level: number }): Uint8Array;
}
declare module 'pako/lib/zlib/zstream.js' {
  export default class ZStream {
    input: Uint8Array;
    output: Uint8Array;
    next_in: number;
    avail_in: number;
    next_out: number;
    avail_out: number;
  }
}
declare module 'pako/lib/zlib/inflate.js' {
  import type ZStream from 'pako/lib/zlib/zstream.js';
  export function inflateInit2(stream: ZStream, windowBits: number): number;
  export function inflate(stream: ZStream, flush: number): number;
  export function inflateEnd(stream: ZStream): number;
}
