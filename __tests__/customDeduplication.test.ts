import { OfflinePersistencePlugin } from '../src/plugins/OfflinePersistencePlugin';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AemeathLogger } from '../src/core/Logger';
import { DeduplicationPlugin } from '../src/plugins/DeduplicationPlugin';
import { PayloadSanitizePlugin } from '../src/plugins/PayloadSanitizePlugin';
import { BeforeSendPlugin } from '../src/plugins/BeforeSendPlugin';
import { SafeGuardPlugin } from '../src/plugins/SafeGuardPlugin';
import { UploadPlugin, type UploadPluginOptions } from '../src/plugins/UploadPlugin';
import { createNoopAdapter } from '../src/platform/noop';
import { initAemeath, resetAemeath } from '../src/singleton';
import { LogLevel } from '../src/types';
import type { DeliveryReceipt, DeduplicationDecision, LogEntry } from '../src/types';

const custom = { strategy: 'custom', levels: ['track'], getKey: () => 'synthetic-key' } as const;
const loggers: AemeathLogger[] = [];
beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => {
  resetAemeath();
  for (const host of loggers.splice(0)) host.destroy();
  vi.useRealTimers(); vi.restoreAllMocks();
});

function setup(options: Partial<UploadPluginOptions> = {}, manual = false) {
  const platform = createNoopAdapter();
  platform.storage = localStorage;
  const logger = new AemeathLogger({ platform, enableConsole: false });
  loggers.push(logger);
  const sent: LogEntry[] = [], calls: string[] = [], receipts: DeliveryReceipt[] = [], decisions: DeduplicationDecision[] = [];
  logger.on('log', l => calls.push(l.logId));
  logger.on('delivery:receipt', event => receipts.push(event));
  logger.on('deduplication:decision', event => decisions.push(event));
  const upload = new UploadPlugin({
    cache: { enabled: false }, saveOnUnload: false, deduplication: manual ? undefined : custom,
    onUpload: async log => { sent.push(log); return { success: true }; }, ...options,
  });
  logger.use(new SafeGuardPlugin({ rateLimit: 1 }));
  logger.use(new PayloadSanitizePlugin());
  logger.use(new BeforeSendPlugin({ beforeSend(log) { if (log.context) delete log.context.secret; return log; } }));
  logger.use(upload);
  if (manual) logger.use(new DeduplicationPlugin(custom));
  return { logger, upload, calls, sent, receipts, decisions };
}

async function flush(upload: UploadPlugin) {
  const pending = upload.flush();
  await vi.advanceTimersByTimeAsync(2000);
  await pending;
}

