import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AemeathLogger } from '../src/core/Logger';
import { createBrowserAdapter } from '../src/platform/browser';
import { createNoopAdapter } from '../src/platform/noop';
import { createMiniAppAdapter } from '../src/platform/miniapp';
import { UploadPlugin } from '../src/plugins/UploadPlugin';
import { OfflinePersistencePlugin } from '../src/plugins/OfflinePersistencePlugin';
import { createIndexedDbStore, createKeyValueStore } from '../src/plugins/offline/OfflineStore';
import { LogLevel } from '../src/types';
import * as root from '../src/singleton/index';
import * as mini from '../src/miniprogram';
import * as browser from '../src/browser/index';

const key = '__aemeath_offline__';
const cache = '__logger_upload_queue__';
const quiet = { enableConsole: false, errorCapture: false, browserApiErrors: false, performance: false };
const base = { ...quiet, network: { enabled: false } };
const upload = vi.fn(async () => ({ success: true as const }));

function record(id: string) {
  const now = Date.now();
  const log = { logId: id, timestamp: now, message: id, level: LogLevel.INFO };
  return { log, logId: id, storedAt: now, capturedAt: now, priority: 1, bytes: 128, replayAttempts: 0 };
}

function snapshot(id: string) {
  const { log, storedAt } = record(id);
  return JSON.stringify([{ log, priority: 1, retryCount: 0, timestamp: storedAt, cachedAt: storedAt }]);
}

function miniPlatform() {
  return createMiniAppAdapter('wechat', {
    getStorageSync: (name: string) => localStorage.getItem(name) ?? '',
    setStorageSync: (name: string, value: string) => localStorage.setItem(name, value),
    removeStorageSync: (name: string) => localStorage.removeItem(name),
  });
}

beforeEach(() => {
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  upload.mockClear();
  localStorage.clear();
});

