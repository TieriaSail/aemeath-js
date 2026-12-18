// Test the same extracted npm candidate as the host gate. No network or browsers.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const candidate = new URL('../.release-candidate/package/', import.meta.url);
const requirePacked = createRequire(new URL('package.json', candidate));
const esm = await import(new URL('dist/index.js', candidate));
const cjs = requirePacked('aemeath-js');
const mini = requirePacked('./dist-miniprogram/index.js');
const { createNoopAdapter } = requirePacked('aemeath-js/platform/noop');
const { DeduplicationPlugin } = requirePacked('aemeath-js/plugins/DeduplicationPlugin');
assert.equal(typeof DeduplicationPlugin, 'function');
assert.ok(requirePacked.resolve('aemeath-js').startsWith(fileURLToPath(candidate)));

const policy = { strategy: 'logId', levels: ['track', 'info'] };
async function check(format, sdk, enabled) {
  const received = [];
  const logger = (sdk.initAemeath ?? sdk.init)({
    platform: createNoopAdapter(),
    errorCapture: false, browserApiErrors: false, enableConsole: false,
    offlinePersistence: false, network: { enabled: false },
    deduplication: enabled ? policy : undefined,
    upload: async log => { received.push(log); return { success: true }; },
  });
  try {
    assert.equal(typeof sdk.DeduplicationPlugin, 'function');
    assert.equal(logger.hasPlugin('deduplication'), enabled);
    const queue = logger.getPluginInstance('upload');
    const admitted = [];
    logger.on('upload:enqueued', ({ log }) => admitted.push(log.logId));
    for (const sequence of [1, 2]) logger.track('same', { context: { sequence } });
    assert.equal(new Set(admitted).size, 2);
    await queue.flush();
    assert.deepEqual(received.map(log => log.context.sequence), enabled ? [1, 2] : [1]);
    assert.deepEqual(received.map(log => log.logId), admitted.slice(0, enabled ? 2 : 1));
  } finally {
    (sdk.resetAemeath ?? sdk.destroy)();
  }
  console.log(`${format}: ${enabled ? 'logId' : 'default content'} admission and upload passed`);
}

async function checkCustom(format, sdk) {
  const calls = [], delivered = [], sent = [], decisions = [];
  const logger = (sdk.initAemeath ?? sdk.init)({
    platform: createNoopAdapter(), errorCapture: false, browserApiErrors: false, enableConsole: false,
    network: { enabled: false }, offlinePersistence: false, cache: { enabled: false },
    deduplication: { strategy: 'custom', levels: ['track'], getKey: log => {
      if (!Object.isFrozen(log.context)) throw new Error('Selector input was mutable');
      return log.context.valid ? 'test-only-key' : undefined;
    } },
    upload: async log => { sent.push(log); return { success: true }; },
  });
  try {
    const upload = logger.getPluginInstance('upload');
    logger.on('log', log => calls.push(log.logId));
    logger.on('delivery:receipt', event => { if (event.state === 'delivered') delivered.push(event); });
    logger.on('deduplication:decision', event => decisions.push(event));
    for (const n of [1, 1, 2, 0]) logger.track('sample', { context: { n, valid: n !== 0 } });
    assert.equal(delivered.length, 0);
    assert.deepEqual(decisions.map(d => d.decision), ['shared', 'conflict', 'fallback']);
    await upload.flush();
    assert.deepEqual(sent.map(l => l.logId), [calls[0], calls[2], calls[3]]);
    assert.deepEqual(delivered.map(r => r.logId), calls);
    assert.deepEqual(delivered.map(r => r.ownerLogId), [calls[0], calls[0], calls[2], calls[3]]);
    assert.deepEqual({ ...upload.getDeduplicationStats() }, { shared: 1, conflicts: 1, fallbacks: 1 });
    assert.ok(!JSON.stringify({ decisions, delivered, sent }).includes('test-only-key'));
    assert.equal(logger.getDeliveryStatus().totalPending, 0);
    console.log(format + ' custom: 4 calls, 3 uploads, 4 receipts');
  } finally { (sdk.resetAemeath ?? sdk.destroy)(); }
}

