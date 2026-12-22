// Verify storage and request ordering using the installed release entries.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { JSDOM } from 'jsdom';

const root = new URL('../.release-candidate/package/', import.meta.url);
const requirePacked = createRequire(new URL('package.json', root));
const { createNoopAdapter } = requirePacked('aemeath-js/platform/noop');
const dom = new JSDOM('', { url: 'https://example.test/', runScripts: 'outside-only' });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

async function check(format, sdk) {
  const platform = createNoopAdapter();
  const kv = new Map();
  platform.storage = {
    getItem: key => kv.get(key) ?? null,
    setItem: (key, value) => kv.set(key, value),
    removeItem: key => kv.delete(key),
  };
  const read = key => format === 'iife' ? dom.window.localStorage.getItem(key) : kv.get(key);
  const start = sdk.initAemeath ?? sdk.init;
  const stop = sdk.resetAemeath ?? sdk.destroy;
  const key = 'recovery-' + format;
  const options = {
    platform, enableConsole: false, errorCapture: false, browserApiErrors: false,
    performance: false, network: { enabled: false },
    offlinePersistence: { storage: 'localstorage', key },
  };
  let original, finish, finishCleared, finishStartup;
  const order = [];
  try {
    const first = start({ ...options, upload: entry => {
      original = entry.logId;
      order.push('send');
      return new Promise(resolve => { finish = resolve; });
    } });
    first.on('delivery:persisted', () => order.push('commit'));
    first.info('unconfirmed');
    void first.getPluginInstance('upload').flush();
    for (let i = 0; !original && i < 100; i++) await wait(10);
    assert.deepEqual(order, ['commit', 'send'], format);
    assert.equal(JSON.parse(read(key + ':r:' + original)).logId, original);
    stop();
    // Inspect the actual reset result. Rewriting the snapshot here would mask
    // a teardown that renews the TTL of an already committed request.
    assert.deepEqual(JSON.parse(read('__logger_upload_queue__') ?? '[]'), [], format);
    const replay = [];
    const second = start({ ...options, upload: async entry => {
      replay.push([entry.logId, entry.tags?.offlineReplay]);
      return { success: true };
    } });
    const offline = second.getPluginInstance('offline-persistence');
    await offline.whenReady();
    await second.getPluginInstance('upload').flush();
    await offline.whenReady();
    assert.deepEqual(replay, [[original, true]], format);
    assert.equal(offline.getStatus().pending, 0);
    assert.ok(!read(key + ':r:' + original));
    stop();

    // Standard init tears down Offline before Upload. The latter must not
    // recreate a cleared record during its final synchronous cache save.
    let cleared;
    const third = start({ ...options, upload: entry => {
      cleared = entry.logId;
      return new Promise(resolve => { finishCleared = resolve; });
    } });
    third.info('clear then destroy');
    void third.getPluginInstance('upload').flush();
    for (let i = 0; !cleared && i < 100; i++) await wait(10);
    assert.ok(cleared && read(key + ':r:' + cleared));
    await third.getPluginInstance('offline-persistence').clear();
    stop();
    assert.ok(!read(key + ':r:' + cleared));
    assert.deepEqual(JSON.parse(read('__logger_upload_queue__') ?? '[]'), [], format);
    // Clear immediately on startup, before the first hydration finishes.
    // Nothing from disk may enter Upload between the owner scan and deletion.
    cleared = undefined;
    const fourth = start({ ...options, upload: entry => {
      cleared = entry.logId;
      return new Promise(resolve => { finishStartup = resolve; });
    } });
    fourth.info('clear on restart');
    void fourth.getPluginInstance('upload').flush();
    for (let i = 0; !cleared && i < 100; i++) await wait(10);
    assert.ok(cleared && read(key + ':r:' + cleared));
    stop();
    const unexpected = [];
    const fifth = start({ ...options, upload: async entry => {
      unexpected.push(entry.logId);
      return { success: true };
    } });
    await fifth.getPluginInstance('offline-persistence').clear();
    await fifth.getPluginInstance('upload').flush();
    stop();
    assert.deepEqual(unexpected, [], format);
    assert.ok(!read(key + ':r:' + cleared));
    assert.deepEqual(JSON.parse(read('__logger_upload_queue__') ?? '[]'), [], format);
    console.log(format + ' confirmed startup clear before replay');
    console.log(format + ' confirmed pre-send commit, restart ID, terminal cleanup and clear before teardown');
  } finally {
    finishStartup?.({ success: true });
    finishCleared?.({ success: true });
    finish?.({ success: true });
    stop();
  }
}

