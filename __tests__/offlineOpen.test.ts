import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { createIndexedDbStore, createOfflineStore, type OfflineRecord } from '../src/plugins/offline/OfflineStore';
import { createIndexedDbStore as createCoordinatedStore, createOfflineStore as createCoordinatedOfflineStore } from '../src/plugins/offline/CoordinatedOfflineStore';
import { clearDormantCoordinatedDatabase } from '../src/plugins/offline/OfflineProtocol';
import { CrashStore } from '../src/plugins/crash/CrashStore';
import { createBrowserAdapter } from '../src/platform/browser';
import { LogLevel } from '../src/types';

function harness() {
  vi.useFakeTimers();
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
    removeItem: (key: string) => { values.delete(key); },
  };
  const db = {
    objectStoreNames: { contains: vi.fn(() => true) },
    createObjectStore: vi.fn(), transaction: vi.fn(), close: vi.fn(),
    onversionchange: null,
  };
  const tx = { abort: vi.fn() };
  const request = {
    result: db as typeof db | undefined,
    transaction: tx,
    error: null as Error | null,
    onupgradeneeded: null as null | (() => void),
    onsuccess: null as null | (() => void),
    onerror: null as null | (() => void),
    onblocked: null as null | (() => void),
  };
  const open = vi.fn(() => request);
  vi.stubGlobal('indexedDB', { open });
  vi.stubGlobal('localStorage', storage);
  return { db, tx, request, open, storage };
}