async function checkSubmissions(format, sdk, Plugin = sdk.SubmissionPlugin) {
  const sent = [], groups = [];
  const logger = (sdk.initAemeath ?? sdk.init)({
    platform: createNoopAdapter(), errorCapture: false, browserApiErrors: false, enableConsole: false,
    network: { enabled: false }, offlinePersistence: false, cache: { enabled: false },
    deduplication: { strategy: 'custom', levels: ['track'], getKey: () => 'sample' },
    beforeSend: log => {
      if (log.message === 'unreadable') throw new Error('filter failed');
      return log.message === 'skip' ? null : log;
    },
    upload: async log => { sent.push(log); return { success: true }; },
  });
  try {
    assert.equal(logger.hasPlugin('submission'), false);
    const plugin = new Plugin({ timeoutMs: 5000 });
    logger.use(plugin);
    logger.on('delivery:group', group => { if (group.state === 'delivered') groups.push(group); });
    // The legacy IIFE only installs beforeSend with payloadCodec. Exercise
    // its built-in level filter without silently enabling a new hook.
    const skipped = plugin.submit(format === 'iife' ? 'debug' : 'track', 'skip');
    assert.equal((await skipped.done).state, 'filtered');
    assert.equal(skipped.getSnapshot().reason, format === 'iife' ? 'level-filter' : 'before-send');
    if (format !== 'iife') {
      const blocked = plugin.submit('track', 'unreadable').getSnapshot();
      assert.equal(blocked.state, 'rejected');
      assert.equal(blocked.reason, 'pipeline-failed');
    }
    const tickets = Array.from({ length: 10 }, () => plugin.submit('track', 'sample'));
    assert.equal(new Set(tickets.map(ticket => ticket.id)).size, 10);
    assert.equal(tickets[0].getSnapshot().state, 'accepted');
    assert.equal(tickets[1].getSnapshot().state, 'merged');
    assert.equal(tickets[0].getSnapshot().count, 10);
    await logger.getPluginInstance('upload').flush();
    assert.equal(sent.length, 1);
    for (const ticket of tickets) {
      const result = await ticket.done;
      assert.equal(result.stage, 'delivered');
      assert.equal(result.ownerLogId, sent[0].logId);
      assert.equal(result.mergedCount, 9);
    }
    assert.equal(groups.length, 1);
    assert.equal(groups[0].count, 10);
    assert.ok(!('count' in sent[0]) && !('mergedCount' in sent[0]) && !('sharedIds' in sent[0]));
    console.log(format + ' submission tickets passed with one owner and nine aliases');
  } finally { (sdk.resetAemeath ?? sdk.destroy)(); }
}

const dom = new JSDOM('', { url: 'https://aemeath-release.test/', runScripts: 'outside-only' });
try {
  dom.window.eval(readFileSync(new URL('dist/aemeath-js.global.js', candidate), 'utf8'));
  for (const [format, sdk] of Object.entries({ esm, cjs, mini, iife: dom.window.AemeathJs })) {
    await check(format, sdk, false);
    await check(format, sdk, true);
    await checkCustom(format, sdk);
    await checkSubmissions(format, sdk);
  }
} finally {
  dom.window.close();
}

await checkSubmissions('mixed', esm, requirePacked('aemeath-js/plugins/SubmissionPlugin').SubmissionPlugin);

// Late installation must not read a lazy privacy hook twice, including on
// mini program builds or when the filter rejects a new-format submission.
const { gzipJson } = requirePacked('aemeath-js/payload-codec');
for (const [format, sdk] of Object.entries({ esm, cjs, mini })) {
  const options = {
    platform: createNoopAdapter(), errorCapture: false, browserApiErrors: false,
    enableConsole: false, network: { enabled: false }, offlinePersistence: false,
  };
  const host = sdk.initAemeath(options);
  try {
    let reads = 0;
    const entries = [];
    host.on('log', log => entries.push(log));
    sdk.initAemeath({
      platform: options.platform,
      payloadCodec: { levels: ['track'], codec: gzipJson() },
      get beforeSend() { return ++reads === 1 ? () => null : undefined; },
      upload: async () => ({ success: true }),
    });
    const plugin = new sdk.SubmissionPlugin();
    host.use(plugin);
    const ticket = plugin.submit('track', 'sample');
    assert.equal(reads, 1);
    assert.equal(ticket.getSnapshot().state, 'filtered');
    assert.equal(entries.length, 0);
    console.log(format + ' late redaction and codec installation passed');
  } finally { sdk.resetAemeath(); }
}

// Independent ESM and CJS copies must agree on the logger-scoped capability.
const logger = new esm.AemeathLogger({ platform: createNoopAdapter(), enableConsole: false });
try {
  const ids = new Set();
  const queue = new esm.UploadPlugin({
    localPersistence: false, queue: { concurrency: 2 },
    onUpload: async log => { ids.add(log.logId); return { success: true }; },
  });
  logger.use(new DeduplicationPlugin(policy));
  logger.use(new esm.SafeGuardPlugin({ rateLimit: 1 }));
  logger.use(queue);
  for (let sequence = 1; sequence <= 11; sequence++) logger.track('same', { context: { sequence } });
  await queue.flush();
  assert.equal(ids.size, 11);
  console.log('Mixed CJS policy and ESM SafeGuard/Upload preserved 11 independent samples');
} finally {
  logger.destroy();
}
