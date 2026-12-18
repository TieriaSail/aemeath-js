import { jsonBytes } from '../utils/payloadSanitize';
import { DecodeFailure, isCodecName, unbase64, type PayloadEnvelope } from './protocol';

export interface PayloadSplitOptions {
  /** UTF-8 bytes of a serialized upload, or of a standalone chunk in splitPayload. */
  readonly maxBytes: number;
  /** Upper bound on sequential requests in one attempt. Default 32, maximum 128. */
  readonly maxParts?: number;
}

export interface PayloadChunk {
  readonly kind: 'chunk-v1';
  readonly groupId: string;
  /** One-based sequence number. */
  readonly index: number;
  readonly total: number;
  readonly codec: string;
  readonly rawBytes: number;
  readonly encodedBytes: number;
  /** CRC-32 of all compressed bytes, as eight lowercase hexadecimal digits. */
  readonly crc32: string;
  readonly data: string;
}

export const MAX_PARTS = 128;
export const MAX_ENCODED = 20 * 1024 ** 2;
export const positive = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
export const validGroup = (id: unknown): id is string =>
  typeof id === 'string' && id.length <= 256 && !!id.trim();

export function splitOptions(value: PayloadSplitOptions): Required<PayloadSplitOptions> {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || !Object.prototype.hasOwnProperty.call(value, 'maxBytes')) throw new TypeError('Missing split budget');
  const { maxBytes, maxParts = 32 } = value;
  if (!positive(maxBytes) || !positive(maxParts) || maxParts > MAX_PARTS) {
    throw new RangeError('Invalid split budget');
  }
  return { maxBytes, maxParts };
}

let crcTable: Uint32Array | undefined;
export function checksum(bytes: Uint8Array): string {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let n = i;
      for (let bit = 0; bit < 8; bit++) n = (n >>> 1) ^ ((n & 1) ? 0xedb88320 : 0);
      crcTable[i] = n;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[i]!) & 255]!;
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

// This plan stays with the single sealed queue item. It contains no callbacks
// or codec instances. Recovery can reproduce the same cuts after an upgrade.
export interface ChunkPlan {
  readonly maxBytes: number;
  readonly chars: number;
  readonly total: number;
  readonly encodedBytes: number;
  readonly crc32: string;
}

export function inspectEncoded(envelope: PayloadEnvelope): Pick<ChunkPlan, 'encodedBytes' | 'crc32'> {
  if (envelope.v !== 1 || !isCodecName(envelope.codec) || !positive(envelope.rawBytes)
      || typeof envelope.data !== 'string') throw new DecodeFailure('corrupt');
  const bytes = unbase64(envelope.data, MAX_ENCODED);
  return { encodedBytes: bytes.byteLength, crc32: checksum(bytes) };
}

export function chunkAt(
  envelope: PayloadEnvelope, groupId: string, plan: ChunkPlan, index: number,
): PayloadChunk {
  const { total, chars, encodedBytes, crc32 } = plan;
  return {
    kind: 'chunk-v1', groupId, index, total, codec: envelope.codec,
    rawBytes: envelope.rawBytes, encodedBytes, crc32,
    data: envelope.data.slice((index - 1) * chars, index * chars),
  };
}

export function planChunks(
  envelope: PayloadEnvelope, groupId: string, options: Required<PayloadSplitOptions>,
  measure: (part: PayloadChunk) => number,
): ChunkPlan {
  if (!validGroup(groupId)) throw new TypeError('Invalid chunk group ID');
  const { maxBytes, maxParts } = options;
  const info = inspectEncoded(envelope);
  // Iterate only when the number of digits needed for the count grows.
  // Base64 quanta preserve byte boundaries and keep padding on the last part.
  let total = 1;
  while (total <= maxParts) {
    const plan = { ...info, maxBytes, total, chars: 0 };
    const overhead = measure(chunkAt(envelope, groupId, plan, total));
    const chars = Math.floor((maxBytes - overhead) / 4) * 4;
    if (chars < 4 || !Number.isFinite(chars)) break;
    const count = Math.ceil(envelope.data.length / chars);
    if (count === total) return { ...plan, chars };
    total = count;
  }
  throw new RangeError('Payload exceeds the byte or part budget');
}

/** Split a complete encoded envelope. The standalone budget covers each chunk JSON. */
export function splitPayload(
  value: PayloadEnvelope, options: PayloadSplitOptions & { readonly groupId: string },
): PayloadChunk[] {
  const { groupId } = options;
  const { v, codec, rawBytes, data } = value;
  const envelope = { v, codec, rawBytes, data };
  const plan = planChunks(envelope, groupId, splitOptions(options), jsonBytes);
  return Array.from({ length: plan.total }, (_, i) => chunkAt(envelope, groupId, plan, i + 1));
}
