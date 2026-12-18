import {
  checksum, MAX_ENCODED, MAX_PARTS, positive, validGroup, type PayloadChunk,
} from './chunks';
import { checkAbort, DecodeFailure, isCodecName, unbase64, type PayloadEnvelope } from './protocol';

export interface ReassembleOptions {
  readonly maxEncodedBytes?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
}

export type ReassembleResult =
  | { status: 'ok'; groupId: string; envelope: PayloadEnvelope }
  | { status: 'incomplete'; groupId?: string; missing: number[]; evidence: unknown }
  | { status: 'conflict' | 'corrupt' | 'resource-limit' | 'unsupported-version' | 'aborted'; evidence: unknown };

// Read each external field once. Never sort, edit or retain caller-owned objects.
function readChunk(input: unknown, rawLimit: number, binaryLimit: number): PayloadChunk | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new DecodeFailure('corrupt');
  const { kind, groupId, index, total, codec, rawBytes, encodedBytes, crc32, data } = input as PayloadChunk;
  if (typeof kind !== 'string') throw new DecodeFailure('corrupt');
  if (kind !== 'chunk-v1') return undefined;
  if (!validGroup(groupId) || !isCodecName(codec) || !positive(index) || !positive(total) || index > total
      || !positive(rawBytes) || !positive(encodedBytes) || typeof crc32 !== 'string' || !/^[0-9a-f]{8}$/.test(crc32)
      || typeof data !== 'string' || !data.length || data.length % 4) throw new DecodeFailure('corrupt');
  if (total > MAX_PARTS || encodedBytes > binaryLimit || rawBytes > rawLimit) throw new DecodeFailure('resource-limit');
  if (data.length > Math.ceil(encodedBytes / 3) * 4 || total > Math.ceil(encodedBytes / 3)
      || (index < total && data.includes('='))) throw new DecodeFailure('corrupt');
  return { kind, groupId, index, total, codec, rawBytes, encodedBytes, crc32, data };
}

/** Accept out-of-order parts and exact duplicates. No shared mutable collector. */
export function reassemblePayload(input: unknown, options: ReassembleOptions = {}): ReassembleResult {
  const evidence = input;
  try {
    const { signal, maxBytes = 16 * 1024 ** 2, maxEncodedBytes = MAX_ENCODED } = options;
    checkAbort(signal);
    if (!positive(maxBytes) || !positive(maxEncodedBytes)) throw new DecodeFailure('resource-limit');
    if (!Array.isArray(input)) throw new DecodeFailure('corrupt');
    const length = input.length;
    if (length > MAX_PARTS * 4) throw new DecodeFailure('resource-limit');
    const parts = new Map<number, string>();
    let header: PayloadChunk | undefined;
    let chars = 0, inspected = 0, width = 0;
    for (let i = 0; i < length; i++) {
      checkAbort(signal);
      const part = readChunk(input[i], maxBytes, maxEncodedBytes);
      if (!part) return { status: 'unsupported-version', evidence };
      header ??= part;
      if (part.groupId !== header.groupId || part.total !== header.total || part.codec !== header.codec
          || part.rawBytes !== header.rawBytes || part.encodedBytes !== header.encodedBytes
          || part.crc32 !== header.crc32) return { status: 'conflict', evidence };
      const { index, data } = part;
      inspected += data.length;
      if (inspected > 4 * Math.ceil(maxEncodedBytes / 3) * 4) throw new DecodeFailure('resource-limit');
      if (parts.has(index)) {
        if (parts.get(index) !== data) return { status: 'conflict', evidence };
        continue;
      }
      if (index < part.total) {
        width ||= data.length;
        if (data.length !== width || Math.ceil(part.encodedBytes / 3) * 4 > width * part.total
            || Math.ceil(part.encodedBytes / 3) * 4 <= width * (part.total - 1)) {
          throw new DecodeFailure('corrupt');
        }
      }
      chars += data.length;
      if (chars > Math.ceil(part.encodedBytes / 3) * 4) throw new DecodeFailure('corrupt');
      // Reject non-canonical fragments even when their siblings have not arrived.
      unbase64(data, part.encodedBytes);
      parts.set(index, data);
    }
    if (!header) return { status: 'incomplete', missing: [], evidence };
    const { groupId, total, rawBytes, encodedBytes, codec, crc32 } = header;
    const missing: number[] = [], ordered: string[] = [];
    for (let i = 1; i <= total; i++) {
      const data = parts.get(i);
      if (data === undefined) missing.push(i);
      else ordered.push(data);
    }
    if (missing.length) return { status: 'incomplete', groupId, missing, evidence };
    checkAbort(signal);
    const data = ordered.join('');
    const bytes = unbase64(data, encodedBytes);
    if (bytes.length !== encodedBytes || checksum(bytes) !== crc32) throw new DecodeFailure('corrupt');
    return { status: 'ok', groupId, envelope: { v: 1, codec, rawBytes, data } };
  } catch (error) {
    const status = error instanceof DecodeFailure ? error.status : error instanceof RangeError ? 'resource-limit' : 'corrupt';
    return { status, evidence };
  }
}