describe('opt-in custom delivery identity', () => {
  it.each([false, true])('shares only identical samples and reports conflicts without leaking keys (manual=%s)', async manual => {
    const { logger, upload, calls, sent, decisions, receipts } = setup({}, manual);
    logger.track('sample', { context: { x: 1, y: 2 } });
    logger.track('sample', { context: { y: 2, x: 1 } });
    logger.track('sample', { context: { x: 2, y: 2 } });
    expect(upload.isPending(calls[1]!)).toBe(true);
    expect(decisions.map(d => d.decision)).toEqual(['shared', 'conflict']);
    await flush(upload);
    expect(sent.map(log => log.logId)).toEqual([calls[0], calls[2]]);
    expect(receipts.filter(r => r.state === 'delivered').map(r => [r.logId, r.ownerLogId]))
      .toEqual([[calls[0], calls[0]], [calls[1], calls[0]], [calls[2], calls[2]]]);
    expect(upload.getDeduplicationStats()).toEqual({ shared: 1, conflicts: 1, fallbacks: 0 });
    expect(JSON.stringify({ sent, decisions, receipts })).not.toContain('synthetic-key');
    expect(calls.every(id => !upload.isPending(id))).toBe(true);
  });

  it('uses an immutable detached view after redaction and snapshots the request too', async () => {
    let inspected: Readonly<LogEntry> | undefined;
    const getKey = vi.fn((entry: Readonly<LogEntry>) => { inspected = entry; return 'k'; });
    const { logger, upload, sent } = setup({ deduplication: { ...custom, getKey } });
    const nested = { value: 1 };
    logger.track('sample', { context: { nested, secret: 'removed' } });
    nested.value = 2;
    expect(inspected?.context).toEqual({ nested: { value: 1 } });
    expect(Object.isFrozen(inspected?.context?.nested)).toBe(true);
    await flush(upload);
    expect(getKey).toHaveBeenCalledTimes(1);
    expect(sent[0]?.context).toEqual({ nested: { value: 1 } });
  });

  it.each([() => undefined, () => '', () => '   ', () => '界'.repeat(100), () => { throw Error('private'); },
    (() => Promise.reject(Error('private'))) as unknown as () => string])('keeps every ID on unusable keys (%#)', async getKey => {
    const { logger, upload, sent, decisions } = setup({ deduplication: { ...custom, getKey } });
    logger.track('match'); logger.track('match');
    await flush(upload);
    expect(sent).toHaveLength(2);
    expect(decisions.map(d => d.decision)).toEqual(['fallback', 'fallback']);
    expect(JSON.stringify(decisions)).not.toContain('private');
  });

  it('shares one in-flight attempt and all later retry and terminal receipts', async () => {
    let resolve!: (value: { success: false; retryReason: 'server' }) => void;
    const first = new Promise<{ success: false; retryReason: 'server' }>(done => { resolve = done; });
    const ids: string[] = [];
    const { logger, calls, receipts, upload } = setup({ onUpload: async entry => {
      ids.push(entry.logId);
      return ids.length === 1 ? first : { success: false, shouldRetry: false };
    } });
    logger.track('same');
    await vi.advanceTimersByTimeAsync(100);
    expect(ids).toHaveLength(1);
    logger.track('same');
    expect(upload.isInFlight(calls[1]!)).toBe(true);
    resolve({ success: false, retryReason: 'server' });
    await vi.advanceTimersByTimeAsync(10000);
    expect(ids).toEqual([calls[0], calls[0]]);
    for (const state of ['retry-scheduled', 'dropped']) {
      expect(receipts.filter(r => r.state === state).map(r => r.logId)).toEqual(calls);
    }
    expect(receipts.filter(r => r.state === 'dropped').every(r => r.reason === 'no-retry')).toBe(true);
  });

  it('restores logical receipts without persisting or evaluating a key on replay', async () => {
    const cache = { key: 'custom-sample-cache', enabled: true };
    const a = setup({ cache });
    a.upload.setOnUpload(null);
    a.logger.track('sample'); a.logger.track('sample');
    a.logger.destroy();
    const raw = localStorage.getItem(cache.key)!;
    expect(raw).not.toContain('synthetic-key');
    expect(JSON.parse(raw)).toHaveLength(1);
    const b = setup({ cache, deduplication: undefined });
    await flush(b.upload);
    expect(b.sent).toHaveLength(1);
    expect(b.receipts.filter(r => r.state === 'delivered').map(r => r.logId)).toEqual(a.calls);
    expect(JSON.stringify(b.sent)).not.toContain(a.calls[1]!);
  });

  it('applies to the singleton, leaves other levels alone and forgets settled groups', async () => {
    const getKey = vi.fn(() => 'x');
    const sent: string[] = [];
    const logger = initAemeath({
      platform: createNoopAdapter(), enableConsole: false, errorCapture: false, browserApiErrors: false,
      offlinePersistence: false, network: { enabled: false }, deduplication: { ...custom, getKey },
      upload: async log => { sent.push(log.level); return { success: true }; },
    });
    const upload = logger.getPluginInstance('upload') as UploadPlugin;
    logger.track('same'); logger.track('same'); logger.info('same'); logger.info('same');
    await flush(upload);
    logger.track('same');
    await flush(upload);
    expect(getKey).toHaveBeenCalledTimes(3);
    expect(sent.sort()).toEqual(['info','track','track']);
  });

  it('restores offline receipts with no selector and keeps later samples out of a durable group', async () => {
    const key = 'sdk-synthetic-receipts';
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const received: LogEntry[] = [], done: string[] = [], ids: string[] = [];
    const start = async (enabled: boolean) => {
      const logger = new AemeathLogger({ enableConsole: false });
      loggers.push(logger);
      logger.use(new PayloadSanitizePlugin());
      logger.on('log', l => ids.push(l.logId));
      logger.on('delivery:receipt', e => { if (e.state === 'delivered') done.push(e.logId); });
      logger.use(new UploadPlugin({
        deduplication: enabled ? custom : undefined, cache: { enabled: false }, saveOnUnload: false,
        onUpload: async log => { received.push(log); return { success: true }; },
      }));
      const offline = new OfflinePersistencePlugin({ storage: 'localstorage', key });
      logger.use(offline);
      await offline.whenReady();
      return { logger, offline };
    };
    try {
      const a = await start(true);
      a.logger.track('sample'); a.logger.track('sample');
      await vi.advanceTimersByTimeAsync(500);
      expect(a.offline.getStatus().pending).toBe(1);
      const row = localStorage.getItem(key + ':r:' + ids[0])!;
      expect(JSON.parse(row).sharedIds).toEqual(ids);
      expect(row).not.toContain('synthetic-key');
      a.logger.track('sample');
      await vi.advanceTimersByTimeAsync(500);
      expect(a.offline.getStatus().pending).toBe(2);
      a.logger.destroy();
      online.mockReturnValue(true);
      const b = await start(false);
      await vi.advanceTimersByTimeAsync(2500);
      expect(received).toHaveLength(2);
      expect(done.sort()).toEqual([...ids].sort());
      expect(received.every(l => !('sharedIds' in l))).toBe(true);
      expect(b.offline.getStatus().pending).toBe(0);
    } finally {
      for (const name of Object.keys(localStorage)) if (name.startsWith(key + ':')) localStorage.removeItem(name);
    }
  });

  it('isolates upload mutations from retries without freezing host-owned values', async () => {
    const original = { n: 1 };
    const attempted: number[] = [];
    const { logger, upload, receipts } = setup({ onUpload: async log => {
      const data = log.context!.nested as { n: number };
      attempted.push(data.n);
      data.n++;
      return attempted.length === 1 ? { success: false, retryReason: 'server' } : { success: true };
    } });
    for (let n = 0; n < 2; n++) logger.track('test', { context: { nested: original } });
    await flush(upload);
    await vi.advanceTimersByTimeAsync(8000);
    expect(attempted).toEqual([1, 1]);
    expect(receipts.filter(r => r.state === 'delivered')).toHaveLength(2);
    expect(original.n).toBe(1);
    expect(Object.isFrozen(original)).toBe(false);
  });

  it('keeps native split groups independent and never passes their members to getKey', async () => {
    const getKey = vi.fn(() => 'id');
    const { logger, upload, sent } = setup({ deduplication: { ...custom, getKey } });
    const context = { a: 'a'.repeat(35000), b: 'b'.repeat(35000) };
    logger.track('large', { context }); logger.track('large', { context });
    await flush(upload);
    expect(getKey).not.toHaveBeenCalled();
    expect(new Set(sent.map(l => l.tags?.splitId)).size).toBe(2);
    expect(sent).toHaveLength(4);
  });

  it('tracks logical drops once across capacity eviction and reentrant callbacks', async () => {
    const { logger, upload, calls, receipts } = setup({ queue: { maxSize: 1 } });
    logger.track('first'); logger.track('first');
    logger.error('priority');
    await flush(upload);
    expect(receipts.filter(r => r.state === 'dropped').map(r => r.logId)).toEqual(calls.slice(0,2));
    expect(receipts.filter(r => r.state === 'dropped').every(r => r.reason === 'queue-overflow')).toBe(true);
  });

  it('keeps nested selectors independent and snapshots policy on selection', async () => {
    let logger: AemeathLogger;
    const getKey = vi.fn(() => { logger.track('nested'); return 'key'; });
    const api = setup({ deduplication: { ...custom, getKey } });
    logger = api.logger;
    logger.track('outer'); logger.track('outer');
    await flush(api.upload);
    expect(getKey).toHaveBeenCalledTimes(2);
    expect(api.sent.map(l => l.message).sort()).toEqual(['nested', 'nested', 'outer']);
    expect(api.upload.getDeduplicationStats()).toEqual({ shared: 1, fallbacks: 2, conflicts: 0 });
  });

  it('does not share across policy replacement or leak mutable statistics', async () => {
    const { logger, upload, sent } = setup({}, true);
    logger.track('same'); logger.track('same');
    logger.uninstall('deduplication');
    logger.use(new DeduplicationPlugin(custom));
    logger.track('same');
    await flush(upload);
    expect(sent).toHaveLength(2);
    expect(upload.getDeduplicationStats().shared).toBe(1);
    expect(upload.getDeduplicationStats()).not.toBe(upload.getDeduplicationStats());
  });

  it('caps fan-out and keeps every ID when a group fills up', async () => {
    const { logger, upload, sent, calls, receipts } = setup();
    for (let n = 0; n < 129; n++) logger.track('sample');
    await flush(upload);
    expect(sent).toHaveLength(2);
    expect(new Set(receipts.filter(r => r.state === 'delivered').map(r => r.logId))).toEqual(new Set(calls));
    expect(calls).toHaveLength(129);
  });

  it('reports a recoverable handoff instead of terminating the receipts on a capacity eviction', async () => {
    const key = 'sdk-receipt-overflow';
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const a = setup({ queue: { maxSize: 1 } });
    const offline = new OfflinePersistencePlugin({ storage: 'localstorage', key });
    a.logger.use(offline);
    await offline.whenReady();
    try {
      a.logger.track('first'); a.logger.track('first'); a.logger.error('next');
      await vi.advanceTimersByTimeAsync(500);
      expect(a.receipts.filter(r => r.state === 'dropped')).toHaveLength(0);
      expect(a.receipts.filter(r => r.state === 'deferred').map(r => r.logId)).toEqual(a.calls.slice(0, 2));
      expect(JSON.parse(localStorage.getItem(key + ':r:' + a.calls[0])!).sharedIds).toEqual(a.calls.slice(0, 2));
    } finally {
      a.logger.destroy();
      for (const name of Object.keys(localStorage)) if (name.startsWith(key + ':')) localStorage.removeItem(name);
    }
  });

  it('keeps callback reentry out of an already settled group', async () => {
    const a = setup();
    let added = false;
    a.logger.on('delivery:receipt', r => {
      if (!added && r.state === 'delivered') { added = true; a.logger.track('sample'); }
    });
    a.logger.track('sample'); a.logger.track('sample');
    await flush(a.upload);
    expect(a.sent.map(l => l.logId)).toEqual([a.calls[0], a.calls[2]]);
    expect(a.receipts.filter(r => r.state === 'delivered').map(r => r.logId)).toEqual(a.calls);
  });

  it('does not invoke the selector again for direct replay or source records', async () => {
    const getKey = vi.fn(() => 'constant');
    const a = setup({ deduplication: { ...custom, getKey } });
    const record: LogEntry = { logId: 'persisted', timestamp: Date.now(), level: LogLevel.TRACK, message: 'sample' };
    a.upload.requeue([record, { ...record, logId: 'second' }], { source: 'offline-replay' });
    await flush(a.upload);
    expect(a.sent.map(l => l.logId)).toEqual(['persisted', 'second']);
    expect(getKey).not.toHaveBeenCalled();
  });

  it('does not attach fresh calls to a previous installation still awaiting a response', async () => {
    let release!: () => void;
    const blocked = new Promise<void>(done => { release = done; });
    const sent: string[] = [];
    const a = setup({ onUpload: async log => {
      sent.push(log.logId);
      if (sent.length === 1) await blocked;
      return { success: true };
    } });
    a.logger.track('sample');
    await vi.advanceTimersByTimeAsync(150);
    expect(sent).toHaveLength(1);
    a.logger.uninstall('upload');
    a.logger.use(a.upload);
    a.logger.track('sample');
    release();
    await flush(a.upload);
    expect(sent).toEqual(a.calls);
    expect(a.receipts.some(r => r.logId === a.calls[1] && r.state === 'delivered')).toBe(true);
  });

  it('can replay a fallback record beyond the selector snapshot limits', async () => {
    const cache = { key: 'sdk-sample-depth', enabled: true };
    const a = setup({ cache });
    a.upload.setOnUpload(null);
    a.logger.uninstall('payload-sanitize');
    const nested = Array.from({ length: 23 }).reduce<object>(v => ({ next: v }), {});
    a.logger.track('sample', { context: { nested } });
    a.logger.destroy();
    const row = JSON.parse(localStorage.getItem(cache.key)!)[0];
    expect(row.log.context.nested).toEqual(nested);
    expect(row.sharedIds).toEqual(a.calls);
    const b = setup({ cache });
    await flush(b.upload);
    expect(b.sent.map(l => l.logId)).toEqual(a.calls);
  });

  it('does not recursively emit decisions when a decision listener logs', async () => {
    const a = setup({ deduplication: { ...custom, getKey: () => undefined } });
    let observed = 0;
    a.logger.on('deduplication:decision', () => {
      if (++observed < 5) a.logger.track('diagnostic');
    });
    a.logger.track('sample');
    await flush(a.upload);
    expect(observed).toBe(1);
    expect(a.sent.map(l => l.message)).toEqual(['sample', 'diagnostic']);
  });

  it('keeps real cache owners when stored receipt IDs collide with other records', async () => {
    const cache = { key: 'sdk-sample-collision', enabled: true };
    const a = setup({ cache });
    a.upload.setOnUpload(null);
    a.logger.track('first');
    a.logger.track('second');
    a.logger.destroy();
    const rows = JSON.parse(localStorage.getItem(cache.key)!);
    rows[0].sharedIds.push(rows[1].log.logId);
    localStorage.setItem(cache.key, JSON.stringify(rows));
    const b = setup({ cache });
    await flush(b.upload);
    expect(b.sent.map(l => l.message)).toEqual(['first', 'second']);
    const results = b.receipts.filter(r => r.state === 'delivered');
    expect(results.map(r => r.logId)).toEqual(a.calls);
    expect(results.map(r => r.ownerLogId)).toEqual(a.calls);
  });

  it('does not report a final drop when only the upload cache expires before offline replay', async () => {
    const key = 'sdk-dual-store';
    const cache = { enabled: true, key: key + '-cache', ttl: 60_000 };
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const start = async () => {
      const logger = new AemeathLogger({ enableConsole: false });
      loggers.push(logger);
      const receipts: DeliveryReceipt[] = [];
      logger.on('delivery:receipt', event => receipts.push(event));
      logger.use(new UploadPlugin({
        deduplication: custom, cache, saveOnUnload: true,
        onUpload: async () => ({ success: true }),
      }));
      const offline = new OfflinePersistencePlugin({ storage: 'localstorage', key });
      logger.use(offline);
      await offline.whenReady();
      return { logger, receipts, offline };
    };
    try {
      const a = await start();
      a.logger.track('sample');
      a.logger.track('sample');
      // Capture the real pre-commit snapshot, then simulate a stale copy
      // surviving alongside the committed record from that same admission.
      window.dispatchEvent(new Event('pagehide'));
      const rows = JSON.parse(localStorage.getItem(cache.key)!);
      expect(rows[0].sharedIds).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(500);
      expect(a.offline.getStatus().pending).toBe(1);
      a.logger.destroy();
      expect(JSON.parse(localStorage.getItem(cache.key) ?? '[]')).toEqual([]);
      expect(JSON.parse(localStorage.getItem(key + ':r:' + rows[0].log.logId)!).sharedIds).toEqual(rows[0].sharedIds);
      rows[0].cachedAt -= 120_000;
      localStorage.setItem(cache.key, JSON.stringify(rows));
      online.mockReturnValue(true);
      const b = await start();
      await vi.advanceTimersByTimeAsync(2500);
      expect(b.receipts.filter(r => r.state === 'delivered').map(r => r.logId)).toEqual(rows[0].sharedIds);
      expect(b.receipts.filter(r => r.state === 'dropped')).toEqual([]);
      expect(b.receipts.filter(r => r.state === 'cache-expired').map(r => r.logId)).toEqual(rows[0].sharedIds);
    } finally {
      for (const name of Object.keys(localStorage)) if (name.startsWith(key)) localStorage.removeItem(name);
    }
  });
});
