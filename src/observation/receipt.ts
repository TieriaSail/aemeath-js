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
function validReceiptFields(item: object, lifetime: Lifetime): boolean {
  for (const key of ['durable', 'sameContent', 'completedGroup', 'retryAfterMs']) {
    const prop = descriptor(item, key, lifetime);
    if (!lifetime.post) return false;
    if (!prop) continue;
    if (!('value' in prop)) return false;
    const value = prop.value;
    if (key === 'completedGroup') {
      if (!validId(value)) return false;
    } else if (key === 'retryAfterMs') {
      if (!Number.isSafeInteger(value) || value < 0) return false;
    } else if (typeof value !== 'boolean') return false;
  }
  return true;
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
        if (!part || part.kind !== 'chunk-v1' || !Number.isSafeInteger(part.index) ||
            !Number.isSafeInteger(part.total) || part.index < 1 || part.index > part.total ||
            !validId(part.groupId) || logId !== part.groupId + '-' + part.index) {
          return { success: false, shouldRetry: false, retryReason: 'payload', error: 'Invalid group identity' };
        }
        if (part.index === part.total) finalGroup = part.groupId;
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
      const receipt = field(results, '0');
      if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) ||
          field(receipt, 'logId') !== logId || !validReceiptFields(receipt, lifetime)) return retry(wait);
      const group = field(receipt, 'completedGroup');
      if (group !== undefined && group !== finalGroup) return retry(wait);
      const status = field(receipt, 'status');
      if (status === 'rejected' || status === 'conflict') {
        return { success: false, shouldRetry: false, retryReason: 'payload', error: status };
      }
      if (group !== finalGroup || field(receipt, 'durable') !== true || (status !== 'accepted' &&
          !(status === 'duplicate' && field(receipt, 'sameContent') === true))) {
        return retry(wait, field(receipt, 'retryAfterMs'));
      }
      if (!finalGroup) return { success: true };
      return { success: true, completedGroup: finalGroup };
    } catch { return retry(wait); }
  };
}
