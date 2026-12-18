// Run unchanged package files in the local DOM harness and isolated browser CI.
export async function runEarlyHandoffContract({ loadModule = ref => import(ref), loadScript, format = 'js' }) {
  const check = (condition, message) => { if (!condition) throw Error(message); };
  // The native page loads the unbundled singleton entry, just like host startup.
  await capture('startup');
  const sdk = await loadModule('/candidate/dist/singleton.' + format);
  const base = { enableConsole: false, network: { enabled: false }, cache: { enabled: false }, offlinePersistence: false };
  async function capture(message) {
    await loadScript('/candidate/scripts/early-error.js');
    check(typeof window.__flushEarlyErrors__ === 'function', 'Early script missing');
    if (message) {
      window.dispatchEvent(new window.ErrorEvent('error', { message, error: new window.Error(message) }));
    }
    check(window.__EARLY_ERRORS__.length === Number(!!message), 'Wrong number of captured errors');
  }
  function checkHandoff() {
    check(window.__LOGGER_INITIALIZED__ && window.__EARLY_ERRORS__.length === 0, 'Early handoff incomplete');
  }

  for (const mode of ['allowed', 'empty', 'filtered']) {
    if (mode !== 'allowed') await capture(mode === 'empty' ? '' : 'startup');
    const seen = [], sent = [];
    try {
      const logger = sdk.initAemeath({
        ...base,
        beforeSend(log) {
          if (log.tags?.source === 'early-error') {
            seen.push(sdk.getAemeath());
            if (mode === 'filtered') return null;
          }
          return log;
        },
        upload: async log => { sent.push(log); return { success: true }; },
      });
      checkHandoff();
      check(logger === sdk.initAemeath(), 'Repeated initialization replaced the logger');
      logger.info('control');
      await logger.getPluginInstance('upload').flush();
      check(seen.length === Number(mode !== 'empty') && seen.every(host => host === logger),
        'Early hook missing, repeated or attached to another instance: ' + mode);
      check(sent.filter(log => log.message === 'control').length === 1, 'Ordinary log missing');
      check(sent.length === 1 + Number(mode === 'allowed') &&
        sent.filter(log => log.error?.value === 'startup').length === Number(mode === 'allowed'),
        'Unexpected early delivery: ' + mode);
    } finally { sdk.resetAemeath(); }
  }

  // An error getter can start the SDK inside the capture phase. The same
  // dispatch must still reach the host onerror, without bypassing a filter.
  await capture('');
  const original = window.onerror;
  const observed = [], hosts = [], delivered = [];
  let initialized;
  const reason = {
    name: 'Error',
    get message() {
      if (!initialized) initialized = sdk.initAemeath({
        ...base, deduplication: { strategy: 'logId', levels: ['error'] },
        beforeSend(log) {
          observed.push(log.error?.type);
          return log.tags?.source === 'early-error' ? null : log;
        },
        upload: async log => { delivered.push(log); return { success: true }; },
      });
      return 'reentrant';
    },
  };
  try {
    window.onerror = function (...args) { hosts.push([this, args[4]]); return true; };
    for (let i = 0; i < 2; i++) {
      const event = new window.ErrorEvent('error', { cancelable: true, error: reason, message: 'reentrant' });
      check(!window.dispatchEvent(event), 'Host cancellation was lost');
    }
    await initialized.getPluginInstance('upload').flush();
    check(hosts.length === 2 && hosts.every(([host, value]) => host === window && value === reason),
      'Host callback identity or arguments changed');
    check(observed.join(',') === 'error,global' && delivered.length === 1 && delivered[0].error?.type === 'global',
      'Duplicate dispatch, filter bypass or suppression of the next occurrence');
  } finally {
    sdk.resetAemeath();
    window.onerror = original;
  }

  // Handoff is synchronous, before IndexedDB has finished opening. Check that
  // a failed first attempt survives that race and keeps its identity on restart.
  const { gzipJson, decodePayload } = await loadModule('/candidate/dist/payload-codec.' + format);
  const dbName = 'early-' + format + '-' + Math.random().toString(36).slice(2);
  const durable = {
    ...base, offlinePersistence: { storage: 'indexeddb', key: dbName, dbName },
    queue: { suspectedOfflineThreshold: 1, concurrency: 1 },
  };
  const failed = [], replayed = [];
  const until = async predicate => {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > 6000) throw Error('Early persistence or recovery timed out');
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  try {
    await capture('restart');
    const first = sdk.initAemeath({
      ...durable,
      deduplication: { levels: ['error'], strategy: 'logId' },
      payloadCodec: { codec: gzipJson(), levels: ['error'] },
      beforeSend(log) { log.context = { sample: 42 }; return log; },
      upload: async log => { failed.push(log); return { success: false, retryReason: 'network' }; },
    });
    checkHandoff();
    const storage = first.getPluginInstance('offline-persistence');
    await storage.whenReady();
    check(storage.getStatus().backend === 'indexeddb', 'Persistent store unavailable');
    await until(() => failed.length && storage.getStatus().pending === 1);
    check(failed.length === 1 && failed[0].error?.value === 'restart', 'Wrong initial attempt');
    sdk.resetAemeath();
    const second = sdk.initAemeath({
      ...durable, upload: async log => { replayed.push(log); return { success: true }; },
    });
    const recovery = second.getPluginInstance('offline-persistence');
    await recovery.whenReady();
    await until(() => replayed.length && recovery.getStatus().pending === 0);
    check(replayed.length === 1 && replayed[0].tags?.offlineReplay && replayed[0].logId === failed[0].logId
      && replayed[0].requestId !== failed[0].requestId, 'Invalid early replay identity');
    const decoded = await decodePayload(replayed[0].context.$ap);
    check(decoded.status === 'ok' && decoded.value.sample === 42, 'Early body not recovered');
  } finally {
    sdk.resetAemeath();
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(dbName);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(Error('Early recovery left IndexedDB open'));
    });
  }

  // The direct browser bundle has a separate initialization path.
  await capture('direct');
  window.__EARLY_ERRORS__.unshift(null);
  Object.defineProperty(window.__EARLY_ERRORS__, 0, { get() { throw Error('Unreadable slot'); } });
  await loadScript('/candidate/dist/aemeath-js.global.js');
  const sent = [];
  try {
    const logger = window.AemeathJs.init({
      enableConsole: false, offlinePersistence: false,
      upload: async log => { sent.push(log); return { success: true }; },
    });
    await logger.getPluginInstance('upload').flush();
    checkHandoff();
    check(sent.length === 1 && sent[0].error?.value === 'direct', 'Direct script lost a valid record');
  } finally { window.AemeathJs.destroy(); }
  return { allowed: 1, filtered: 1, recovered: replayed.length, direct: sent.length };
}
