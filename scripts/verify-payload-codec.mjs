// Validate the archive, including independent readers and mixed ESM/CJS plugins.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { gunzipSync } from 'node:zlib';
import { JSDOM } from 'jsdom';

const root = new URL('../.release-candidate/package/', import.meta.url);
const packed = createRequire(new URL('package.json', root));
const file = name => readFileSync(new URL(name, root), 'utf8');
const fixture = JSON.parse(file('docs/fixtures/whole-v1.json'));
const cjsCodec = packed('aemeath-js/payload-codec');
const esmCodec = await import(new URL('dist/payload-codec.js', root));
for (const api of [cjsCodec, esmCodec]) {
  assert.deepEqual(await api.decodePayload(fixture.valid), { status: 'ok', value: fixture.value });
  assert.equal((await api.decodePayload(fixture.corrupt)).status, 'corrupt');
  assert.equal((await api.decodePayload(fixture.unknownVersion)).status, 'unsupported-version');
  const wire = api.encodePayload(fixture.value);
  assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(wire.data, 'base64')).toString()), fixture.value);
}
assert.match(file('docs/pako-LICENSE.txt'), /Vitaly Puzrin/);
assert.ok(!Object.keys(packed.cache).some(name => name.includes('/.release-candidate/package/dist/core/Logger')));
const esm = await import(new URL('dist/index.js', root));
const cjs = packed('aemeath-js');
const mini = packed('./dist-miniprogram/index.js');
const { PayloadCodecPlugin } = packed('aemeath-js/plugins/PayloadCodecPlugin');
assert.equal(PayloadCodecPlugin, cjs.PayloadCodecPlugin);
const levels = ['info', 'track'];
const content = '完整正文🙂'.repeat(9000);
const image = 'data:image/png;base64,' + 'a'.repeat(1024);

function checkUpgrade(sdk) {
  const init = sdk.initAemeath ?? sdk.init;
  const optional = {
    payloadCodec: { levels, codec: cjsCodec.gzipJson() },
    deduplication: { strategy: 'logId', levels },
  };
  const legacy = Object.assign(Object.create(optional), {
    platform: esm.createNoopAdapter(), enableConsole: false, errorCapture: false,
    browserApiErrors: false, network: { enabled: false }, offlinePersistence: false,
    upload: async () => ({ success: true }),
  });
  try {
    const logger = init(legacy);
    const sanitizer = logger.getPluginInstance('payload-sanitize');
    assert.ok(sanitizer && !sanitizer.isCleanOnly());
    assert.equal(logger.hasPlugin('payload-codec'), false);
    assert.equal(logger.hasPlugin('deduplication'), false);
    assert.equal(init(optional), logger);
    assert.equal(logger.getPluginInstance('payload-sanitize'), sanitizer);
    assert.equal(logger.hasPlugin('payload-codec'), false);
    assert.equal(logger.hasPlugin('deduplication'), false);
  } finally {
    (sdk.resetAemeath ?? sdk.destroy)();
  }
}

