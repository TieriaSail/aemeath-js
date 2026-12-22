import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { initAemeath, resetAemeath } from '../src/singleton';
import { createBrowserAdapter } from '../src/platform/browser';
import { AemeathLogger } from '../src/core/Logger';
import { UploadPlugin, type UploadResult } from '../src/plugins/UploadPlugin';
import { LogLevel } from '../src/types';
import { CrossTabDeliveryPlugin } from '../src/plugins/CrossTabDeliveryPlugin';
import { CROSS_TAB_DELIVERY_CAPABILITY } from '../src/plugins/offline/CrossTabCapability';
import { OfflinePersistencePlugin } from '../src/plugins/OfflinePersistencePlugin';
import { createKeyValueStore } from '../src/plugins/offline/OfflineStore';

const cacheKey = '__logger_upload_queue__';
const key = '__aemeath_offline__';
const quiet = { enableConsole: false, errorCapture: false, browserApiErrors: false,
  performance: false, network: { enabled: false } };
const hide = () => window.dispatchEvent(new Event('pagehide'));
const snapshot = () => (JSON.parse(localStorage.getItem(cacheKey) ?? '[]') as { log: { logId: string } }[])
  .map(item => item.log.logId);
const callbacks: Array<(result: UploadResult) => void> = [];
const sent: string[] = [];
const hold = (log: { logId: string }) => new Promise<UploadResult>(resolve => {
  callbacks.push(resolve);
  sent.push(log.logId);
});
const acknowledge = async (log: { logId: string }) => {
  sent.push(log.logId);
  return { success: true as const };
};
const handles = (logger: ReturnType<typeof initAemeath>) => ({
  logger,
  store: logger.getPluginInstance('offline-persistence') as OfflinePersistencePlugin,
  upload: logger.getPluginInstance('upload') as UploadPlugin,
});
beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  localStorage.clear();
  sent.length = 0;
});
afterEach(() => {
  resetAemeath();
  for (const finish of callbacks.splice(0)) finish({ success: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each(['throw', 'silent', 'blocked'] as const)('verifies removal on explicit clear (%s)', async fault => {
  const platform = createBrowserAdapter();
  const { logger, store, upload } = handles(initAemeath({ ...quiet, platform, upload: hold }));
  await store.whenReady();
  logger.info('previous');
  hide();
  const [id] = snapshot();
  expect(id).toBeTruthy();
  const write = platform.storage.setItem.bind(platform.storage);
  const remove = platform.storage.removeItem.bind(platform.storage);
  const failWrite = vi.spyOn(platform.storage, 'setItem').mockImplementation((name, value) => {
    if (name !== cacheKey) return write(name, value);
    if (fault !== 'silent') throw Error('write denied');
  });
  const deletions = vi.spyOn(platform.storage, 'removeItem').mockImplementation(name => {
    if (fault === 'blocked' && name === cacheKey) return;
    remove(name);
  });
  void upload.flush();
  await vi.waitFor(() => expect(sent).toEqual([id]));
  expect(store.getStatus().pending).toBe(1);
  if (fault === 'blocked') {
    await expect(store.clear()).rejects.toThrow();
    expect(snapshot()).toEqual([id]);
    deletions.mockImplementation(remove);
  }
  await store.clear();
  expect(deletions).toHaveBeenCalledWith(cacheKey);
  expect(snapshot()).toEqual([]);
  expect(store.getStatus().pending).toBe(0);
  resetAemeath();
  failWrite.mockRestore();
  const next = handles(initAemeath({ ...quiet, platform, upload: acknowledge }));
  await next.store.whenReady();
  await next.upload.flush();
  expect(sent).toEqual([id]);
});

it.each(['localstorage', 'auto'] as const)('clears a dormant KV store at quota (%s)', async storage => {
  vi.stubGlobal('indexedDB', undefined);
  const platform = createBrowserAdapter();
  const options = { ...quiet, platform, cache: { enabled: false }, offlinePersistence: { storage } };
  const first = handles(initAemeath({ ...options, upload: hold }));
  first.logger.info('from previous session');
  void first.upload.flush();
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  const id = sent[0]!;
  const kv = createKeyValueStore(platform, key);
  expect(await kv.get(id)).not.toBeNull();
  resetAemeath();
  const full = vi.spyOn(platform.storage, 'setItem').mockImplementation(() => { throw Error('quota'); });
  const second = handles(initAemeath({ ...options, upload: acknowledge }));
  await second.store.whenReady();
  expect(second.store.getStatus().backend).toBe('noop');
  full.mockClear();
  await second.store.clear();
  expect(full).not.toHaveBeenCalled();
  expect(await kv.get(id)).toBeNull();
  expect(localStorage.getItem(key + ':index')).toBeNull();
  resetAemeath();
  full.mockRestore();
  const next = handles(initAemeath({ ...options, upload: acknowledge }));
  await next.store.whenReady();
  await next.upload.flush();
  expect(sent).toEqual([id]);
});

it.each(['localstorage', 'indexeddb'] as const)('reset never renews a committed %s record', async storage => {
  const options = { ...quiet, offlinePersistence: { storage, ttl: 60_000 } };
  const first = handles(initAemeath({ ...options, upload: hold }));
  first.logger.info('retention');
  void first.upload.flush();
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  const id = sent[0]!;
  expect(first.store.getStatus().pending).toBe(1);
  hide();
  expect(snapshot()).toEqual([]);
  resetAemeath();
  expect(snapshot()).toEqual([]);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120_000);
  const next = handles(initAemeath({ ...options, upload: acknowledge }));
  await next.store.whenReady();
  await next.upload.flush();
  expect(sent).toEqual([id]);
});

it('keeps the emergency copy for new records when reset also has a durable request', async () => {
  const first = handles(initAemeath({ ...quiet, upload: hold }));
  first.logger.info('durable');
  void first.upload.flush();
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  first.logger.info('new');
  hide();
  const emergency = snapshot();
  expect(emergency).toHaveLength(1);
  expect(emergency).not.toContain(sent[0]);
  resetAemeath();
  expect(snapshot()).toEqual(emergency);
});

it('keeps new work admitted while clear is pending', async () => {
  const first = handles(initAemeath({ ...quiet, upload: hold }));
  first.logger.info('old');
  void first.upload.flush();
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  const clearing = first.store.clear();
  first.logger.info('new');
  await clearing;
  hide();
  const remaining = snapshot().concat(first.store.getStatus().items.map(item => item.logId));
  expect(remaining).not.toContain(sent[0]);
  expect(new Set(remaining).size).toBe(1);
});

it('rejects an interrupted clear rather than claiming an uninstalled uploader was cleaned', async () => {
  const { logger, store } = handles(initAemeath({ ...quiet, upload: hold }));
  await store.whenReady();
  logger.info('old snapshot');
  hide();
  expect(snapshot()).toHaveLength(1);
  const clearing = store.clear();
  logger.uninstall('upload');
  await expect(clearing).rejects.toThrow();
});

it('retries failed cache deletion when a disabled snapshot is explicitly cleared', async () => {
  const platform = createBrowserAdapter();
  const first = handles(initAemeath({ ...quiet, platform, upload: hold }));
  first.logger.info('uncommitted');
  resetAemeath();
  expect(snapshot()).toHaveLength(1);
  const remove = platform.storage.removeItem.bind(platform.storage);
  const blocked = vi.spyOn(platform.storage, 'removeItem').mockImplementation(name => {
    if (name !== cacheKey) remove(name);
  });
  const current = handles(initAemeath({ ...quiet, platform, cache: { enabled: false }, upload: acknowledge }));
  await current.store.whenReady();
  expect(snapshot()).toHaveLength(1);
  blocked.mockRestore();
  await current.store.clear();
  expect(snapshot()).toEqual([]);
});

it('reports a failed replacement containing new work without losing its in-memory owner', async () => {
  const platform = createBrowserAdapter();
  const { logger, store } = handles(initAemeath({ ...quiet, platform, upload: hold }));
  await store.whenReady();
  logger.info('old');
  hide();
  const original = snapshot();
  expect(original).toHaveLength(1);
  const write = platform.storage.setItem.bind(platform.storage);
  const fail = vi.spyOn(platform.storage, 'setItem').mockImplementation((k, value) => {
    if (k === cacheKey) throw Error('replacement failed');
    write(k, value);
  });
  const clearing = store.clear();
  logger.info('new');
  await expect(clearing).rejects.toThrow('replacement failed');
  expect(snapshot()).toEqual(original);
  fail.mockRestore();
  hide();
  expect(snapshot()).toHaveLength(1);
  expect(snapshot()).not.toEqual(original);
});

it.each(['conflict', 'disabled', 'later-owner'] as const)(
  'leaves another logger’s snapshot intact after its owner exits (%s)', async mode => {
    const owner = new AemeathLogger({ enableConsole: false });
    const attach = () => owner.use(new UploadPlugin({ onUpload: hold }));
    try {
      if (mode !== 'later-owner') attach();
      const other = handles(initAemeath({ ...quiet, cache: { enabled: mode === 'conflict' }, upload: hold }));
      await other.store.whenReady();
      if (mode === 'later-owner') attach();
      owner.info('owned by the other logger');
      owner.destroy();
      const previous = snapshot();
      expect(previous).toHaveLength(1);
      await other.store.clear();
      expect(snapshot()).toEqual(previous);
      other.upload.setCachePersistenceEnabled(false, true);
      expect(snapshot()).toEqual(previous);
    } finally {
      owner.destroy();
    }
  },
);

it('keeps a newer Retry-After deadline on reset before its offline write commits', async () => {
  const first = handles(initAemeath({ ...quiet, upload: hold }));
  let deadline: number | undefined;
  first.logger.on('upload:retry-scheduled', event => {
    deadline = event.serverNotBefore;
    resetAemeath();
  });
  first.logger.info('retry');
  void first.upload.flush();
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  const start = Date.now();
  callbacks[0]!({ success: false, shouldRetry: true, retryReason: 'server', retryAfterMs: 600_000 });
  await vi.waitFor(() => expect(deadline).toBeGreaterThanOrEqual(start + 600_000));
  expect(snapshot()).toEqual(sent);
  expect(JSON.parse(localStorage.getItem(cacheKey)!)[0].serverNotBefore).toBe(deadline);
  const next = handles(initAemeath({ ...quiet, upload: acknowledge }));
  await next.store.whenReady();
  await next.upload.flush();
  expect(sent).toHaveLength(1);
  expect(next.store.getStatus().pending).toBe(1);
});

it.each(['localstorage', 'indexeddb'] as const)(
  'blocks startup replay during clear without dropping new work (%s)', async storage => {
    const options = { ...quiet, offlinePersistence: { storage } };
    const first = handles(initAemeath({ ...options, upload: hold }));
    first.logger.info('previous session');
    void first.upload.flush();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    const oldId = sent[0]!;
    resetAemeath();
    expect(snapshot()).toEqual([]);

    const second = handles(initAemeath({ ...options, upload: hold }));
    const cleared = second.store.clear();
    second.logger.info('admitted during startup');
    hide();
    const [newId] = snapshot();
    expect(newId).toBeTruthy();
    await cleared;
    void second.upload.flush();
    await vi.waitFor(() => expect(sent).toContain(newId));
    await second.store.whenReady();
    resetAemeath();
    expect(snapshot()).not.toContain(oldId);
    expect(sent).toEqual([oldId, newId]);

    const third = handles(initAemeath({ ...options, upload: acknowledge }));
    await third.store.whenReady();
    await third.upload.flush();
    expect(sent).toEqual([oldId, newId, newId]);
  },
);

it('discards a coordinated index read that finishes after clear', async () => {
  const logger = new AemeathLogger({ enableConsole: false });
  const cross = new CrossTabDeliveryPlugin();
  const capability = cross[CROSS_TAB_DELIVERY_CAPABILITY];
  // Drive the actual coordination port directly, with no background election.
  const registration = { name: cross.name, install() {}, [CROSS_TAB_DELIVERY_CAPABILITY]: capability };
  const offline = new OfflinePersistencePlugin({ dbName: 'clear-during-scan' });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    logger.use(registration).use(new UploadPlugin({ onUpload: hold })).use(offline);
    const port = await offline.reserveCrossTabRecovery(capability);
    expect(port).not.toBeNull();
    const store = port!.store;
    const now = Date.now();
    await store.put({
      logId: 'old', storedAt: now, capturedAt: now, priority: 1, bytes: 100, replayAttempts: 0,
      log: { logId: 'old', level: LogLevel.INFO, message: 'old', timestamp: now },
    });
    const records = await store.loadMeta();
    expect(records.map(record => record.logId)).toEqual(['old']);
    const reading = vi.spyOn(store, 'loadMeta').mockImplementationOnce(async () => {
      await gate;
      return records;
    });
    const scan = port!.getCandidateGroups();
    await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
    await offline.clear();
    release();
    expect(await scan).toEqual([]);
    expect(offline.getStatus().pending).toBe(0);
    expect(await store.loadMeta()).toEqual([]);
  } finally {
    release();
    logger.destroy();
  }
});