// Invoke the actual split transport and fail only the local ACK update.
// Reject an additional attempt immediately even if that attempt later succeeds.
async function checkSplitRecovery(format, sdk, failProof) {
  const platform = createNoopAdapter();
  const kv = new Map();
  const key = 'split-' + format;
  const ids = ['part-1', 'part-2'];
  let faults = 0;
  platform.storage = {
    getItem: name => kv.get(name) ?? null,
    setItem(name, value) {
      if (failProof && name === key + ':r:' + ids[0] && JSON.parse(value).partDelivered) {
        faults++;
        throw new Error('confirmation unavailable');
      }
      kv.set(name, value);
    },
    removeItem: name => kv.delete(name),
  };
  const options = {
    platform, enableConsole: false, errorCapture: false, performance: false,
    network: { enabled: false }, queue: { concurrency: 2, deduplicationDelay: 1 },
    cache: { key: key + '-cache' },
    offlinePersistence: { storage: 'localstorage', key, ...(failProof ? {} : { strategy: 'on-failure' }) },
  };
  const attempts = [];
  let finish;
  try {
    const first = sdk.initAemeath({ ...options, upload: entry => {
      attempts.push(entry.logId);
      if (attempts.length > ids.length) return { success: false, shouldRetry: false };
      if (entry.logId === ids[1] && !failProof)
        return new Promise(resolve => { finish = resolve; });
      return { success: true };
    } });
    const offline = first.getPluginInstance('offline-persistence');
    await offline.whenReady();
    const upload = first.getPluginInstance('upload');
    upload.requeue(ids.map((logId, i) => ({
      level: 'info', timestamp: Date.now(), logId, message: logId,
      tags: { splitId: 'group', splitIndex: i + 1, splitTotal: 2 },
    })));
    void upload.flush();
    for (let i = 0; attempts.length < 2 && i < 100; i++) await wait(10);
    await offline.whenReady();
    assert.deepEqual(attempts, ids, format);
    if (failProof) {
      assert.ok(faults > 0, format);
      assert.equal(offline.getStatus().bytes, 0, format);
    }
    sdk.resetAemeath();
    const replay = [];
    const second = sdk.initAemeath({ ...options, upload: entry => {
      replay.push(entry.logId);
      return { success: true };
    } });
    await second.getPluginInstance('offline-persistence').whenReady();
    await second.getPluginInstance('upload').flush();
    assert.deepEqual(replay, failProof ? [] : [ids[1]], format);
    console.log(format + (failProof ? ' retained ACK on failed write' : ' resumed only the pending part'));
  } finally {
    finish?.({ success: true });
    sdk.resetAemeath();
  }
}

// Exercise the public init/reset boundary with genuine records from the
// previous session. A disabled plugin alone does not establish erasure.
async function checkOptOut(format, sdk, createAdapter) {
  const kv = new Map();
  const platform = createAdapter('wechat', {
    getStorageSync: key => kv.get(key) ?? '',
    setStorageSync: (key, value) => kv.set(key, value),
    removeStorageSync: key => kv.delete(key),
  });
  const start = sdk.initAemeath ?? sdk.init;
  const stop = sdk.resetAemeath ?? sdk.destroy;
  const options = {
    platform, enableConsole: false, errorCapture: false, browserApiErrors: false,
    performance: false, network: { enabled: false },
  };
  const cache = '__logger_upload_queue__';
  const separate = 'separate-cache';
  const replay = [];
  const upload = async entry => {
    replay.push(entry.logId);
    return { success: true };
  };
  let finish, id;
  try {
    const first = start({ ...options, upload: entry => new Promise(resolve => {
      id = entry.logId;
      finish = resolve;
    }) });
    const read = key => first.platform.storage.getItem(key);
    first.info('previous session');
    void first.getPluginInstance('upload').flush();
    for (let i = 0; !id && i < 100; i++) await wait(10);
    const record = '__aemeath_offline__:r:' + id;
    assert.ok(id && read(record), format);
    // Leave both a committed record and a distinct not-yet-committed log.
    first.info('awaiting commit');
    stop();
    finish({ success: false, shouldRetry: true, retryReason: 'network' });
    const snapshot = read(cache);
    const pending = JSON.parse(snapshot);
    assert.equal(pending.length, 1, format);
    assert.equal(pending[0].log.message, 'awaiting commit', format);
    assert.notEqual(pending[0].log.logId, id, format);
    if (format === 'mini') kv.set(separate, snapshot);

    const disabled = start({ ...options, offlinePersistence: false });
    assert.equal(disabled.hasPlugin('upload'), false);
    assert.equal(read(cache), null, format + ' left the old emergency copy');
    if (format !== 'iife') sdk.setUpload(upload);
    stop();
    // No delay between opt-out, invalid init and the next real session.
    if (format === 'mini') assert.throws(() => start({ cache: { key: separate } }), TypeError);
    const next = start({ ...options, upload });
    await next.getPluginInstance('offline-persistence').whenReady();
    await next.getPluginInstance('upload').flush();
    assert.deepEqual(replay, [], format + ' replayed a previous session');
    assert.equal(read(record), null, format + ' left the old offline record');
    if (format === 'mini') assert.equal(read(separate), snapshot);
    next.info('current session');
    await next.getPluginInstance('upload').flush();
    assert.equal(replay.length, 1, format);
    assert.notEqual(replay[0], id, format);
    assert.notEqual(replay[0], pending[0].log.logId, format);
    console.log(format + ' confirmed opt-out before binding, immediate restart and current delivery');
  } finally {
    finish?.({ success: true });
    stop();
  }
}

try {
  dom.window.eval(readFileSync(new URL('dist/aemeath-js.global.js', root), 'utf8'));
  const formats = {
    esm: await import(new URL('dist/index.js', root)),
    cjs: requirePacked('aemeath-js'),
    mini: requirePacked('./dist-miniprogram/index.js'),
    iife: dom.window.AemeathJs,
  };
  for (const [format, sdk] of Object.entries(formats)) {
    await check(format, sdk);
    await checkOptOut(format, sdk, formats.mini.createMiniAppAdapter);
    if (format !== 'iife') {
      await checkSplitRecovery(format, sdk, false);
      await checkSplitRecovery(format, sdk, true);
    }
  }
} finally {
  dom.window.close();
}