const faults = [
  'upgrade-missing', 'upgrade-getter', 'upgrade-contains', 'upgrade-create',
  'upgrade-transaction-getter', 'success-missing', 'success-getter',
  'success-contains', 'success-transaction', 'success-versionchange',
  'open-throws', 'request-error', 'error-getter', 'blocked', 'timeout',
] as const;

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('offline IndexedDB open callback boundary', () => {
  for (const allowFallback of [true, false]) {
    it.each(faults)('%s settles immediately and preserves its cause (fallback=' + allowFallback + ')', async fault => {
      const h = harness();
      const cause = new Error('original ' + fault);
      const thrown = () => { throw cause; };
      if (fault.endsWith('-missing')) h.request.result = undefined;
      if (fault === 'upgrade-getter' || fault === 'success-getter') Object.defineProperty(h.request, 'result', { configurable: true, get: thrown });
      if (fault.endsWith('-contains')) h.db.objectStoreNames.contains.mockImplementation(thrown);
      if (fault === 'upgrade-create') {
        h.db.objectStoreNames.contains.mockReturnValue(false);
        h.db.createObjectStore.mockImplementation(thrown);
      }
      if (fault === 'upgrade-transaction-getter') Object.defineProperty(h.request, 'transaction', { get: thrown });
      if (fault === 'success-transaction') Object.defineProperty(h.db, 'transaction', { value: undefined });
      if (fault === 'success-versionchange') Object.defineProperty(h.db, 'onversionchange', { set: thrown });
      if (fault === 'open-throws') h.open.mockImplementation(thrown);
      if (fault === 'request-error') h.request.error = cause;
      if (fault === 'error-getter') Object.defineProperty(h.request, 'error', { get: thrown });
      const onFallback = vi.fn();
      let state = 'pending';
      let result: unknown;
      const task = createOfflineStore({
        platform: createBrowserAdapter(), preference: 'auto', dbName: 'open-failure', keyPrefix: 'open-failure', allowFallback, onFallback,
      }).then(store => { state = store.backend; result = store; }, error => { state = 'rejected'; result = error; });
      // Invoke the exact callbacks installed by production code, after its Promise executor returned.
      expect(() => {
        if (fault.startsWith('upgrade-')) h.request.onupgradeneeded!();
        else if (fault.startsWith('success-')) h.request.onsuccess!();
        else if (fault === 'request-error' || fault === 'error-getter') h.request.onerror!();
        else if (fault === 'blocked') h.request.onblocked!();
        else if (fault === 'timeout') vi.advanceTimersByTime(3000);
      }).not.toThrow();
      for (let i = 0; i < 20; i++) await Promise.resolve();
      expect(state).toBe(allowFallback ? 'localstorage' : 'rejected');
      await task;
      expect(onFallback).toHaveBeenCalledTimes(1);
      const reason = onFallback.mock.calls[0]![1];
      if (fault.endsWith('-missing') || fault === 'success-transaction') expect(reason).toBeInstanceOf(Error);
      else if (fault === 'blocked' || fault === 'timeout') expect(reason.message).toMatch(/blocked|timed out/);
      else expect(reason).toBe(cause);
      if (!allowFallback) expect(result).toBe(reason);
      expect(vi.getTimerCount()).toBe(0);
      if (!fault.endsWith('-missing') && !fault.endsWith('-getter') && fault !== 'open-throws') expect(h.db.close).toHaveBeenCalled();
      if (fault !== 'open-throws' && fault !== 'upgrade-transaction-getter') expect(h.tx.abort).toHaveBeenCalled();
    });
  }

  it.each(['blocked', 'error', 'timeout', 'upgrade'] as const)('cleans late callbacks after %s without schema mutation or another completion', async fault => {
    const h = harness();
    const cause = new Error('first failure');
    const outcome = createIndexedDbStore('late').catch(error => error);
    if (fault === 'blocked') h.request.onblocked!();
    if (fault === 'error') { h.request.error = cause; h.request.onerror!(); }
    if (fault === 'timeout') vi.advanceTimersByTime(3000);
    if (fault === 'upgrade') {
      h.db.createObjectStore.mockImplementation(() => { throw cause; });
      h.db.objectStoreNames.contains.mockReturnValue(false);
      expect(() => h.request.onupgradeneeded!()).not.toThrow();
    }
    const original = await outcome;
    h.db.objectStoreNames.contains.mockReturnValue(false);
    h.db.createObjectStore.mockClear();
    h.db.close.mockClear();
    h.tx.abort.mockClear();
    expect(() => { h.request.onupgradeneeded!(); h.request.onsuccess!(); h.request.onerror!(); }).not.toThrow();
    expect(h.db.createObjectStore).not.toHaveBeenCalled();
    expect(h.db.close).toHaveBeenCalled();
    expect(h.tx.abort).toHaveBeenCalled();
    expect(await outcome).toBe(original);
    Object.defineProperty(h.request, 'result', { get: () => { throw new Error('late getter'); } });
    h.tx.abort.mockImplementation(() => { throw new Error('abort cleanup'); });
    h.db.close.mockImplementation(() => { throw new Error('close cleanup'); });
    expect(() => { h.request.onupgradeneeded!(); h.request.onsuccess!(); h.request.onerror!(); }).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retains the upgrade handle if a later result getter fails; cleanup cannot replace the cause', async () => {
    const h = harness();
    const cause = new Error('success getter');
    const outcome = createIndexedDbStore('cached').catch(error => error);
    h.request.onupgradeneeded!();
    Object.defineProperty(h.request, 'result', { get: () => { throw cause; } });
    h.tx.abort.mockImplementation(() => { throw new Error('cleanup'); });
    h.db.close.mockImplementation(() => { throw new Error('cleanup'); });
    expect(() => h.request.onsuccess!()).not.toThrow();
    expect(await outcome).toBe(cause);
    expect(h.db.close).toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not close a successfully handed-off connection on duplicate events', async () => {
    const h = harness();
    const task = createIndexedDbStore('success');
    h.request.onsuccess!();
    const store = await task;
    h.request.onsuccess!(); h.request.onerror!(); h.request.onblocked!(); h.request.onupgradeneeded!();
    expect(h.db.close).not.toHaveBeenCalled();
    expect(h.tx.abort).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    store.close();
    expect(h.db.close).toHaveBeenCalledTimes(1);
  });

  it('falls back to noop when KV silently fails; exact IndexedDB clear still rejects', async () => {
    const h = harness();
    h.storage.setItem.mockImplementation(() => {});
    const cause = new Error('open failed');
    h.open.mockImplementation(() => { throw cause; });
    const options = { platform: createBrowserAdapter(), preference: 'indexeddb' as const, dbName: 'exact', keyPrefix: 'exact' };
    const store = await createOfflineStore(options);
    expect(store.backend).toBe('noop');
    await expect(store.put({} as OfflineRecord)).rejects.toThrow('unavailable');
    await expect(createOfflineStore({ ...options, allowFallback: false }).then(store => store.clear())).rejects.toBe(cause);
  });

  it('creates, reopens, reads, deletes, loads metadata and clears records', async () => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    const record: OfflineRecord = {
      logId: 'normal', storedAt: 1, capturedAt: 1, priority: 1, bytes: 32, replayAttempts: 0,
      log: { logId: 'normal', level: LogLevel.ERROR, message: 'normal', timestamp: 1 },
    };
    let store = await createIndexedDbStore('normal');
    await store.put(record);
    store.close();
    store = await createIndexedDbStore('normal');
    expect(await store.get('normal')).toEqual(record);
    expect(await store.loadMeta()).toMatchObject([{ logId: 'normal' }]);
    await store.delete('normal');
    expect(await store.get('normal')).toBeNull();
    await store.put(record);
    await store.clear();
    expect(await store.loadMeta()).toEqual([]);
    store.close();
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.deleteDatabase('normal');
      request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('connection leaked'));
    });
  });
});

