import { reassemblePayload, type ReassembleResult } from './reassemble';
import { gzipJson } from './gzip';
import { checkAbort, DecodeFailure, encodeWith, isCodec, unbase64 } from './protocol';
import type { PayloadCodec, PayloadEnvelope } from './protocol';

export { gzipJson };
export type { PayloadCodec, PayloadEnvelope, DecodeLimits } from './protocol';

export interface DecodePayloadOptions {
  codec?: PayloadCodec;
  /** Actual expanded UTF-8 bytes. Default 16 MiB, independent of the sending policy. */
  maxBytes?: number;
  /** Binary bytes before inflation. Default 20 MiB. */
  maxEncodedBytes?: number;
  signal?: AbortSignal;
}
export type DecodePayloadResult =
  | { status: 'ok'; value: unknown }
  | { status: 'unsupported-version' | 'unsupported-codec' | 'corrupt' | 'resource-limit' | 'aborted'; evidence: unknown };

export function encodePayload(body: unknown, codec: PayloadCodec = gzipJson()): PayloadEnvelope {
  return encodeWith(body, codec);
}

/** Pass context.$ap. Legacy plaintext and field/split protocols stay with their own readers. */
export async function decodePayload(evidence: unknown, options: DecodePayloadOptions = {}): Promise<DecodePayloadResult> {
  try {
    const { signal, codec = gzipJson(), maxBytes = 16 * 1024 ** 2, maxEncodedBytes = 20 * 1024 ** 2 } = options;
    checkAbort(signal);
    if (![maxBytes, maxEncodedBytes].every(n => Number.isSafeInteger(n) && n > 0)) throw new DecodeFailure('resource-limit');
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) throw new DecodeFailure('corrupt');
    const envelope = evidence as Partial<PayloadEnvelope>;
    const version = envelope.v;
    if (!Number.isSafeInteger(version)) throw new DecodeFailure('corrupt');
    if (version !== 1) return { status: 'unsupported-version', evidence };
    const name = envelope.codec;
    if (typeof name !== 'string' || !name) throw new DecodeFailure('corrupt');
    if (!isCodec(codec) || name !== codec.name) return { status: 'unsupported-codec', evidence };
    const { rawBytes, data } = envelope;
    if (typeof data !== 'string' || typeof rawBytes !== 'number' || !Number.isSafeInteger(rawBytes) || rawBytes <= 0) {
      throw new DecodeFailure('corrupt');
    }
    if (rawBytes > maxBytes) throw new DecodeFailure('resource-limit');
    const bytes = await codec.decode(unbase64(data, maxEncodedBytes), { maxBytes, signal });
    checkAbort(signal);
    if (!ArrayBuffer.isView(bytes) || Object.prototype.toString.call(bytes) !== '[object Uint8Array]') throw new DecodeFailure('corrupt');
    if (bytes.byteLength > maxBytes) throw new DecodeFailure('resource-limit');
    if (bytes.byteLength !== rawBytes) throw new DecodeFailure('corrupt');
    const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    return { status: 'ok', value: JSON.parse(json) };
  } catch (error) {
    const status = error instanceof DecodeFailure ? error.status : error instanceof RangeError ? 'resource-limit' : 'corrupt';
    return { status, evidence };
  }
}

export { splitPayload, type PayloadChunk, type PayloadSplitOptions } from './chunks';
export { reassemblePayload, type ReassembleOptions, type ReassembleResult } from './reassemble';

export type DecodePayloadChunksResult =
  | { status: 'ok'; groupId: string; value: unknown }
  | Exclude<ReassembleResult | DecodePayloadResult, { status: 'ok' }>;

/** Validate a complete set before running the normal bounded decoder once. */
export async function decodePayloadChunks(
  input: unknown, options: DecodePayloadOptions = {},
): Promise<DecodePayloadChunksResult> {
  try {
    const { maxBytes, maxEncodedBytes, signal } = options;
    const limits = { maxBytes, maxEncodedBytes, signal };
    const result = reassemblePayload(input, limits);
    if (result.status !== 'ok') return result;
    const decoded = await decodePayload(result.envelope, { ...limits, codec: options.codec });
    return decoded.status === 'ok' ? { ...decoded, groupId: result.groupId } : { ...decoded, evidence: input };
  } catch {
    return { status: 'corrupt', evidence: input };
  }
}
