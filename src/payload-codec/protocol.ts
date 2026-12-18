import { ignoreAsyncResult } from '../utils/ignoreAsyncResult';

/** One Base64 encoding of one versioned binary value. */
export interface PayloadEnvelope {
  readonly v: 1;
  readonly codec: string;
  readonly rawBytes: number;
  readonly data: string;
}

export interface DecodeLimits {
  readonly maxBytes: number;
  readonly signal?: AbortSignal;
}

export interface PayloadCodec {
  /** Stable, versioned wire name, e.g. gzip-json@1. */
  readonly name: string;
  encode(json: Uint8Array): Uint8Array;
  /** Custom implementations must bound their own allocations and honor cancellation. */
  decode(data: Uint8Array, limits: DecodeLimits): Uint8Array | Promise<Uint8Array>;
}

export function isCodecName(name: unknown): name is string {
  return typeof name === 'string' && /^[a-z][a-z0-9.-]{0,63}@[1-9][0-9]{0,8}$/.test(name);
}

export function isCodec(codec: PayloadCodec): boolean {
  return !!codec && isCodecName(codec.name)
    && typeof codec.encode === 'function' && typeof codec.decode === 'function';
}

const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64(input: Uint8Array): string {
  const parts: string[] = [];
  let block = '';
  for (let i = 0; i < input.length; i += 3) {
    const bits = (input[i]! << 16) | ((input[i + 1] ?? 0) << 8) | (input[i + 2] ?? 0);
    block += alphabet[bits >>> 18]! + alphabet[(bits >>> 12) & 63]!
      + (i + 1 < input.length ? alphabet[(bits >>> 6) & 63] : '=')
      + (i + 2 < input.length ? alphabet[bits & 63] : '=');
    if (block.length >= 8192) { parts.push(block); block = ''; }
  }
  return parts.join('') + block;
}

function utf8(text: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text);
  // Mini app runtimes may expose neither TextEncoder nor Buffer.
  const binary = encodeURIComponent(text).replace(/%([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}

export function encodeWith(body: unknown, codec: PayloadCodec): PayloadEnvelope {
  if (!isCodec(codec)) throw new TypeError('Invalid payload codec');
  const json = JSON.stringify(body);
  if (json === undefined) throw new TypeError('Expected a JSON value');
  const input = utf8(json);
  const rawBytes = input.byteLength;
  const name = codec.name;
  const bytes = codec.encode(input);
  if (ignoreAsyncResult(bytes) || !ArrayBuffer.isView(bytes)
      || Object.prototype.toString.call(bytes) !== '[object Uint8Array]' || !bytes.byteLength) {
    throw new TypeError('Expected synchronous non-empty codec bytes');
  }
  return { v: 1, codec: name, rawBytes, data: base64(bytes) };
}

export class DecodeFailure extends Error {
  constructor(readonly status: 'aborted' | 'resource-limit' | 'corrupt') { super(status); }
}

export function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DecodeFailure('aborted');
}

export function unbase64(text: string, limit: number): Uint8Array {
  if (!text || text.length % 4) throw new DecodeFailure('corrupt');
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  const size = text.length / 4 * 3 - padding;
  if (size > limit) throw new DecodeFailure('resource-limit');
  const out = new Uint8Array(size);
  let bits = 0, count = 0, offset = 0;
  for (let i = 0; i < text.length - padding; i++) {
    const digit = alphabet.indexOf(text[i]!);
    if (digit < 0) throw new DecodeFailure('corrupt');
    bits = (bits << 6) | digit;
    count += 6;
    if (count >= 8) {
      count -= 8;
      out[offset++] = bits >>> count;
    }
  }
  if (bits & ((1 << count) - 1)) throw new DecodeFailure('corrupt');
  return out;
}