// These are separate consumers, not substitutes for the default-store regressions.
describe.each(['coordinated', 'purge', 'crash'] as const)('%s open boundary', consumer => {
  const consumerFaults = consumer === 'crash'
    ? ['upgrade-getter', 'success-getter', 'success-missing'] as const
    : ['upgrade-getter', 'success-getter', 'success-missing', 'timeout'] as const;
  it.each(consumerFaults)('%s cannot escape or hang', async fault => {
    const h = harness();
    const cause = new Error('original callback failure');
    if (fault.endsWith('-getter')) Object.defineProperty(h.request, 'result', { get: () => { throw cause; } });
    if (fault.endsWith('-missing')) h.request.result = undefined;
    const create = () => consumer === 'coordinated' ? createCoordinatedStore('other')
      : consumer === 'purge' ? clearDormantCoordinatedDatabase('other', 'namespace')
      : new CrashStore(indexedDB, 'other', 'scope').open();
    let reason: unknown;
    const task = create().catch(error => { reason = error; });
    expect(() => {
      if (fault.startsWith('upgrade')) Reflect.apply(h.request.onupgradeneeded!, h.request, [{ oldVersion: 0 }]);
      else if (fault.startsWith('success')) h.request.onsuccess!();
      else vi.advanceTimersByTime(3000);
    }).not.toThrow();
    for (let i = 0; i < 20; i++) await Promise.resolve();
    expect(reason).toBeInstanceOf(Error);
    if (fault.endsWith('-getter')) expect(reason).toBe(cause);
    await task;
    expect(vi.getTimerCount()).toBe(0);
    expect(() => {
      Reflect.apply(h.request.onupgradeneeded!, h.request, [{ oldVersion: 0 }]);
      h.request.onsuccess!(); h.request.onerror!();
    }).not.toThrow();
    expect(h.db.createObjectStore).not.toHaveBeenCalled();
  });
});

describe('legacy migration open boundary', () => {
  it.each(['upgrade-getter', 'success-getter', 'success-missing'] as const)('%s rejects exact backend migration without leaking the coordinated handle', async fault => {
    const h = harness();
    vi.useRealTimers();
    const factory = new IDBFactory();
    const cause = new Error('legacy result unavailable');
    if (fault.endsWith('-getter')) Object.defineProperty(h.request, 'result', { get: () => { throw cause; } });
    else h.request.result = undefined;
    vi.stubGlobal('indexedDB', {
      open: (name: string, version?: number) => name === 'legacy-open'
        ? h.request : factory.open(name, version),
    });
    let reason: unknown;
    const task = createCoordinatedOfflineStore({
      platform: createBrowserAdapter(), preference: 'indexeddb', dbName: 'legacy-open',
      keyPrefix: 'legacy', allowFallback: false,
    }).catch(error => { reason = error; });
    await vi.waitFor(() => expect(h.request.onsuccess).toBeTypeOf('function'));
    expect(() => {
      if (fault.startsWith('upgrade')) Reflect.apply(h.request.onupgradeneeded!, h.request, [{ oldVersion: 0 }]);
      else h.request.onsuccess!();
    }).not.toThrow();
    await task;
    if (fault.endsWith('-getter')) expect(reason).toBe(cause);
    else expect(reason).toBeInstanceOf(Error);
    await new Promise<void>((resolve, reject) => {
      const request = factory.deleteDatabase('legacy-open-aemeath-delivery-v2');
      request.onsuccess = () => resolve(); request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('coordinated migration connection leaked'));
    });
  });
});

describe('CrashStore compatibility with the published worker contract', () => {
  it.each(['blocked', 'error'] as const)('preserves the published %s status reason', async event => {
    const h = harness();
    h.request.error = new Error('native request error');
    const result = new CrashStore(indexedDB, 'compatibility', 'scope').open().catch(error => error);
    if (event === 'blocked') h.request.onblocked!(); else h.request.onerror!();
    expect((await result).message).toBe(event === 'blocked' ? 'indexeddb-blocked' : 'indexeddb-open-failed');
  });

  it('keeps the existing worker-owned timeout instead of adding a 3-second deadline', async () => {
    const h = harness();
    let pending = true;
    const result = new CrashStore(indexedDB, 'compatibility', 'scope').open().catch(error => error).finally(() => { pending = false; });
    await vi.advanceTimersByTimeAsync(3001);
    expect(pending).toBe(true);
    h.request.onerror!();
    await result;
    expect(vi.getTimerCount()).toBe(0);
  });
});
