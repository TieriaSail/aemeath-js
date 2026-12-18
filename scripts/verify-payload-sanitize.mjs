// Exercise real npm entry points, including the standalone IIFE and mini bundle.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const candidate = new URL('../.release-candidate/package/', import.meta.url);
const packed = createRequire(new URL('package.json', candidate));
const esm = await import(new URL('dist/index.js', candidate));
const cjs = packed('aemeath-js');
const mini = packed('./dist-miniprogram/index.js');
const { PayloadSanitizePlugin } = packed('aemeath-js/plugins/PayloadSanitizePlugin');
const image = 'data:image/png;base64,' + 'A'.repeat(900);
const body = '汉🙂'.repeat(10_000);

async function check(sdk, setting, expected) {
  const received = [];
  const logger = (sdk.initAemeath ?? sdk.init)({
    platform: esm.createNoopAdapter(),
    errorCapture: false, browserApiErrors: false, enableConsole: false,
    network: { enabled: false }, offlinePersistence: false,
    payloadSanitize: setting,
    upload: async log => { received.push(log); return { success: true }; },
  });
  try {
    assert.equal(logger.hasPlugin('payload-sanitize'), setting !== false);
    const plugin = logger.getPluginInstance('payload-sanitize');
    const events = [];
    logger.on('payload:split', () => events.push('split'));
    logger.on('payload:rejected', event => events.push(event.maxBytes));
    logger.track('large', { context: { body, image } });
    await logger.getPluginInstance('upload').flush();
    if (typeof expected === 'number') {
      assert.deepEqual(events, [expected]);
      assert.equal(plugin.getStats().rejected, 1);
      assert.equal(received.length, 0);
    } else {
      assert.deepEqual(events, []);
      assert.equal(received.length, 1);
      assert.equal(received[0].context.body, body);
      assert.equal(received[0].tags?.splitId, undefined);
      if (expected === 'off') assert.equal(received[0].context.image, image);
      else {
        assert.match(received[0].context.image, /^\[omitted:data-url/);
        assert.equal(plugin.getStats().sanitized, 1);
      }
    }
  } finally {
    (sdk.resetAemeath ?? sdk.destroy)();
  }
}

const dom = new JSDOM('', { url: 'https://aemeath-release.test/', runScripts: 'outside-only' });
try {
  dom.window.eval(readFileSync(new URL('dist/aemeath-js.global.js', candidate), 'utf8'));
  for (const [format, sdk] of Object.entries({ esm, cjs, mini, iife: dom.window.AemeathJs })) {
    await check(sdk, undefined, 60_000);
    await check(sdk, { maxBytes: 2_048 }, format === 'iife' ? 60_000 : 2_048);
    await check(sdk, { maxBytes: false }, 'clean-only');
    await check(sdk, false, 'off');
    console.log(format + ': default, legacy numeric, clean-only and disabled payload policies passed');
  }
} finally {
  dom.window.close();
}

const entry = { logId: 'original', level: 'track', message: 'report', timestamp: 1, context: { body, image } };
const direct = new PayloadSanitizePlugin({ maxBytes: false }).afterLog(entry);
assert.equal(direct.logId, entry.logId);
assert.equal(direct.context.body, body);
assert.match(direct.context.image, /^\[omitted:data-url/);
assert.deepEqual(esm.sanitizeLogEntry(entry, { maxBytes: false }).entries, [direct]);
console.log('Packed sanitizer subpath and public utility agree');
