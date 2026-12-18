import type { UploadCallback, UploadPayload, UploadResult } from '../plugins/UploadPlugin';
import type { LogEntry } from '../types';
import { getSdkSplitId } from '../utils/splitIdentity';
import { generateId } from '../utils/generateId';
import { jsonBytes } from '../utils/payloadSanitize';
import { snapshotUploadResult } from '../utils/uploadCallback';
import {
  checksum, chunkAt, inspectEncoded, MAX_PARTS, planChunks, positive, validGroup,
  type ChunkPlan, type PayloadChunk, type PayloadSplitOptions,
} from './chunks';
import type { PayloadEnvelope } from './protocol';

interface PlannedEnvelope extends PayloadEnvelope {
  readonly plan: ChunkPlan & { readonly planCrc32: string };
}

// Protect persisted cut positions independently of the compressed byte CRC.
// Only validated ASCII metadata participates. This is not authentication.
function planChecksum(body: PayloadEnvelope, plan: ChunkPlan): string {
  const fields = [1, body.codec, body.rawBytes, plan.maxBytes, plan.chars, plan.total, plan.encodedBytes, plan.crc32];
  return checksum(Uint8Array.from(fields.join('|'), c => c.charCodeAt(0)));
}

function request(header: UploadPayload, part: PayloadChunk): UploadPayload {
  return {
    ...header, logId: part.groupId + '-' + part.index, payloadMode: 'chunk-v1',
    context: { ...header.context, $ap: part },
  };
}

// Reserve space for fields that appear or grow on retry, offline replay and
// coordinated recovery. The width must not depend on which attempt succeeds.
export function planUpload(
  entry: LogEntry, envelope: PayloadEnvelope, limits: Required<PayloadSplitOptions>,
): LogEntry {
  const tags = { ...entry.tags };
  const max = Number.MAX_SAFE_INTEGER;
  tags.uploadedAt = max;
  if (jsonBytes(tags.droppedSinceLastReport) < jsonBytes(max)) tags.droppedSinceLastReport = max;
  if (jsonBytes(tags.offlineReplay) < jsonBytes(true)) tags.offlineReplay = true;
  const reserved: UploadPayload = {
    ...entry, requestId: '0'.repeat(36), tags, deliveryAttempt: max,
  };
  if (jsonBytes(reserved) <= limits.maxBytes) return entry;
  if (getSdkSplitId(entry) !== undefined) throw new Error('Cannot nest SDK split groups');
  const plan = planChunks(envelope, entry.logId, limits, part => jsonBytes(request(reserved, part)));
  const stored: PlannedEnvelope = Object.freeze({
    ...envelope, plan: Object.freeze({ ...plan, planCrc32: planChecksum(envelope, plan) }),
  });
  return Object.freeze({
    ...entry, payloadMode: 'chunked-v1',
    context: Object.freeze({ ...entry.context, $ap: stored }),
  });
}

function prepareAttempt(log: UploadPayload) {
  // Storage is mutable. Snapshot once and check the complete plan before
  // invoking any callback. Never turn a damaged group into a whole upload.
  const envelope = log.context?.$ap as PlannedEnvelope;
  const { v, codec, rawBytes, data, plan: stored } = envelope;
  const { maxBytes, chars, total, encodedBytes, crc32 } = stored;
  const plan = { maxBytes, chars, total, encodedBytes, crc32 };
  const body = { v, codec, rawBytes, data };
  const id = log.logId;
  if (!validGroup(id) || !positive(maxBytes) || !positive(chars) || chars % 4
      || !positive(total) || total > MAX_PARTS || Math.ceil(data.length / chars) !== total) {
    throw new Error('Invalid chunk plan');
  }
  const actual = inspectEncoded(body);
  if (actual.encodedBytes !== encodedBytes || actual.crc32 !== crc32
      || planChecksum(body, plan) !== stored.planCrc32) throw new Error('Invalid chunk data');
  const header = JSON.stringify({ ...log, context: { ...log.context, $ap: undefined } });
  // A callback can mutate its entire argument. Each part gets its own copy.
  const build = (index: number): UploadPayload => {
    const copy: UploadPayload = JSON.parse(header);
    if (index > 1) copy.requestId = generateId();
    const result = request(copy, chunkAt(body, id, plan, index));
    if (jsonBytes(result) > maxBytes) throw new Error('Chunk exceeds its byte budget');
    return result;
  };
  return { build, id, total };
}

function confirmed(response: UploadResult, id: string): boolean {
  try {
    return Object.prototype.hasOwnProperty.call(response, 'completedGroup') && response.completedGroup === id;
  } catch { return false; }
}

const invalid: UploadResult = { success: false, retryReason: 'payload', shouldRetry: false, error: 'Invalid chunk plan or byte budget' };

/** One retry owner, timeout and terminal result for the entire group. */
export async function uploadChunks(
  log: UploadPayload, send: UploadCallback, active: () => boolean,
): Promise<UploadResult> {
  let attempt: ReturnType<typeof prepareAttempt>;
  try { attempt = prepareAttempt(log); }
  catch { return invalid; }
  for (let index = 1; index <= attempt.total; index++) {
    let part: UploadPayload;
    try { part = attempt.build(index); }
    catch { return invalid; }
    if (!active()) return { success: false, retryReason: 'cancelled' };
    const response = await send(part);
    const result = snapshotUploadResult(response);
    if (!result.success) return result;
    if (index === attempt.total && !confirmed(response, attempt.id)) {
      return { success: false, shouldRetry: false, error: 'Missing or mismatched chunk group confirmation' };
    }
  }
  return { success: true };
}