afterEach(() => {
  root.resetAemeath();
  mini.resetAemeath();
  browser.destroy();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('local persistence opt-out', () => {
  it.each(['root', 'mini', 'iife'] as const)('purges both stores without installing upload (%s)', async entry => {
    const platform = entry === 'mini' ? miniPlatform() : createBrowserAdapter();
    if (entry === 'mini') vi.stubGlobal('indexedDB', undefined);
    const kv = createKeyValueStore(platform, key);
    await kv.put(record('previous-kv'));
    const db = entry === 'mini' ? undefined : await createIndexedDbStore('aemeath-offline');
    await db?.put(record('previous-idb'));
    localStorage.setItem(cache, snapshot('previous-cache'));
    const options = { ...quiet, platform, offlinePersistence: false };
    try {
      const logger = entry === 'mini' ? mini.initAemeath({ ...base, ...options })
        : entry === 'root' ? root.initAemeath({ ...base, ...options }) : browser.init(options);
      expect(logger.hasPlugin('upload')).toBe(false);
      expect(logger.hasPlugin('offline-persistence')).toBe(false);
      await vi.waitFor(async () => {
        expect(localStorage.getItem(cache)).toBeNull();
        expect(localStorage.getItem(key + ':index')).toBeNull();
        expect(localStorage.getItem(key + ':r:previous-kv')).toBeNull();
        if (db) expect(await db.loadMeta()).toEqual([]);
      });
    } finally {
      db?.close();
    }
  });

  it.each(['set', 'increment', 'fallback'] as const)('fences immediate re-enable after %s binding', async mode => {
    const platform = createBrowserAdapter();
    const kv = createKeyValueStore(platform, key);
    await kv.put(record('old'));
    const db = await createIndexedDbStore('aemeath-offline');
    await db.put(record('old-idb'));
    db.close();
    const custom = 'explicit-snapshot';
    localStorage.setItem(custom, snapshot('stale'));
    localStorage.setItem(cache, 'unrelated');
    if (mode === 'fallback') root.getAemeath();
    const logger = root.initAemeath({ ...base, platform, offlinePersistence: false, cache: { key: custom } });
    expect(localStorage.getItem(custom)).toBeNull();
    expect(localStorage.getItem(cache)).toBe('unrelated');
    if (mode === 'set') root.setUpload(upload);
    else root.initAemeath({ upload });
    expect(logger.hasPlugin('offline-persistence')).toBe(false);
    root.initAemeath({ offlinePersistence: true });
    const store = logger.getPluginInstance('offline-persistence') as OfflinePersistencePlugin;
    await store.whenReady();
    const sender = logger.getPluginInstance('upload') as UploadPlugin;
    await sender.flush();
    expect(upload).not.toHaveBeenCalled();
    expect(await kv.loadMeta()).toEqual([]);
    expect(store.getStatus().pending).toBe(0);
    logger.info('new');
    await sender.flush();
    expect(upload).toHaveBeenCalledOnce();
  });

  it('cleans a custom KV adapter even when it has no declared platform type', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const platform = createNoopAdapter();
    platform.storage = localStorage;
    const kv = createKeyValueStore(platform, key);
    await kv.put(record('custom'));
    root.initAemeath({ ...base, platform, offlinePersistence: false });
    root.resetAemeath();
    const next = root.initAemeath({ ...base, platform, upload });
    await (next.getPluginInstance('offline-persistence') as OfflinePersistencePlugin).whenReady();
    await (next.getPluginInstance('upload') as UploadPlugin).flush();
    expect(upload).not.toHaveBeenCalled();
    expect(await kv.get('custom')).toBeNull();
  });

  it('can remove KV records at quota without first writing a probe', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const platform = miniPlatform();
    const kv = createKeyValueStore(platform, key);
    await kv.put(record('at-quota'));
    const write = vi.spyOn(platform.storage, 'setItem').mockImplementation(() => {
      throw new Error('quota exceeded');
    });
    mini.initAemeath({ ...base, platform, offlinePersistence: false });
    await vi.waitFor(async () => expect(await kv.get('at-quota')).toBeNull());
    expect(write).not.toHaveBeenCalled();
    expect(localStorage.getItem(key + ':index')).toBeNull();
  });

  it('cleans the default store on cold IIFE opt-out even after using a custom store', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const platform = createBrowserAdapter();
    const previous = createKeyValueStore(platform, key);
    const custom = createKeyValueStore(platform, 'custom-kv');
    await previous.put(record('previous'));
    const logger = browser.init({ ...quiet, upload, offlinePersistence: { storage: 'localstorage', key: 'custom-kv' } });
    await (logger.getPluginInstance('offline-persistence') as OfflinePersistencePlugin).whenReady();
    await custom.put(record('custom'));
    browser.destroy();
    browser.init({ ...quiet, offlinePersistence: false });
    browser.destroy();
    const next = browser.init({ ...quiet, upload });
    await (next.getPluginInstance('offline-persistence') as OfflinePersistencePlugin).whenReady();
    await (next.getPluginInstance('upload') as UploadPlugin).flush();
    expect(upload).not.toHaveBeenCalled();
    expect(await previous.get('previous')).toBeNull();
    expect(await custom.get('custom')).toBeNull();
  });

  it('uses the configured IIFE keys on repeated opt-out before upload is bound', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const platform = createBrowserAdapter();
    const kv = createKeyValueStore(platform, 'configured');
    await kv.put(record('old'));
    localStorage.setItem('explicit', snapshot('old'));
    const unrelated = snapshot('unrelated');
    localStorage.setItem(cache, unrelated);
    browser.init({ ...quiet, cache: { key: 'explicit' }, offlinePersistence: { key: 'configured' } });
    browser.init({ offlinePersistence: false });
    expect(localStorage.getItem('explicit')).toBeNull();
    expect(localStorage.getItem(cache)).toBe(unrelated);
    await vi.waitFor(async () => expect(await kv.get('old')).toBeNull());
  });

  it('honors repeated IIFE opt-out on the original keys, even across immediate reinit', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const platform = createBrowserAdapter();
    const kv = createKeyValueStore(platform, 'original');
    const options = { storage: 'localstorage' as const, key: 'original' };
    const first = browser.init({ ...quiet, upload, cache: { key: 'custom' }, offlinePersistence: options });
    await (first.getPluginInstance('offline-persistence') as OfflinePersistencePlugin).whenReady();
    await kv.put(record('old'));
    const other = createKeyValueStore(platform, 'other');
    await other.put(record('other'));
    localStorage.setItem('custom', snapshot('emergency'));
    options.key = 'other';
    expect(browser.init({ offlinePersistence: false })).toBe(first);
    expect(first.hasPlugin('offline-persistence')).toBe(false);
    expect(localStorage.getItem('custom')).toBeNull();
    browser.destroy();
    const second = browser.init({ ...quiet, upload, cache: { key: 'custom' },
      offlinePersistence: { storage: 'localstorage', key: 'original' } });
    await (second.getPluginInstance('offline-persistence') as OfflinePersistencePlugin).whenReady();
    await (second.getPluginInstance('upload') as UploadPlugin).flush();
    expect(upload).not.toHaveBeenCalled();
    expect(await kv.get('old')).toBeNull();
    expect(await other.get('other')).not.toBeNull();
  });

  it('never deletes the cache or durable store of a different active logger', async () => {
    const other = new AemeathLogger({ enableConsole: false });
    try {
      const offline = new OfflinePersistencePlugin({ storage: 'localstorage' });
      other.use(offline).use(new UploadPlugin({ onUpload: upload }));
      await offline.whenReady();
      const kv = createKeyValueStore(other.platform, key);
      await kv.put(record('held'));
      const value = snapshot('held');
      localStorage.setItem(cache, value);
      root.initAemeath({ ...base, offlinePersistence: false });
      root.initAemeath({ upload, offlinePersistence: false });
      root.initAemeath({ offlinePersistence: false });
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(localStorage.getItem(cache)).toBe(value);
      expect(await kv.get('held')).not.toBeNull();
    } finally {
      other.destroy();
    }
  });

  it('excludes IIFE stores registered by an uninstall callback from the current purge', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const platform = createBrowserAdapter();
    const first = createKeyValueStore(platform, 'custom-one');
    const other = createKeyValueStore(platform, 'custom-two');
    const logger = browser.init({ ...quiet, upload, offlinePersistence: { key: 'custom-one' } });
    await (logger.getPluginInstance('offline-persistence') as OfflinePersistencePlugin).whenReady();
    await first.put(record('old'));
    await other.put(record('other'));
    let replaced = false;
    logger.on('plugin:uninstall', name => {
      if (name !== 'offline-persistence') return;
      browser.destroy();
      browser.init({ ...quiet, upload, offlinePersistence: { key: 'custom-two' } });
      browser.destroy();
      replaced = true;
    });
    browser.init({ offlinePersistence: false });
    expect(replaced).toBe(true);
    await vi.waitFor(async () => expect(await first.get('old')).toBeNull());
    expect(await other.get('other')).not.toBeNull();
  });

  it.each(['root', 'mini'] as const)('keeps the original purge target across reentrant reset (%s)', async entry => {
    vi.stubGlobal('indexedDB', undefined);
    const platform = entry === 'root' ? createBrowserAdapter() : miniPlatform();
    const init = (options: { offlinePersistence: false | { key: string }; upload?: typeof upload }) =>
      entry === 'root' ? root.initAemeath({ ...base, platform, ...options })
        : mini.initAemeath({ ...base, platform, ...options });
    const first = createKeyValueStore(platform, 'first');
    const other = createKeyValueStore(platform, 'other');
    const logger = init({ upload, offlinePersistence: { key: 'first' } });
    await (logger.getPluginInstance('offline-persistence') as OfflinePersistencePlugin).whenReady();
    await first.put(record('old'));
    await other.put(record('other'));
    let replacement: AemeathLogger | undefined;
    logger.on('plugin:uninstall', name => {
      if (name !== 'offline-persistence') return;
      if (entry === 'root') root.resetAemeath();
      else mini.resetAemeath();
      replacement = init({ offlinePersistence: { key: 'other' } });
    });
    const result = entry === 'root' ? root.initAemeath({ offlinePersistence: false })
      : mini.initAemeath({ platform, offlinePersistence: false });
    expect(replacement).toBeDefined();
    expect(result).toBe(replacement);
    await vi.waitFor(async () => expect(await first.get('old')).toBeNull());
    expect(await other.get('other')).not.toBeNull();
  });

  it('does not let mutable caller options retarget a later purge', async () => {
    vi.stubGlobal('indexedDB', undefined);
    const platform = createBrowserAdapter();
    const first = createKeyValueStore(platform, 'first');
    const other = createKeyValueStore(platform, 'other');
    await first.put(record('a'));
    await other.put(record('b'));
    const options = { storage: 'localstorage' as const, key: 'first' };
    root.initAemeath({ ...base, platform, offlinePersistence: options });
    options.key = 'other';
    root.initAemeath({ offlinePersistence: false });
    await vi.waitFor(async () => expect(await first.get('a')).toBeNull());
    expect(await other.get('b')).not.toBeNull();
  });
});

describe('initialization failure isolation', () => {
  it.each([{ key: 'unrelated' }, { enabled: false }, { ttl: 0 }])('discards failed mini cache settings %o', async option => {
    vi.stubGlobal('indexedDB', undefined);
    localStorage.setItem(cache, snapshot('current'));
    const separate = snapshot('other');
    localStorage.setItem('unrelated', separate);
    expect(() => mini.initAemeath({ cache: option } as never)).toThrow(TypeError);
    const logger = mini.initAemeath({ ...base, platform: miniPlatform(), upload });
    await (logger.getPluginInstance('offline-persistence') as OfflinePersistencePlugin).whenReady();
    const sender = logger.getPluginInstance('upload') as UploadPlugin;
    await sender.flush();
    await vi.waitFor(() => expect(upload).toHaveBeenCalledOnce());
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({ logId: 'current' }));
    expect(localStorage.getItem('unrelated')).toBe(separate);
  });
});