async function check(sdk) {
  const sent = [];
  const codec = cjsCodec.gzipJson();
  let encodes = 0, hooks = 0;
  const logger = (sdk.initAemeath ?? sdk.init)({
    platform: esm.createNoopAdapter(),
    errorCapture: false, browserApiErrors: false, enableConsole: false,
    network: { enabled: false }, offlinePersistence: false,
    payloadSanitize: { maxBytes: false },
    deduplication: { strategy: 'logId', levels },
    payloadCodec: {
      levels, keepContextKeys: ['sampleId'], split: false,
      codec: { ...codec, encode(bytes) { encodes++; return codec.encode(bytes); } },
    },
    beforeSend(log) {
      hooks++;
      if (log.message === 'reject') return null;
      if (log.message === 'failed') throw new Error('private');
      delete log.context.token;
      return log;
    },
    upload: async log => { sent.push(log); return { success: true }; },
  });
  try {
    const drops = [];
    const admitted = [];
    const confirmed = [];
    logger.on('upload:drop', event => drops.push(event));
    logger.on('delivery:queued', ({ log }) => admitted.push(log.logId));
    logger.on('delivery:delivered', ({ log }) => confirmed.push(log.logId));
    for (const sampleId of ['A', 'B']) logger.track('same', { context: { content, image, sampleId, token: 'private' } });
    logger.info('reject', { context: { token: 'private' } });
    logger.info('failed', { context: { token: 'private' } });
    const deep = Array.from({ length: 16 }).reduce(value => ({ value }), 'private');
    logger.track('incomplete', { context: { deep } });
    assert.equal(admitted.length, 2);
    assert.equal(confirmed.length, 0);
    await logger.getPluginInstance('upload').flush();
    assert.deepEqual(confirmed, admitted);
    assert.equal(hooks, 5);
    assert.equal(encodes, 2);
    assert.equal(drops.length, 2);
    assert.ok(drops.every(drop => drop.reason === 'no-retry'));
    assert.equal(new Set(drops.map(drop => drop.log.logId)).size, 2);
    assert.ok(!JSON.stringify(drops).includes('private'));
    assert.equal(new Set(sent.map(log => log.logId)).size, 2);
    assert.deepEqual(sent.map(log => log.context.sampleId), ['A', 'B']);
    for (const log of sent) {
      assert.equal(log.payloadMode, 'whole-v1');
      assert.equal(log.tags.splitId, undefined);
      assert.ok(log.requestId);
      assert.deepEqual(Object.keys(log.context).sort(), ['$ap', 'sampleId']);
      const decoded = await esmCodec.decodePayload(log.context.$ap);
      assert.equal(decoded.status, 'ok');
      assert.equal(decoded.value.content, content);
      assert.equal(decoded.value.token, undefined);
      assert.match(decoded.value.image, /^\[omitted:data-url/);
    }
  } finally {
    (sdk.resetAemeath ?? sdk.destroy)();
  }
}

async function checkChunks(format, sdk) {
  const sent = [], completed = [];
  const text = '示例🙂'.repeat(480);
  const budget = 1200;
  const logger = (sdk.initAemeath ?? sdk.init)({
    platform: esm.createNoopAdapter(), errorCapture: false, browserApiErrors: false,
    enableConsole: false, network: { enabled: false }, cache: { enabled: false }, offlinePersistence: false,
    payloadCodec: { levels, codec: cjsCodec.gzipJson({ level: 0 }), split: { maxBytes: budget } },
    deduplication: { strategy: 'logId', levels },
    upload: async log => {
      sent.push(log);
      const part = log.context.$ap;
      return part.index === part.total ? { success: true, completedGroup: part.groupId } : { success: true };
    },
  });
  try {
    logger.on('delivery:delivered', ({ log }) => completed.push(log.logId));
    logger.track('metric.sample', { context: { text } });
    await logger.getPluginInstance('upload').flush();
    assert.ok(sent.length > 2 && sent.every(log => log.payloadMode === 'chunk-v1'));
    assert.ok(sent.every(log => Buffer.byteLength(JSON.stringify(log)) <= budget));
    assert.equal(new Set(sent.map(log => log.requestId)).size, sent.length);
    const parts = sent.map(log => log.context.$ap);
    assert.deepEqual(completed, [parts[0].groupId]);
    assert.ok(parts.every((p, i) => p.index === i + 1 && p.total === parts.length));
    const joined = cjsCodec.reassemblePayload(parts);
    assert.equal(joined.status, 'ok');
    assert.deepEqual(JSON.parse(gunzipSync(Buffer.from(joined.envelope.data, 'base64')).toString()), { text });
    const result = await esmCodec.decodePayloadChunks([...parts].reverse().concat(parts[0]));
    assert.deepEqual(result, { status: 'ok', groupId: completed[0], value: { text } });
    assert.equal(esmCodec.reassemblePayload(parts.slice(1)).status, 'incomplete');
    console.log(format + ' chunk-v1: ' + parts.length + ' bounded requests, 1 confirmed owner');
  } finally { (sdk.resetAemeath ?? sdk.destroy)(); }
}

const dom = new JSDOM('', { url: 'https://aemeath-release.test/', runScripts: 'outside-only' });
try {
  dom.window.eval(file('dist/aemeath-js.global.js'));
  for (const [format, sdk] of Object.entries({ esm, cjs, mini, iife: dom.window.AemeathJs })) {
    checkUpgrade(sdk);
    await check(sdk);
    await checkChunks(format, sdk);
    console.log(format + ' whole-v1: sanitized, filtered, delivered twice under distinct IDs and independently decoded');
  }
} finally { dom.window.close(); }

const logger = new esm.AemeathLogger({ platform: esm.createNoopAdapter(), enableConsole: false });
try {
  logger.use(new cjs.PayloadSanitizePlugin({ maxBytes: false }));
  logger.use(new cjs.BeforeSendPlugin({ beforeSend: entry => entry }));
  logger.use(new PayloadCodecPlugin({ levels, codec: esmCodec.gzipJson() }));
  const seen = [];
  logger.on('log', log => seen.push(log));
  logger.info('mixed', { context: fixture.value });
  assert.equal(seen.length, 1);
  assert.deepEqual(await cjsCodec.decodePayload(seen[0].context.$ap), { status: 'ok', value: fixture.value });
} finally { logger.destroy(); }
console.log('Standalone codec fixtures and ESM logger with CJS plugins passed.');
