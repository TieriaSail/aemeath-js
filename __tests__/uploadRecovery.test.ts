import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AemeathLogger } from '../src/core/Logger';
import { UploadPlugin, type UploadResult } from '../src/plugins/UploadPlugin';
import { OfflinePersistencePlugin, type OfflinePersistencePluginOptions } from '../src/plugins/OfflinePersistencePlugin';
import { CrossTabDeliveryPlugin } from '../src/plugins/CrossTabDeliveryPlugin';
import { SubmissionPlugin } from '../src/plugins/SubmissionPlugin';
import { LogLevel, type LogEntry } from '../src/types';
import * as stores from '../src/plugins/offline/OfflineStore';

const cacheKey = 'queue-snapshot';
const hide = () => window.dispatchEvent(new Event('pagehide'));
const cache = (): LogEntry[] => JSON.parse(localStorage.getItem(cacheKey) ?? '[]')
  .map((item: { log: LogEntry }) => item.log);
const ids = () => cache().map(entry => entry.logId);
const wait = (ms = 20) => new Promise<void>(resolve => setTimeout(resolve, ms));
const settle = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
const success = { success: true } as const;

describe('upload recovery ownership', () => {
  let logger: AemeathLogger;
  let upload: UploadPlugin;
  let offline: OfflinePersistencePlugin;
  let seen: LogEntry[];
  let finish: Map<string, (result: UploadResult) => void>;
  let dbName: string;
  let cacheTtl: number | undefined;

  function start(options?: OfflinePersistencePluginOptions, concurrency = 2) {
    logger = new AemeathLogger({ enableConsole: false });
    seen = [];
    finish = new Map();
    upload = new UploadPlugin({
      cache: { key: cacheKey, ttl: cacheTtl }, queue: { concurrency, deduplicationDelay: 10 },
      onUpload: entry => new Promise<UploadResult>(resolve => {
        seen.push(entry);
        finish.set(entry.message, resolve);
      }),
    });
    if (options) {
      offline = new OfflinePersistencePlugin({ dbName, key: dbName, ...options });
      logger.use(offline);
    }
    logger.use(upload);
  }

  function restart(minutes: number, options?: OfflinePersistencePluginOptions) {
    const snapshot = localStorage.getItem(cacheKey);
    logger.destroy();
    if (snapshot === null) localStorage.removeItem(cacheKey);
    else localStorage.setItem(cacheKey, snapshot);
    const now = Date.now() + minutes * 60000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    start(options);
  }

  beforeEach(() => {
    cacheTtl = undefined;
    dbName = 'recovery-' + Math.random();
    vi.stubGlobal('indexedDB', new IDBFactory());
  });

  afterEach(() => {
    logger?.destroy();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(['first', 'second'])('retains the other in-flight record after %s succeeds', async message => {
    start({ strategy: 'on-failure' });
    await offline.whenReady();
    logger.info('first');
    logger.info('second');
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    hide();
    expect(ids()).toEqual(seen.map(entry => entry.logId));
    const other = seen.find(entry => entry.message !== message)!;
    finish.get(message)!(success);
    await wait();
    expect(upload.getQueueStatus().inFlight).toBe(1);
    expect(ids()).toEqual([other.logId]);
    restart(5, { strategy: 'on-failure' });
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual([other.logId]));
    await wait();
    expect(ids()).toEqual([other.logId]);
    finish.get(other.message)!(success);
    await wait();
    expect(ids()).toEqual([]);
  });

  it('keeps a snapshot across a queued timer, resume and another enqueue', async () => {
    start(undefined, 1);
    logger.info('active');
    void upload.flush();
    await settle();
    expect(seen).toHaveLength(1);
    const id = seen[0]!.logId;
    hide();
    expect(ids()).toEqual([id]);
    await wait();
    expect(ids()).toEqual([id]);
    window.dispatchEvent(new Event('pageshow'));
    logger.info('waiting');
    await wait();
    expect(ids()).toContain(id);
    restart(5);
    expect(seen.map(entry => entry.logId)).toContain(id);
  });

  it('flushes a pending empty snapshot synchronously on a repeated exit', async () => {
    start();
    logger.info('done');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    hide();
    expect(ids()).toHaveLength(1);
    finish.get('done')!(success);
    await settle();
    expect(upload.getQueueStatus().inFlight).toBe(0);
    hide();
    expect(ids()).toEqual([]);
    restart(5);
    expect(seen).toHaveLength(0);
  });

  it('preserves a fresh entry while confirming an older transfer', async () => {
    start();
    logger.info('from cache');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    hide();
    restart(1);
    expect(upload.beginRecoveryCacheTransfer()).toHaveLength(1);
    logger.info('fresh');
    hide();
    upload.confirmRecoveryCacheTransfer();
    expect(cache().map(entry => entry.message)).toEqual(['fresh']);
  });

  it.each([61, 1440])('recovers a committed request after %i minutes', async minutes => {
    const options = { strategy: 'before-send' } as const;
    start(options);
    const plugin = new SubmissionPlugin();
    logger.use(plugin);
    const ticket = plugin.submit('info', 'unconfirmed');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    const id = seen[0]!.logId;
    expect(ticket.getSnapshot().stage).toBe('persisted');
    expect(offline.getStatus().pending).toBe(1);
    hide();
    expect(ids()).toEqual([]);
    restart(minutes, options);
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual([id]));
    finish.get('unconfirmed')!(success);
    await vi.waitFor(() => expect(offline.getStatus().pending).toBe(0));
  });

  it('holds transport until commit and keeps an emergency snapshot during the write', async () => {
    const store = await stores.createIndexedDbStore(dbName);
    const put = store.put.bind(store);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(store, 'put').mockImplementation(async record => { await gate; await put(record); });
    vi.spyOn(stores, 'createOfflineStore').mockResolvedValueOnce(store);
    start({ strategy: 'before-send' });
    logger.info('delayed');
    void upload.flush();
    await vi.waitFor(() => expect(store.put).toHaveBeenCalled());
    expect(seen).toHaveLength(0);
    expect(offline.getStatus()).toMatchObject({ buffered: 1, pending: 0 });
    hide();
    const [id] = ids();
    expect(id).toBeTruthy();
    release();
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual([id]));
    hide();
    expect(ids()).toEqual([]);
  });

  it.each(['indexeddb', 'localstorage'] as const)('commits full splits and resumes only unconfirmed parts in %s', async storage => {
    const options = { strategy: 'before-send', storage } as const;
    start(options);
    await offline.whenReady();
    const parts = [1, 2].map(index => ({
      logId: 'part-' + index, message: 'part-' + index, timestamp: Date.now(), level: 'info',
      tags: { splitId: 'parts', splitIndex: index, splitTotal: 2 },
    } as LogEntry));
    upload.requeue(parts);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(offline.getStatus().pending).toBe(2);
    finish.get(seen[0]!.message)!(success);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    const pending = seen[1]!.logId;
    await offline.whenReady();
    expect(offline.getStatus().pending).toBe(1);
    hide();
    expect(ids()).toEqual([]);
    restart(1440, options);
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual([pending]));
    finish.get(seen[0]!.message)!(success);
    await vi.waitFor(() => expect(offline.getStatus().bytes).toBe(0));
  });

  it('does not classify a storage quota failure as rejection of the live submission', async () => {
    start({ strategy: 'before-send', maxTotalBytes: 1 });
    const notices: string[] = [];
    logger.on('delivery:persistence-unavailable', event => notices.push(event.reason));
    const plugin = new SubmissionPlugin();
    logger.use(plugin);
    const ticket = plugin.submit('info', 'quota');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(notices).toContain('before-send-unavailable');
    expect(ticket.getSnapshot()).toMatchObject({ stage: 'memory', final: false });
    hide();
    expect(ids()).toEqual([seen[0]!.logId]);
    finish.get('quota')!(success);
    await vi.waitFor(() => expect(ticket.getSnapshot().stage).toBe('delivered'));
  });

  it('never bypasses a committed server deadline with a stale duplicate cache record', async () => {
    const options = { strategy: 'before-send' } as const;
    start(options);
    logger.info('retry');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    const entry = seen[0]!;
    const now = Date.now();
    finish.get('retry')!({ success: false, shouldRetry: true, retryReason: 'server', retryAfterMs: 600000 });
    await wait(60);
    await offline.whenReady();
    localStorage.setItem(cacheKey, JSON.stringify([{ log: entry, priority: 10, timestamp: now, cachedAt: now, retryCount: 0 }]));
    restart(1, options);
    await offline.whenReady();
    await wait(50);
    expect(seen).toHaveLength(0);
    expect(offline.getStatus().pending).toBe(1);
  });

  it('sends nothing through a paused callback after a persistence listener changes the binding', async () => {
    start({ strategy: 'before-send' });
    logger.on('delivery:persisted', () => upload.setOnUpload(null));
    logger.info('pause');
    await vi.waitFor(() => expect(offline.getStatus().pending).toBe(1));
    expect(seen).toHaveLength(0);
    const sent: string[] = [];
    upload.setOnUpload(async entry => { sent.push(entry.logId); return success; });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await vi.waitFor(() => expect(offline.getStatus().pending).toBe(0));
  });

  it('keeps the last good snapshot when a new write fails and reports the failure', async () => {
    start();
    const events: string[] = [];
    logger.on('delivery:persistence-unavailable', event => events.push(event.reason));
    logger.info('saved');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    hide();
    const previous = ids();
    logger.info('newer');
    vi.mocked(localStorage.setItem).mockImplementationOnce(() => { throw new Error('unavailable'); });
    expect(hide).not.toThrow();
    expect(ids()).toEqual(previous);
    expect(events).toEqual(['upload-cache-write-failed']);
  });

  it('persists the next queued record even while the previous transport is unresolved', async () => {
    start({ strategy: 'before-send' }, 1);
    logger.info('slow');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    logger.info('next');
    await vi.waitFor(() => expect(offline.getStatus().pending).toBe(2));
    expect(seen).toHaveLength(1);
    hide();
    expect(ids()).toEqual([]);
  });

  it('does not evict an active durable request to make room for another', async () => {
    start({ strategy: 'before-send', maxEntries: 1 });
    logger.info('owner');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    logger.info('other');
    await wait(40);
    expect(offline.getStatus().items.map(entry => entry.logId)).toEqual([seen[0]!.logId]);
    hide();
    expect(cache().map(entry => entry.message)).toEqual(['other']);
  });

  it('sends a committed coordinated record only through the leased path', async () => {
    const cross = new CrossTabDeliveryPlugin();
    logger = new AemeathLogger({ enableConsole: false });
    const attempts: Array<number | undefined> = [];
    upload = new UploadPlugin({
      onUpload: async entry => { attempts.push(entry.deliveryAttempt); return success; },
      queue: { deduplicationDelay: 0 }, cache: { key: cacheKey },
    });
    offline = new OfflinePersistencePlugin({ dbName, key: dbName, strategy: 'before-send' });
    logger.use(cross).use(upload).use(offline);
    await vi.waitFor(() => expect(cross.getStatus().state).toBe('active'));
    logger.info('coordinated');
    await vi.waitFor(() => expect(attempts).toEqual([1]), { timeout: 2500 });
    await vi.waitFor(() => expect(offline.getStatus().pending).toBe(0));
    expect(ids()).toHaveLength(0);
  });

  it('drops only the rejected item and retains the other live request', async () => {
    start({ strategy: 'on-failure' });
    logger.info('reject');
    logger.info('keep');
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    hide();
    finish.get('reject')!({ success: false, shouldRetry: false });
    await wait();
    expect(ids()).toEqual([seen[1]!.logId]);
    restart(5, { strategy: 'on-failure' });
    await vi.waitFor(() => expect(seen.map(entry => entry.message)).toEqual(['keep']));
  });

  it('continues in memory with an observable unavailable backend', async () => {
    vi.spyOn(stores, 'createOfflineStore').mockResolvedValueOnce(stores.createNoopStore());
    start({ strategy: 'before-send' });
    const reasons: string[] = [];
    logger.on('delivery:persistence-unavailable', ({ reason }) => reasons.push(reason));
    expect(() => logger.info('fallback')).not.toThrow();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(reasons).toContain('before-send-unavailable');
    expect(offline.getStatus().pending).toBe(0);
    hide();
    expect(ids()).toEqual([seen[0]!.logId]);
  });

  it('retains an offline retry across a day with the default policy', async () => {
    start({});
    logger.info('offline');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    const first = seen[0]!;
    finish.get('offline')!({ success: false, shouldRetry: true, retryReason: 'network' });
    await vi.waitFor(() => expect(offline.getStatus().pending).toBe(1));
    hide();
    expect(ids()).toEqual([]);
    restart(1440, {});
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual([first.logId]));
  });

  it('keeps the upload path usable if an IndexedDB write stalls and settles after success', async () => {
    const store = await stores.createIndexedDbStore(dbName);
    const put = store.put.bind(store);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(store, 'put').mockImplementation(async record => { await gate; await put(record); });
    vi.spyOn(stores, 'createOfflineStore').mockResolvedValueOnce(store);
    start({ strategy: 'before-send' });
    await offline.whenReady();
    const reasons: string[] = [];
    logger.on('delivery:persistence-unavailable', ({ reason }) => reasons.push(reason));
    vi.useFakeTimers();
    try {
      logger.info('late');
      void upload.flush();
      await vi.advanceTimersByTimeAsync(3100);
      expect(seen).toHaveLength(1);
      expect(reasons).toContain('before-send-timeout');
      finish.get('late')!(success);
      await settle();
    } finally {
      vi.useRealTimers();
      release();
    }
    await offline.whenReady();
    expect(await store.loadMeta()).toEqual([]);
    expect(offline.getStatus()).toMatchObject({ pending: 0, buffered: 0 });
  });

  it('preserves a whole emergency group until every member has a recovery path', async () => {
    start({ strategy: 'on-failure' });
    await offline.whenReady();
    const parts = [1, 2].map(n => ({
      level: 'info', timestamp: Date.now(), logId: 'fragment-' + n, message: 'fragment-' + n,
      tags: { splitId: 'group', splitIndex: n, splitTotal: 2 },
    } as LogEntry));
    upload.requeue(parts);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    logger.emit('upload:retry-scheduled', {
      log: parts[0]!, reason: 'server', nextAttemptAt: Date.now() + 1000,
    });
    await offline.whenReady();
    expect(offline.getStatus().pending).toBe(1);
    hide();
    expect(ids().sort()).toEqual(parts.map(part => part.logId));
  });

  it('cleans confirmed split proofs on terminal refusal of a later part', async () => {
    start({ strategy: 'before-send' });
    upload.requeue([1, 2].map(n => ({
      level: 'info', timestamp: Date.now(), logId: 'member-' + n, message: 'member-' + n,
      tags: { splitId: 'sequence', splitIndex: n, splitTotal: 2 },
    } as LogEntry)));
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    finish.get(seen[0]!.message)!(success);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    finish.get(seen[1]!.message)!({ success: false, shouldRetry: false });
    await vi.waitFor(() => expect(offline.getStatus().bytes).toBe(0));
  });

  it('respects a confirmed part even when a stale emergency group survives', async () => {
    const options = { strategy: 'before-send' } as const;
    start(options);
    const parts = [1, 2].map(n => ({
      level: 'info', timestamp: Date.now(), logId: 'segment-' + n, message: 'segment-' + n,
      tags: { splitId: 'segments', splitIndex: n, splitTotal: 2 },
    } as LogEntry));
    upload.requeue(parts);
    hide();
    const emergency = localStorage.getItem(cacheKey)!;
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    finish.get(seen[0]!.message)!(success);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await offline.whenReady();
    const expected = seen[1]!.logId;
    localStorage.setItem(cacheKey, emergency);
    restart(1, options);
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual([expected]));
  });

  it('keeps a durable record out of flight after an uninstall during commit', async () => {
    start({ strategy: 'before-send' });
    logger.on('delivery:persisted', () => logger.uninstall('upload'));
    logger.info('unmount');
    await vi.waitFor(() => expect(offline.getStatus().pending).toBe(1));
    expect(seen).toHaveLength(0);
    expect(logger.hasPlugin('upload')).toBe(false);
  });

  it('honors explicit on-failure timing and the old one-hour cache TTL', async () => {
    cacheTtl = 60 * 60 * 1000;
    start({ strategy: 'on-failure' });
    logger.info('ordinary');
    void upload.flush();
    await settle();
    expect(seen).toHaveLength(1);
    hide();
    expect(ids()).toHaveLength(1);
    restart(61, { strategy: 'on-failure' });
    await offline.whenReady();
    await wait(40);
    expect(seen).toHaveLength(0);
  });

  it('cleans only the acknowledged exit item before another timer can run', async () => {
    start();
    logger.info('settles');
    logger.info('pending');
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    hide();
    finish.get('settles')!(success);
    await settle();
    expect(upload.getQueueStatus().inFlight).toBe(1);
    expect(ids()).toEqual([seen[1]!.logId]);
    finish.get('pending')!(success);
    await settle();
    expect(ids()).toEqual([]);
  });

  it('restores the last valid copy if storage silently corrupts a replacement', async () => {
    start();
    logger.info('previous');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    hide();
    const before = ids();
    logger.info('more');
    vi.mocked(localStorage.setItem).mockImplementationOnce(key => localStorage.setItem(key, '{broken'));
    hide();
    expect(ids()).toEqual(before);
  });

  it('leaves no copy after a committed terminal rejection', async () => {
    const options = { strategy: 'before-send' } as const;
    start(options);
    logger.info('refused');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(offline.getStatus().pending).toBe(1);
    finish.get('refused')!({ success: false, shouldRetry: false });
    await vi.waitFor(() => expect(offline.getStatus().pending).toBe(0));
    hide();
    expect(ids()).toEqual([]);
    restart(5, options);
    await offline.whenReady();
    await wait(50);
    expect(seen).toEqual([]);
  });

  it('expires committed records under the configured offline retention period', async () => {
    const options = { strategy: 'before-send', ttl: 60000 } as const;
    start(options);
    logger.info('short retention');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    hide();
    expect(ids()).toEqual([]);
    restart(2, options);
    await offline.whenReady();
    await wait(50);
    expect(offline.getStatus().pending).toBe(0);
    expect(seen).toEqual([]);
  });

  it('clears an exit copy when commit and acknowledgement follow pagehide before timers', async () => {
    start({ strategy: 'before-send', storage: 'localstorage' });
    await offline.whenReady();
    logger.info('queued at exit');
    hide();
    const [id] = ids();
    expect(id).toBeTruthy();
    const flushing = upload.flush();
    await settle();
    expect(seen.map(entry => entry.logId)).toEqual([id]);
    finish.get('queued at exit')!(success);
    await flushing;
    await offline.whenReady();
    expect(offline.getStatus().pending).toBe(0);
    expect(ids()).toEqual([]);
  });

  function parts(count = 2): LogEntry[] {
    return Array.from({ length: count }, (_, i) => ({
      level: LogLevel.INFO, timestamp: Date.now(), logId: 'p' + (i + 1), message: 'body-' + (i + 1),
      tags: { splitId: 'series', splitIndex: i + 1, splitTotal: count },
    }));
  }

  it.each(['on-failure', 'quota', 'standalone'] as const)(
    'resumes only the unconfirmed coordinates after two exits with %s cache', async mode => {
      const options = mode === 'standalone' ? undefined : mode === 'on-failure' ? { strategy: mode }
        : { strategy: 'before-send', maxTotalBytes: 1 } as const;
      start(options);
      upload.requeue(parts(3));
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      hide();
      finish.get('body-1')!(success);
      await vi.waitFor(() => expect(seen).toHaveLength(2));
      hide();
      expect(ids().sort()).toEqual(['p2', 'p3']);
      expect(localStorage.getItem(cacheKey)).not.toContain('body-1');
      restart(1, options);
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      const second = seen[0]!;
      expect(['p2', 'p3']).toContain(second.logId);
      finish.get(second.message)!(success);
      await vi.waitFor(() => expect(seen).toHaveLength(2));
      hide();
      const last = seen[1]!.logId;
      expect(ids()).toEqual([last]);
      restart(1, options);
      await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual([last]));
      finish.get(seen[0]!.message)!(success);
      await wait(40);
      hide();
      expect(ids()).toEqual([]);
      expect(seen).toHaveLength(1);
    },
  );

  async function failConfirmationWrites() {
    const store = await stores.createIndexedDbStore(dbName);
    const put = store.put.bind(store);
    const failures = { count: 0, enabled: true };
    vi.spyOn(store, 'put').mockImplementation(async record => {
      if (failures.enabled && record.partDelivered && record.logId === 'p1') {
        failures.count++;
        throw new Error('transient confirmation failure');
      }
      await put(record);
    });
    vi.spyOn(stores, 'createOfflineStore').mockResolvedValueOnce(store);
    const options = { strategy: 'before-send' } as const;
    start(options);
    const events: string[] = [];
    logger.on('delivery:persistence-unavailable', e => events.push(e.reason));
    upload.requeue(parts());
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    finish.get('body-1')!(success);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await offline.whenReady();
    expect(failures.count).toBeGreaterThan(0);
    return { options, failures, store, events };
  }

  it('never resends successful parts when a confirmation write fails persistently', async () => {
    const { events, store } = await failConfirmationWrites();
    finish.get('body-2')!(success);
    await offline.whenReady();
    await wait(100);
    expect(seen.map(entry => entry.logId)).toEqual(['p1', 'p2']);
    expect(events).toContain('split-confirmation-failed');
    expect(await store.loadMeta()).toEqual([]);
    expect(offline.getStatus().bytes).toBe(0);
    hide();
    expect(ids()).toEqual([]);
  });

  it('retries only the failed confirmation after storage becomes writable', async () => {
    const { failures, store } = await failConfirmationWrites();
    expect(offline.getStatus().pending).toBe(1);
    failures.enabled = false;
    await vi.waitFor(async () => expect((await store.get('p1'))?.partDelivered).toBe(true), { timeout: 2500 });
    expect(seen.map(entry => entry.logId)).toEqual(['p1', 'p2']);
    hide();
    expect(ids()).toEqual([]);
  });

  it('reconciles a failed confirmation from the emergency copy on restart', async () => {
    const { options } = await failConfirmationWrites();
    hide();
    restart(1, options);
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual(['p2']));
    finish.get('body-2')!(success);
    await vi.waitFor(() => expect(offline.getStatus().bytes).toBe(0));
  });

  it.each(['localstorage', 'indexeddb'] as const)(
    'takes over a partially acknowledged cache once %s has room again', async storage => {
      const options = { strategy: 'before-send', storage } as const;
      start({ ...options, maxTotalBytes: 1 });
      upload.requeue(parts(3));
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      finish.get('body-1')!(success);
      await vi.waitFor(() => expect(seen).toHaveLength(2));
      hide();
      restart(1, options);
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      expect(offline.getStatus().pending).toBe(2);
      expect(['p2', 'p3']).toContain(seen[0]!.logId);
      finish.get(seen[0]!.message)!(success);
      await vi.waitFor(() => expect(seen).toHaveLength(2));
      const remaining = seen[1]!.logId;
      await offline.whenReady();
      expect(offline.getStatus().pending).toBe(1);
      hide();
      expect(ids()).toEqual([]);
      restart(1440, options);
      await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual([remaining]));
      finish.get(seen[0]!.message)!(success);
      await vi.waitFor(() => expect(offline.getStatus().bytes).toBe(0));
    },
  );

  it.each(['missing', 'overlap', 'foreign', 'duplicate', 'invalid'])(
    'rejects %s confirmation metadata instead of accepting a damaged group', async damage => {
      start();
      upload.requeue(parts());
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      finish.get('body-1')!(success);
      await vi.waitFor(() => expect(seen).toHaveLength(2));
      hide();
      const saved = JSON.parse(localStorage.getItem(cacheKey)!);
      const progress = saved[0].confirmedParts;
      expect(progress).toHaveLength(1);
      if (damage === 'missing') delete saved[0].confirmedParts;
      if (damage === 'overlap') progress[0].splitIndex = 2;
      if (damage === 'foreign') progress[0].splitId = 'other';
      if (damage === 'duplicate') progress[0].logId = 'p2';
      if (damage === 'invalid') saved[0].confirmedParts = {};
      localStorage.setItem(cacheKey, JSON.stringify(saved));
      restart(1);
      await wait(50);
      expect(seen).toEqual([]);
    },
  );

  it('cleans an uncommitted acknowledgement when the remaining part is rejected', async () => {
    const { store } = await failConfirmationWrites();
    finish.get('body-2')!({ success: false, shouldRetry: false });
    await vi.waitFor(() => expect(offline.getStatus().bytes).toBe(0));
    expect(await store.loadMeta()).toEqual([]);
    hide();
    expect(ids()).toEqual([]);
    expect(seen).toHaveLength(2);
  });

  it('keeps a retry deadline and confirmed coordinates together in a cache-only restart', async () => {
    start();
    upload.requeue(parts());
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    finish.get('body-1')!(success);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    finish.get('body-2')!({ success: false, shouldRetry: true, retryReason: 'server', retryAfterMs: 300000 });
    await wait(30);
    hide();
    restart(1);
    await wait(30);
    expect(seen).toEqual([]);
    hide();
    expect(ids()).toEqual(['p2']);
    restart(6);
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual(['p2']));
  });

  it('retains uncommitted confirmations over a same-runtime remount without the cache', async () => {
    const { options } = await failConfirmationWrites();
    upload.setCachePersistenceEnabled(false, true);
    expect(localStorage.getItem(cacheKey)).toBeNull();
    restart(1, options);
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual(['p2']));
    finish.get('body-2')!(success);
    await vi.waitFor(() => expect(offline.getStatus().bytes).toBe(0));
  });

  it('does not carry confirmation state across an explicit store clear', async () => {
    const { options } = await failConfirmationWrites();
    await offline.clear();
    upload.setCachePersistenceEnabled(false, true);
    restart(1, options);
    await offline.whenReady();
    upload.requeue(parts());
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual(['p1']));
    expect(offline.getStatus().pending).toBe(2);
  });

  it('keeps the remaining part if its confirmation write fails during an offline replay', async () => {
    const options = { strategy: 'before-send' } as const;
    const store = await stores.createIndexedDbStore(dbName);
    start(options);
    upload.requeue(parts());
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    hide();
    const put = store.put.bind(store);
    vi.spyOn(store, 'put').mockImplementation(async record => {
      if (record.partDelivered) throw new Error('write unavailable during replay');
      await put(record);
    });
    vi.spyOn(stores, 'createOfflineStore').mockResolvedValueOnce(store);
    restart(1, options);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    finish.get(seen[0]!.message)!(success);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await offline.whenReady();
    const remaining = seen[1]!.logId;
    hide();
    expect(ids()).toEqual([remaining]);
    restart(1, options);
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual([remaining]));
  });

  it('retries a buffered split as the remaining group after a degraded send', async () => {
    const store = await stores.createIndexedDbStore(dbName);
    vi.spyOn(store, 'putMany').mockRejectedValueOnce(new Error('temporarily unavailable'));
    vi.spyOn(stores, 'createOfflineStore').mockResolvedValueOnce(store);
    const options = { strategy: 'before-send' } as const;
    start(options);
    upload.requeue(parts());
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(offline.getStatus().buffered).toBe(2);
    finish.get('body-1')!(success);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await vi.waitFor(() => expect(offline.getStatus()).toMatchObject({ pending: 1, buffered: 0 }),
      { timeout: 2300 });
    hide();
    expect(ids()).toEqual([]);
    restart(1440, options);
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual(['p2']));
  });

  it('preserves the remaining part across a network retry after the default cache expires', async () => {
    start({ strategy: 'on-failure' });
    upload.requeue(parts());
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    finish.get('body-1')!(success);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    finish.get('body-2')!({ success: false, shouldRetry: true, retryReason: 'network' });
    await vi.waitFor(() => expect(offline.getStatus().pending).toBe(1));
    hide();
    restart(3 * 1440, { strategy: 'on-failure' });
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual(['p2']));
  });

  it('retains a previously persisted group while a live sibling still owns the remaining part', async () => {
    start({ strategy: 'on-failure' });
    await offline.whenReady();
    upload.setOnUpload(null);
    upload.requeue(parts());
    await vi.waitFor(() => expect(offline.getStatus().pending).toBe(2));
    upload.setOnUpload(entry => new Promise<UploadResult>(resolve => {
      seen.push(entry);
      finish.set(entry.message, resolve);
    }));
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    finish.get('body-1')!(success);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await offline.whenReady();
    hide();
    restart(3 * 1440, { strategy: 'on-failure' });
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual(['p2']));
  });

  it('2.15 defaults commit an online request before sending and replay it beyond 48 hours', async () => {
    start({});
    await offline.whenReady();
    const committed: string[] = [];
    logger.on('delivery:persisted', ({ logId }) => committed.push(logId));
    logger.info('no ack');
    void upload.flush();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    const id = seen[0]!.logId;
    expect(committed).toEqual([id]);
    expect(offline.getStatus().pending).toBe(1);
    hide();
    expect(ids()).toEqual([]);
    restart(3 * 1440, {});
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual([id]));
  });

  it('2.15 defaults recover an immediate exit before the first commit the next day', async () => {
    start({});
    await offline.whenReady();
    logger.info('same turn');
    hide();
    expect(seen).toHaveLength(0);
    expect(ids()).toHaveLength(1);
    const original = ids()[0];
    restart(1440, {});
    await vi.waitFor(() => expect(seen.map(entry => entry.logId)).toEqual([original]));
    expect(offline.getStatus().pending).toBe(1);
  });

  it.each([2879, 2880])('2.15 defaults apply the 48-hour cache boundary at %i minutes', async minutes => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    start();
    logger.info('emergency');
    hide();
    expect(ids()).toHaveLength(1);
    const original = ids()[0];
    restart(minutes);
    await wait(40);
    expect(seen.map(entry => entry.logId)).toEqual(minutes < 2880 ? [original] : []);
  });


  it('keeps cleared owners in memory without persisting them again, then commits new work', async () => {
    start({}, 1);
    await offline.whenReady();
    logger.info('sending');
    logger.info('queued');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await offline.clear();
    finish.get('sending')!(success);
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    await offline.whenReady();
    expect(offline.getStatus().pending).toBe(0);
    hide();
    expect(ids()).toEqual([]);
    finish.get('queued')!(success);
    logger.info('after clear');
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    expect(offline.getStatus().pending).toBe(1);
  });

  it.each(['root', 'mini'])('keeps cache opt-out and default persistence for late %s upload', async format => {
    const sdk = format === 'root' ? await import('../src/singleton/index') : await import('../src/miniprogram');
    const { createNoopAdapter } = await import('../src/platform/noop');
    const platform = createNoopAdapter();
    const values = new Map<string, string>();
    platform.storage = {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => { values.set(key, value); },
      removeItem: key => { values.delete(key); },
    };
    const key = '__logger_upload_queue__';
    const now = Date.now();
    values.set(key, JSON.stringify([{ cachedAt: now, timestamp: now, priority: 1, retryCount: 0,
      log: { logId: 'unwanted', level: 'info', message: 'unwanted', timestamp: now } }]));
    const events: string[] = [];
    const config = { platform, cache: { enabled: false }, enableConsole: false, errorCapture: false,
      network: { enabled: false }, performance: false };
    try {
      const init: (options: typeof config) => AemeathLogger = sdk.initAemeath;
      const instance = init(config);
      instance.on('delivery:persisted', ({ logId }) => events.push('commit-' + logId));
      sdk.setUpload(async log => {
        events.push('send-' + log.logId);
        return success;
      });
      instance.info('fresh');
      const active = instance.getPluginInstance('upload') as UploadPlugin;
      const store = instance.getPluginInstance('offline-persistence') as OfflinePersistencePlugin;
      await store.whenReady();
      await active.flush();
      await store.whenReady();
      expect(events).toHaveLength(2);
      expect(events[0]).toMatch(/^commit-/);
      expect(events[1]).toBe(events[0]!.replace('commit-', 'send-'));
      expect(events[1]).not.toContain('unwanted');
    } finally {
      sdk.resetAemeath();
    }
  });
});
