import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createNoopAdapter } from '../src/platform/noop';
import { LogLevel } from '../src/types';
import {
  createKeyValueStore, createIndexedDbStore, type OfflineRecord,
} from '../src/plugins/offline/OfflineStore';
import {
  createIndexedDbStore as coordinated, createOfflineStore as fallback,
} from '../src/plugins/offline/CoordinatedOfflineStore';
import { createOfflineCoordinationStore } from '../src/plugins/offline/OfflineCoordinationStore';

const row = (logId: string, time = 10): OfflineRecord => ({
  logId, storedAt: time, capturedAt: time, priority: 1, bytes: 50, replayAttempts: 0,
  log: { logId, message: 'message' + time, level: LogLevel.INFO, timestamp: time },
});

function memory() {
  const platform = createNoopAdapter();
  const data = new Map<string, string>();
  const storage = platform.storage;
  storage.getItem = key => data.get(key) ?? null;
  storage.setItem = (key, value) => { data.set(key, value); };
  storage.removeItem = key => { data.delete(key); };
  return { data, platform, storage, open: () => createKeyValueStore(platform, 'test') };
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
});

describe('offline storage invariants', () => {
  it('indexes the last write once per id in both backends and after reopening KV', async () => {
    const { open } = memory();
    const kv = open();
    const idb = await createIndexedDbStore('local');
    try {
      const batch = [row('a'), row('b'), row('a', 30)];
      await idb.putMany!(batch);
      await kv.putMany!(batch);
      expect(await open().get('a')).toEqual(await idb.get('a'));
      expect(await open().loadMeta()).toHaveLength(2);
      expect((await open().loadMeta()).find(m => m.logId === 'a')?.capturedAt).toBe(30);
    } finally { idb.close(); }
  });

  it('reads a preexisting duplicate index without mutating storage on read', async () => {
    const { data, open } = memory();
    const duplicates = JSON.stringify([row('a'), row('b'), row('a', 30)]);
    data.set('test:index', duplicates);
    expect((await open().loadMeta()).map(m => m.capturedAt)).toEqual([10, 30]);
    expect(data.get('test:index')).toBe(duplicates);
    await open().put(row('c'));
    expect(JSON.parse(data.get('test:index')!)).toHaveLength(3);
  });

  it('does not publish a duplicate batch or overwrite unrelated bodies on failed commit', async () => {
    const { data, storage, open } = memory();
    const kv = open();
    await kv.put(row('a'));
    const before = new Map(data);
    const error = Error('write failed');
    const write = storage.setItem;
    storage.setItem = (key, value) => {
      write(key, value);
      if (key === 'test:index') throw error;
    };
    await expect(kv.putMany!([row('a', 20), row('b'), row('a', 30)])).rejects.toBe(error);
    expect(data).toEqual(before);
  });

  it.each([undefined, null, false, 0, ''])('retains the first thrown value (%s) and retries clear', async reason => {
    const { data, storage, open } = memory();
    const kv = open();
    await kv.putMany!([row('a'), row('b'), row('c')]);
    const remove = storage.removeItem;
    storage.removeItem = key => {
      if (key === 'test:r:a') throw reason;
      if (key === 'test:r:b') throw Error('second');
      remove(key);
    };
    await expect(kv.clear()).rejects.toBe(reason);
    expect((await open().loadMeta()).map(m => m.logId)).toEqual(['a', 'b']);
    storage.removeItem = remove;
    await open().clear();
    expect(data.size).toBe(0);
  });

  it('keeps an unconfirmed clear retryable when an adapter throws undefined', async () => {
    const { storage, open } = memory();
    const kv = open();
    await kv.put(row('a'));
    storage.removeItem = () => { throw undefined; };
    await expect(kv.clear()).rejects.toBeUndefined();
    expect(await open().get('a')).toEqual(row('a'));
  });

  it('does not treat an uncertain index as a new queue', async () => {
    const { storage, open, data } = memory();
    const read = storage.getItem;
    let calls = 0;
    storage.getItem = key => {
      if (key === 'test:index' && ++calls === 1) throw undefined;
      return read(key);
    };
    await expect(open().put(row('a'))).rejects.toBeUndefined();
    expect(calls).toBe(2);
    expect(data.size).toBe(0);
  });

  it('recovers when the second read has a real value', async () => {
    const { storage, open } = memory();
    await open().put(row('a'));
    const read = storage.getItem;
    let retry = false;
    storage.getItem = key => {
      if (!retry) { retry = true; throw undefined; }
      return read(key);
    };
    expect(await open().loadMeta()).toHaveLength(1);
  });

  it('uses legacy KV semantics on fallback, without a coordination namespace', async () => {
    const { platform, open, data } = memory();
    const store = await fallback({ platform, keyPrefix: 'test', dbName: 'db', preference: 'localstorage' });
    await store.put(row('a'));
    expect(await open().get('a')).toEqual(row('a'));
    expect([...data.keys()].sort()).toEqual(['test:index', 'test:r:a']);
    expect(() => createOfflineCoordinationStore(store)).toThrow(/requires an IndexedDB/);
  });

  it('preserves split acknowledgements in metadata on legacy import', async () => {
    const store = await coordinated('strong');
    const record = row('a');
    const split = { ...record, splitId: 'batch', partDelivered: true as const,
      log: { ...record.log, tags: { splitId: 'batch', splitIndex: 1, splitTotal: 2 } } };
    try {
      await store.importLegacy!([split]);
      expect(await store.get('a')).toMatchObject({ partDelivered: true });
      expect(await store.loadMeta()).toMatchObject([{ partDelivered: true }]);
    } finally { store.close(); }
  });

  it('rejects receipts without a split id on both import and live handoff', async () => {
    const store = await coordinated('proof');
    try {
      const broken = { ...row('b'), partDelivered: true as const };
      await expect(store.importLegacy!([broken])).rejects.toThrow(/invalid/);
      await expect(createOfflineCoordinationStore(store).mergePendingRecords([broken])).rejects.toThrow(/invalid/);
    } finally { store.close(); }
  });

  it('keeps each coordinated merge atomic if one identity conflicts', async () => {
    const store = await coordinated('strong');
    try {
      await store.put(row('a'));
      const driver = createOfflineCoordinationStore(store);
      for (const run of [store.importLegacy!, driver.mergePendingRecords]) {
        await expect(run([row('b'), row('a', 11)])).rejects.toThrow(/conflicts/);
        expect(await store.get('b')).toBeNull();
        await expect(run([row('c'), row('c')])).rejects.toThrow(/duplicate/);
      }
    } finally { store.close(); }
  });
});

it.each(['write', 'import', 'handoff'])('aborts a partial %s without an orphaned request rejection', async mode => {
  const store = await coordinated('partial-' + mode);
  try {
    const apply = mode === 'write' ? store.putMany! : mode === 'import'
      ? store.importLegacy! : createOfflineCoordinationStore(store).mergePendingRecords;
    const broken = Object.assign(row('b'), { uncloneable: () => false });
    await expect(apply([row('a'), broken])).rejects.toMatchObject({ name: 'DataCloneError' });
    expect(await store.get('a')).toBeNull();
    expect(await store.get('b')).toBeNull();
    await store.put(row('c'));
    expect(await store.get('c')).toMatchObject(row('c'));
  } finally { store.close(); }
});
