// Runs against unpacked modules with native IDB in isolated CI, fake-indexeddb
// in the local prerequisite. No SDK source is copied or rebundled here.
export async function runOfflineOpenContract({ loadModule = ref => import(ref), format = 'js' } = {}) {
  const { createOfflineStore, createIndexedDbStore, createKeyValueStore } = await loadModule(`/candidate/dist/plugins/offline/OfflineStore.${format}`);
  const factory = globalThis.indexedDB;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
  const values = new Map();
  const storage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  };
  const localStorageDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  const remove = name => new Promise((resolve, reject) => {
    const request = factory.deleteDatabase(name);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('failed open leaked a connection'));
  });
  let cases = 0;
  try {
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage });
    for (const fault of ['upgrade-missing', 'upgrade-getter', 'upgrade-contains', 'upgrade-create', 'success-missing', 'success-getter', 'success-contains']) {
      for (const allowFallback of [true, false]) {
        const name = `aemeath-open-contract-${format}-${fault}-${allowFallback}`;
        const cause = new Error(`injected ${fault}`);
        let injected = false;
        const notifications = [];
        // Keep real request internals intact: fake-indexeddb writes its result
        // property during abort, whereas browsers expose a native readonly getter.
        // Only the request facade returned to the SDK has a faulting getter.
        let successHandle;
        Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: {
          open(dbName, version) {
            const native = factory.open(dbName, version);
            let phase;
            const request = {
              get result() {
                const db = native.result;
                if (phase && fault.startsWith(phase)) {
                  if (fault.endsWith('missing')) return undefined;
                  if (fault.endsWith('getter')) throw cause;
                  return new Proxy(db, {
                    get(target, key) {
                      if (key === 'objectStoreNames' && fault.endsWith('contains')) throw cause;
                      if (key === 'createObjectStore' && fault.endsWith('create')) return () => { throw cause; };
                      const value = Reflect.get(target, key, target);
                      return typeof value === 'function' ? value.bind(target) : value;
                    },
                    set: (target, key, value) => Reflect.set(target, key, value, target),
                  });
                }
                return db;
              },
              get transaction() { return native.transaction; },
              get error() { return native.error; },
              onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null,
            };
            native.onupgradeneeded = event => {
              successHandle = native.result;
              phase = 'upgrade';
              if (fault.startsWith(phase)) injected = true;
              request.onupgradeneeded?.(event);
            };
            native.onsuccess = event => {
              successHandle = native.result;
              phase = 'success';
              if (fault.startsWith(phase)) injected = true;
              request.onsuccess?.(event);
            };
            native.onerror = event => {
              // Only the deliberately aborted upgrade is expected here.
              if (injected && native.error?.name === 'AbortError') {
                event.preventDefault(); event.stopPropagation();
              }
              request.onerror?.(event);
            };
            native.onblocked = event => request.onblocked?.(event);
            return request;
          },
        } });
        let store;
        let rejection;
        try {
          store = await createOfflineStore({
            preference: 'auto', platform: { type: 'browser', storage },
            dbName: name, keyPrefix: name, allowFallback,
            onFallback: (from, reason) => notifications.push({ from, reason }),
          }).catch(error => { rejection = error; });
          check(injected, 'fault did not enter an installed open callback');
          check(notifications.length === 1 && notifications[0].from === 'indexeddb', 'fallback must finish once');
          const reason = notifications[0].reason;
          check(!String(reason).includes('timed out'), 'callback failure was replaced by timeout');
          if (!fault.endsWith('missing')) check(reason === cause, 'original cause was lost');
          if (allowFallback) check(store?.backend === 'localstorage', 'writable KV fallback failed');
          else check(rejection === reason && !store, 'exact backend failure was hidden');
          store?.close();
          // Both success faults happen after a normal upgrade, so the SDK must
          // have retained that upgrade handle and close it despite bad result.
          await remove(name);
          cases++;
        } finally {
          successHandle?.close();
          Object.defineProperty(globalThis, 'indexedDB', { configurable: true, value: factory });
        }
        // Cleanup must permit deleting and reopening the very same database.
        const healthy = await createIndexedDbStore(name);
        const record = { logId: 'record', storedAt: 1, capturedAt: 1, priority: 1, bytes: 32, replayAttempts: 0,
          log: { logId: 'record', level: 'error', message: 'offline open contract', timestamp: 1 } };
        await healthy.put(record);
        check((await healthy.get('record'))?.log.message === record.log.message, 'normal record read failed');
        check((await healthy.loadMeta()).length === 1, 'normal metadata read failed');
        await healthy.delete('record');
        check(await healthy.get('record') === null, 'normal record deletion failed');
        await healthy.put(record);
        await healthy.clear();
        check((await healthy.loadMeta()).length === 0, 'normal clear failed');
        healthy.close();
        const reopened = await createIndexedDbStore(name);
        check((await reopened.loadMeta()).length === 0, 'existing database reopen failed');
        reopened.close();
        await remove(name);
      }
    }
    // Compare the same batch through the published KV and IDB entry points.
    const key = 'batch-parity-' + format;
    const kv = createKeyValueStore({ storage }, key);
    const idb = await createIndexedDbStore(key);
    try {
      const rows = [1, 2].map(timestamp => ({
        logId: 'repeat', storedAt: timestamp, capturedAt: timestamp, priority: 1, bytes: 10, replayAttempts: 0,
        log: { logId: 'repeat', level: 'info', message: String(timestamp), timestamp },
      }));
      for (const store of [kv, idb]) {
        await store.putMany(rows);
        const meta = await store.loadMeta();
        check(meta.length === 1 && meta[0].capturedAt === 2, 'duplicate or stale batch metadata');
        check((await store.get('repeat'))?.log.message === '2', 'latest body missing');
      }
      const broken = createKeyValueStore({
        storage: { ...storage, removeItem() { throw undefined; } },
      }, key);
      const failed = await broken.clear().then(() => false, reason => reason === undefined);
      check(failed && (await kv.loadMeta()).length === 1, 'uncertain deletion was acknowledged');
      await kv.clear();
      check((await kv.loadMeta()).length === 0, 'KV retry did not clear the queue');
    } finally {
      idb.close();
      await remove(key);
    }
    return { cases, format };
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'indexedDB', descriptor);
    else delete globalThis.indexedDB;
    if (localStorageDescriptor) Object.defineProperty(globalThis, 'localStorage', localStorageDescriptor);
    else delete globalThis.localStorage;
  }
}
