// In-memory sender and receiver. No network, credentials or persistent data.
import assert from 'node:assert/strict';
import { createNoopAdapter, initAemeath, resetAemeath } from 'aemeath-js';
import { decodePayload, decodePayloadChunks, gzipJson } from 'aemeath-js/payload-codec';

const maxBytes = 1200;
const levels = ['track'];
const input = { series: 'demo', values: Array.from({ length: 3000 }, (_, i) => (i * 137) % 997) };
const pending = new Map();
const confirmed = new Map();
const sizes = [];
const delivered = [];

async function receive(log) {
  const bytes = new TextEncoder().encode(JSON.stringify(log)).byteLength;
  sizes.push(bytes);
  if (bytes > maxBytes) return { success: false, retryReason: 'payload' };
  if (log.payloadMode === 'whole-v1') {
    const result = await decodePayload(log.context.$ap);
    if (result.status !== 'ok') return { success: false, shouldRetry: false };
    confirmed.set(log.logId, result.value);
    return { success: true };
  }
  if (log.payloadMode !== 'chunk-v1') return { success: false, shouldRetry: false };

  const part = log.context.$ap;
  const id = part.groupId;
  // A real receiver scopes IDs by authenticated sender, expires incomplete
  // groups, and commits the group and its final acknowledgment atomically.
  if (confirmed.has(id)) return { success: true, completedGroup: id };
  const group = pending.get(id) ?? [];
  group.push(part);
  pending.set(id, group);
  const result = await decodePayloadChunks(group);
  if (result.status === 'incomplete') {
    return part.index === part.total ? { success: false, retryReason: 'server' } : { success: true };
  }
  if (result.status !== 'ok') return { success: false, shouldRetry: false };
  confirmed.set(result.groupId, result.value);
  pending.delete(result.groupId);
  return { success: true, completedGroup: result.groupId };
}

const logger = initAemeath({
  platform: createNoopAdapter(), enableConsole: false, errorCapture: false,
  browserApiErrors: false, network: { enabled: false },
  offlinePersistence: false, cache: { enabled: false },
  deduplication: { strategy: 'logId', levels },
  payloadCodec: { codec: gzipJson(), levels, split: { maxBytes, maxParts: 32 } },
  upload: receive,
});
try {
  logger.on('delivery:delivered', ({ log }) => delivered.push(log.logId));
  logger.track('metric.sample', { context: input });
  await logger.getPluginInstance('upload').flush();
  assert.ok(sizes.length > 1 && sizes.every(size => size <= maxBytes));
  assert.equal(delivered.length, 1);
  assert.equal(confirmed.size, 1);
  assert.equal(pending.size, 0);
  assert.deepEqual(confirmed.get(delivered[0]), input);
  console.log({ requests: sizes.length, largestRequestBytes: Math.max(...sizes), confirmed: confirmed.size });
} finally {
  resetAemeath();
}
