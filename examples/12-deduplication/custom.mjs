// Run from a built checkout. The adapter and upload callback use memory only.
import assert from 'node:assert/strict';
import { createNoopAdapter, initAemeath, resetAemeath } from 'aemeath-js';

const sent = [];
const delivered = [];
const logger = initAemeath({
  platform: createNoopAdapter(),
  enableConsole: false,
  errorCapture: false,
  browserApiErrors: false,
  network: { enabled: false },
  cache: { enabled: false },
  offlinePersistence: false,
  deduplication: {
    strategy: 'custom',
    levels: ['track'],
    getKey(log) {
      const series = log.context?.series;
      return typeof series === 'string' ? series : undefined;
    },
  },
  upload: async log => {
    sent.push(log);
    return { success: true };
  },
});

try {
  logger.on('delivery:receipt', receipt => {
    if (receipt.state === 'delivered') delivered.push(receipt);
  });
  const upload = logger.getPluginInstance('upload');
  for (const context of [
    { series: 'demo', value: 42 },
    { series: 'demo', value: 42 }, // Same pending sample.
    { series: 'demo', value: 43 }, // Same key, different value.
    { value: 44 },                // Missing key.
  ]) {
    logger.track('metric.sample', { context });
  }
  await upload.flush();

  assert.deepEqual(sent.map(log => log.context.value).sort(), [42, 43, 44]);
  assert.equal(new Set(delivered.map(r => r.logId)).size, 4);
  const first = sent.find(log => log.context.value === 42);
  assert.equal(delivered.filter(r => r.ownerLogId === first.logId).length, 2);
  const stats = upload.getDeduplicationStats();
  assert.deepEqual(stats, { shared: 1, conflicts: 1, fallbacks: 1 });
  console.log('custom', JSON.stringify({ uploads: sent.length, receipts: delivered.length, ...stats }));
} finally {
  resetAemeath();
}
