// Run after npm run build. No network, storage or external credentials.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createNoopAdapter, initAemeath, resetAemeath } from 'aemeath-js';
import { decodePayload, gzipJson } from 'aemeath-js/payload-codec';

const levels = ['track', 'info'];
const codec = gzipJson({ level: 1 });
const delivered = [];
const encodeMs = [];
const queued = new Set();
const confirmed = new Set();
const drops = [];
const logger = initAemeath({
  platform: createNoopAdapter(), enableConsole: false, errorCapture: false, browserApiErrors: false,
  network: { enabled: false }, offlinePersistence: false, cache: { enabled: false },
  deduplication: { strategy: 'logId', levels },
  payloadSanitize: { maxBytes: false },
  payloadCodec: {
    levels, split: false, keepContextKeys: ['sampleId'],
    codec: {
      ...codec,
      encode(bytes) {
        const start = performance.now();
        const data = codec.encode(bytes);
        encodeMs.push(performance.now() - start);
        return data;
      },
    },
  },
  beforeSend(entry) {
    if (entry.message === 'filtered') return null;
    delete entry.context.token;
    return entry;
  },
  onDrop: (_log, details) => drops.push(details.reason),
  upload: async log => {
    // Measure exactly the request representation used by this example.
    const request = JSON.stringify({ logs: [log] });
    delivered.push({ log, requestBytes: Buffer.byteLength(request) });
    return { success: true };
  },
});

// Admission can be synchronous. Only the upload callback can confirm delivery.
logger.on('delivery:queued', ({ log }) => queued.add(log.logId));
logger.on('delivery:delivered', ({ log }) => confirmed.add(log.logId));

try {
  const text = '多语言🙂'.repeat(10000);
  logger.track('filtered', { context: { text } });
  for (const sampleId of ['A', 'B']) {
    logger.track('same title', { context: { sampleId, text, token: 'remove-me' } });
  }
  assert.equal(queued.size, 2);
  assert.equal(confirmed.size, 0);
  await logger.getPluginInstance('upload').flush();
  assert.deepEqual(confirmed, queued);
  assert.equal(encodeMs.length, 2);
  assert.deepEqual(delivered.map(({ log }) => log.context.sampleId), ['A', 'B']);
  assert.equal(new Set(delivered.map(({ log }) => log.logId)).size, 2);
  assert.deepEqual(drops, []);
  for (const { log, requestBytes } of delivered) {
    const { sampleId, $ap } = log.context;
    assert.deepEqual(await decodePayload($ap), { status: 'ok', value: { sampleId, text } });
    console.log({ sampleId, rawBytes: $ap.rawBytes, envelopeBytes: Buffer.byteLength(JSON.stringify($ap)), requestBytes });
  }
  console.log({ gzipMs: encodeMs, processPeakRssKiB: process.resourceUsage().maxRSS, drops, delivered: delivered.length });
} finally { resetAemeath(); }
