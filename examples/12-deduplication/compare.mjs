// From a built checkout, run: node examples/12-deduplication/compare.mjs
// Each run has an isolated adapter. The upload callback only records in memory.
import assert from 'node:assert/strict';
import {
  AemeathLogger, DeduplicationPlugin, SafeGuardPlugin, UploadPlugin, createNoopAdapter,
} from 'aemeath-js';

async function compare(strategy) {
  const logger = new AemeathLogger({ platform: createNoopAdapter(), enableConsole: false });
  const received = [];
  const upload = new UploadPlugin({
    localPersistence: false,
    cache: { enabled: false },
    onUpload: async log => {
      received.push(log);
      return { success: true };
    },
  });
  try {
    if (strategy === 'logId') {
      logger.use(new DeduplicationPlugin({ strategy, levels: ['track'] }));
    }
    logger.use(new SafeGuardPlugin());
    logger.use(upload);
    for (const sequence of [1, 2]) {
      const context = { series: 'demo', sequence };
      logger.track('metric.sample', { context });
      logger.info('diagnostic', { context });
    }
    await upload.flush();
    const parts = level => received.filter(log => log.level === level).map(log => log.context.sequence);
    assert.deepEqual(parts('track'), strategy === 'logId' ? [1, 2] : [1]);
    assert.deepEqual(parts('info'), [1]);
    assert.ok(received.every(log => log.logId));
    assert.equal(new Set(received.map(log => log.logId)).size, received.length);
    console.log(strategy, JSON.stringify({ track: parts('track'), info: parts('info') }));
  } finally {
    logger.destroy();
  }
}

await compare('default');
await compare('logId');
