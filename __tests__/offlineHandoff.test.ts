import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AemeathLogger } from '../src/core/Logger';
import { createBrowserAdapter } from '../src/platform/browser';
import { createMiniAppAdapter } from '../src/platform/miniapp';
import { CrossTabDeliveryPlugin } from '../src/plugins/CrossTabDeliveryPlugin';
import { OfflinePersistencePlugin } from '../src/plugins/OfflinePersistencePlugin';
import { UploadPlugin } from '../src/plugins/UploadPlugin';
import { createIndexedDbStore, createKeyValueStore, type OfflineRecord } from '../src/plugins/offline/OfflineStore';
import { createIndexedDbStore as coordinated } from '../src/plugins/offline/CoordinatedOfflineStore';
import { createOfflineCoordinationStore } from '../src/plugins/offline/OfflineCoordinationStore';
import { LogLevel } from '../src/types';

const part = (index: number, acknowledged: boolean, time = Date.now()): OfflineRecord => ({
  logId: 'part-' + index, storedAt: time, capturedAt: time, bytes: 32, replayAttempts: 0, priority: 1,
  splitId: 'group', partDelivered: acknowledged ? true : undefined,
  log: { logId: 'part-' + index, timestamp: time, level: LogLevel.INFO, message: 'test',
    tags: { splitId: 'group', splitIndex: index, splitTotal: 3 } },
});

beforeEach(() => { vi.stubGlobal('indexedDB', new IDBFactory()); });
afterEach(() => { vi.unstubAllGlobals(); });

it.each(['browser', 'wechat'] as const)('distinguishes an empty %s store from a value-less exception', async vendor => {
  let calls = 0;
  const read = () => { if (++calls === 1) throw undefined; return null; };
  const fail = () => { throw undefined; };
  vi.stubGlobal('localStorage', { getItem: read, setItem: fail, removeItem: fail });
  const platform = vendor === 'browser' ? createBrowserAdapter() :
    createMiniAppAdapter('wechat', { getStorageSync: read, setStorageSync: fail, removeStorageSync: fail });
  const store = createKeyValueStore(platform, 'example');
  await expect(store.loadMeta()).rejects.toBeInstanceOf(Error);
  expect(calls).toBe(2);
  await expect(store.loadMeta()).resolves.toEqual([]);
  const storage = platform.storage;
  for (const write of [() => storage.setItem('k', 'v'), () => storage.removeItem('k')]) {
    expect(write).not.toThrow();
    expect(storage.consumeLastError?.()).toBeInstanceOf(Error);
    expect(storage.consumeLastError?.()).toBeUndefined();
  }
});

it.each([0, 1, 2, 3])('transfers %i acknowledged parts when coordination is first enabled', async count => {
  const name = 'handoff';
  const store = await createIndexedDbStore(name);
  const indices = [1, 2, 3];
  try { await store.putMany!(indices.map(i => part(i, i <= count))); }
  finally { store.close(); }
  const logger = new AemeathLogger({ enableConsole: false });
  const sent: string[] = [];
  const cross = new CrossTabDeliveryPlugin();
  const offline = new OfflinePersistencePlugin({ dbName: name, key: name, storage: 'indexeddb' });
  const upload = new UploadPlugin({
    cache: { enabled: false }, saveOnUnload: false,
    queue: { concurrency: 1, deduplicationDelay: 10, maxSize: Math.max(1, 3 - count) },
    onUpload: async log => { sent.push(log.logId); return { success: true }; },
  });
  try {
    logger.use(cross);
    logger.use(offline);
    logger.use(upload);
    await offline.whenReady();
    await vi.waitFor(() => {
      expect(cross.getStatus().state).toBe('active');
      expect(offline.getStatus().backend).toBe('indexeddb');
      expect(offline.getStatus().bytes).toBe(0);
    }, { timeout: 2000 });
    expect(sent.sort()).toEqual(indices.slice(count).map(i => 'part-' + i));
  } finally { logger.destroy(); }
});

it('rechecks the confirmed identity in the transaction before removing any row', async () => {
  const store = await coordinated('reused');
  const driver = createOfflineCoordinationStore(store);
  const before = part(1, true);
  try {
    for (const replacement of [part(1, false), part(1, true, before.capturedAt + 1)]) {
      await store.put(replacement);
      expect(await driver.deleteDelivered('test', before.logId, before)).toBe(false);
      expect(await store.get(replacement.logId)).toMatchObject({ capturedAt: replacement.capturedAt });
      expect(await driver.getSplitProgress('test', 'group')).toBeNull();
    }
  } finally { store.close(); }
});

it('never demotes a matching receipt when both stores contain the same part', async () => {
  const store = await coordinated('duplicate');
  const pending = part(1, false);
  try {
    await store.put(pending);
    await store.importLegacy!([{ ...pending, partDelivered: true }]);
    expect((await store.get(pending.logId))?.partDelivered).toBe(true);
    await createOfflineCoordinationStore(store).mergePendingRecords([pending]);
    expect((await store.get(pending.logId))?.partDelivered).toBe(true);
  } finally { store.close(); }
});

it('does not promote a legacy receipt over a live lease', async () => {
  const store = await coordinated('busy');
  const driver = createOfflineCoordinationStore(store);
  const proof = part(1, true);
  try {
    await store.put({ ...proof, state: 'leased', leaseToken: 'token', leaseOwner: 'owner',
      leaseUntil: Date.now() + 10_000, leaderEpoch: 1 });
    expect(await driver.deleteDelivered('test', proof.logId, proof)).toBe(false);
    expect((await store.get(proof.logId))?.leaseToken).toBe('token');
    expect(await driver.getSplitProgress('test', 'group')).toBeNull();
  } finally { store.close(); }
});
