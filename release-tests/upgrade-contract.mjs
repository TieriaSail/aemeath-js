// Same public API in the installed CJS consumer and in isolated browser pages.
// Only Node supplies a storage adapter. Browser runs use the native backend.
export async function exerciseQueue(sdk, key, storage, write, platform) {
  const sent = [], queued = [];
  const client = sdk.initAemeath({
    ...(platform ? { platform } : {}),
    enableConsole: false, errorCapture: false, browserApiErrors: false,
    performance: false, network: { enabled: false },
    cache: { enabled: false }, queue: { deduplicationDelay: 0, uploadInterval: 10 },
    offlinePersistence: { storage, key, dbName: key },
    upload: async entry => {
      sent.push([entry.logId, entry.message, entry.tags?.offlineReplay]);
      return { success: true };
    },
  });
  try {
    const offline = client.getPluginInstance('offline-persistence');
    await offline.whenReady();
    if (offline.getStatus().backend !== storage) throw Error('Unexpected storage fallback');
    if (write) {
      if (navigator.onLine !== false) throw Error('Writer must be offline');
      client.on('upload:enqueued', ({ log }) => queued.push([log.logId, log.message, true]));
      client.info('offline-one');
      client.info('offline-two');
      const deadline = Date.now() + 5000;
      while (offline.getStatus().pending !== 2) {
        if (Date.now() > deadline) throw Error('Offline writes not committed');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      if (queued.length !== 2 || queued.some(([id]) => !id) || queued[0][0] === queued[1][0])
        throw Error('Missing distinct original log IDs');
    } else {
      await client.getPluginInstance('upload').flush();
    }
    await offline.whenReady();
    if (offline.getStatus().backend !== storage || offline.getStatus().pending !== (write ? 2 : 0))
      throw Error('Unexpected pending count or backend');
  } finally { sdk.resetAemeath(); }
  if (write && sent.length) throw Error('Offline writer sent a request');
  return (write ? queued : sent).sort();
}
