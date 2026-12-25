import type { UploadCallback, UploadPayload, UploadResult } from '../plugins/UploadPlugin';
import { validId } from './link';

export interface EventBatch {
  version: 1;
  batchId: string;
  events: readonly UploadPayload[];
}

export interface EventResponse {
  status: number;
  retryAfterMs?: number;
  body?: unknown;
}

function delayMs(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : -1;
}

function retry(response?: unknown, item?: unknown): UploadResult {
  const delay = Math.max(delayMs(response), delayMs(item));
  return delay >= 0
    ? { success: false, shouldRetry: true, retryReason: 'rate-limit', retryAfterMs: delay }
    : { success: false, shouldRetry: true, retryReason: 'unknown' };
}

// Treat acknowledgements as decoded wire data. Never infer success from a
// prototype or run a getter supplied by a transport adapter.
type Lifetime = { post?: (batch: EventBatch) => Promise<EventResponse> };
// Keep the application callback out of the suspended async frame. Use a bare
// call to preserve the receiver contract of eventTransport.
function dispatch({ post }: Lifetime, batch: EventBatch) {
  return post?.(batch);
}
function descriptor(source: unknown, key: string, lifetime: Lifetime) {
  if (!lifetime.post || !source || typeof source !== 'object') return;
  const prop = Object.getOwnPropertyDescriptor(source, key);
  return !lifetime.post ? undefined : prop;
}

// Optional fields must still conform to receipts-v1 when supplied. A malformed
// terminal answer must neither confirm the item nor discard it as rejected.
interface Receipt {
  status: unknown;
  durable?: boolean;
  sameContent?: boolean;
  completedGroup?: string;
  retryAfterMs?: number;
}

function readReceipt(item: unknown, logId: string, lifetime: Lifetime): Receipt | undefined {
  if (!item || typeof item !== 'object' || Array.isArray(item) ||
      descriptor(item, 'logId', lifetime)?.value !== logId) return;
  const receipt: Receipt = Object.create(null);
  for (const key of ['durable', 'sameContent', 'completedGroup', 'retryAfterMs'] as const) {
    const prop = descriptor(item, key, lifetime);
    if (!lifetime.post) return;
    if (!prop) continue;
    if (!Object.prototype.hasOwnProperty.call(prop, 'value')) return;
    const value: unknown = prop.value;
    if (key === 'completedGroup') {
      if (!validId(value)) return;
      receipt.completedGroup = value;
    } else if (key === 'retryAfterMs') {
      const delay = delayMs(value);
      if (delay < 0) return;
      receipt.retryAfterMs = delay;
    } else {
      if (typeof value !== 'boolean') return;
      receipt[key] = value;
    }
  }
  receipt.status = descriptor(item, 'status', lifetime)?.value;
  return lifetime.post ? receipt : undefined;
}

// Only use the validated values. A second lookup could return a different
// durability flag, group identity or retry delay.
function decide(receipt: Receipt, finalGroup: string | undefined, wait: unknown): UploadResult {
  const { completedGroup, status, durable, sameContent, retryAfterMs } = receipt;
  if (completedGroup !== undefined && completedGroup !== finalGroup) return retry(wait);
  if (status === 'rejected' || status === 'conflict') {
    return { success: false, shouldRetry: false, retryReason: 'payload', error: status };
  }
  if (completedGroup !== finalGroup || durable !== true ||
      (status !== 'accepted' && !(status === 'duplicate' && sameContent === true))) {
    return retry(wait, retryAfterMs);
  }
  return finalGroup ? { success: true, completedGroup: finalGroup } : { success: true };
}

/** One physical attempt, never a retry loop. UploadPlugin owns the retry budget. */
export function eventTransport(post: (batch: EventBatch) => Promise<EventResponse>): UploadCallback {
  return createTransport({ post });
}

// Diagnostic stop can race the response or run inside an adapter's descriptor trap.
// Clearing the adapter makes pending and future reads inert.
export function createTransport(lifetime: Lifetime): UploadCallback {
  const field = (source: unknown, key: string): unknown => descriptor(source, key, lifetime)?.value;
  return async log => {
    let wait: unknown;
    try {
      const { requestId: batchId, logId } = log;
      if (!validId(batchId) || !validId(logId)) {
        return { success: false, shouldRetry: false, retryReason: 'payload', error: 'Missing delivery identity' };
      }
      let finalGroup: string | undefined;
      if (log.payloadMode === 'chunk-v1') {
        const part = log.context?.$ap as { kind: string; index: number; total: number; groupId: string } | undefined;
        const { kind, index, total, groupId } = part ?? {};
        if (kind !== 'chunk-v1' || typeof index !== 'number' || typeof total !== 'number' ||
            !Number.isSafeInteger(index) || !Number.isSafeInteger(total) || index < 1 || index > total ||
            !validId(groupId) || logId !== groupId + '-' + index) {
          return { success: false, shouldRetry: false, retryReason: 'payload', error: 'Invalid group identity' };
        }
        if (index === total) finalGroup = groupId;
      }
      const reply = await dispatch(lifetime, { version: 1, batchId, events: [log] });
      if (!lifetime.post || Array.isArray(reply)) return retry();
      const code = field(reply, 'status');
      if (typeof code !== 'number' || !Number.isInteger(code) || code < 100 || code > 599) return retry();
      // A response-wide delay survives an incomplete or unrelated item receipt.
      wait = field(reply, 'retryAfterMs');
      if (code < 200 || code >= 300) return retry(wait);
      const body = field(reply, 'body');
      if (Array.isArray(body)) return retry(wait);
      const results = field(body, 'results');
      if (field(body, 'version') !== 1 || field(body, 'batchId') !== batchId ||
          !Array.isArray(results) || field(results, 'length') !== 1) return retry(wait);
      const receipt = readReceipt(field(results, '0'), logId, lifetime);
      return receipt ? decide(receipt, finalGroup, wait) : retry(wait);
    } catch { return retry(wait); }
  };
}
