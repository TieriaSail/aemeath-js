import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AemeathLogger } from '../src/core/Logger';
import { DeduplicationPlugin } from '../src/plugins/DeduplicationPlugin';
import { SafeGuardPlugin } from '../src/plugins/SafeGuardPlugin';
import { UploadPlugin, type UploadPluginOptions } from '../src/plugins/UploadPlugin';
import { PayloadSanitizePlugin } from '../src/plugins/PayloadSanitizePlugin';
import { LogLevel, type LogEntry } from '../src/types';
import { createNoopAdapter } from '../src/platform/noop';
import { initAemeath, resetAemeath, setUpload } from '../src/singleton';

const loggers: AemeathLogger[] = [];
const identity = { strategy: 'logId', levels: ['track', 'info'] } as const;

function host(platform = createNoopAdapter()) {
  const logger = new AemeathLogger({ platform, enableConsole: false });
  loggers.push(logger);
  return logger;
}

function attach(logger: AemeathLogger, options: Partial<UploadPluginOptions> = {}) {
  const sent: LogEntry[] = [];
  const enqueued: LogEntry[] = [];
  const drops: string[] = [];
  const successes: string[] = [];
  logger.on('upload:enqueued', ({ log }) => enqueued.push(log));
  logger.on('upload:success', ({ log }) => successes.push(log.logId));
  const upload = new UploadPlugin({
    cache: { enabled: false },
    saveOnUnload: false,
    onUpload: async log => { sent.push(log); return { success: true }; },
    onDrop: (_, info) => drops.push(info.reason),
    ...options,
  });
  logger.use(upload);
  return { upload, sent, enqueued, drops, successes };
}

async function flush(upload: UploadPlugin) {
  const pending = upload.flush();
  // Default concurrency spaces serial attempts by 100 ms, including the last one.
  await vi.advanceTimersByTimeAsync(1500);
  await pending;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  resetAemeath();
  for (const logger of loggers.splice(0)) logger.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('delivery identity versus legacy content merging', () => {

  it('reads explicit identity once and contains failures from host accessors', () => {
    const base = { platform: createNoopAdapter(), enableConsole: false, errorCapture: false, browserApiErrors: false };
    let reads = 0;
    const instance = initAemeath({ ...base, get deduplication() {
      if (++reads > 1) throw new Error('read twice');
      return identity;
    } });
    expect(instance.hasPlugin('deduplication')).toBe(true);
    expect(reads).toBe(1);
    resetAemeath();
    expect(initAemeath({ ...base, get deduplication(): never { throw new Error('unreadable'); } })
      .hasPlugin('deduplication')).toBe(false);
    expect(() => new DeduplicationPlugin({ strategy: 'logId', get levels(): never { throw new Error('unreadable'); } }))
      .not.toThrow();
  });

  it('requires an explicit Upload policy and reads its accessor once', async () => {
    const logger = host();
    const sent: LogEntry[] = [];
    const options = { onUpload: async (entry: LogEntry) => { sent.push(entry); return { success: true }; },
      saveOnUnload: false, cache: { enabled: false } };
    const upload = new UploadPlugin(Object.assign(Object.create({ deduplication: identity }), options));
    logger.use(upload);
    logger.track('same'); logger.track('same');
    await flush(upload);
    expect(sent).toHaveLength(1);
    let reads = 0;
    new UploadPlugin({ ...options, get deduplication() { reads++; return identity; } });
    expect(reads).toBe(1);
  });

  it.each([
    ['default', undefined, 1],
    ['explicit content', { strategy: 'content' }, 1],
    ['empty selection', { strategy: 'logId', levels: [] }, 1],
    ['all levels', { strategy: 'logId' }, 11],
    ['selected levels', identity, 11],
  ] as const)('%s: 11 samples have 11 distinct SDK identities', async (_, deduplication, expected) => {
    const logger = host();
    logger.use(new PayloadSanitizePlugin());
    const { upload, sent, enqueued, drops, successes } = attach(logger, { deduplication });
    for (let sequence = 1; sequence <= 11; sequence++) {
      logger.track('summary', { context: { series: 'A', sequence }, tags: { dedupKey: sequence } });
    }
    expect(new Set(enqueued.map(log => log.logId)).size).toBe(11);
    await flush(upload);
    expect(sent.map(log => log.context?.sequence)).toEqual(Array.from({ length: expected }, (_, i) => i + 1));
    expect(drops).toEqual(Array(11 - expected).fill('deduplicated'));
    expect(successes).toEqual(sent.map(log => log.logId));
  });

  it.each([true, false])('shares the level selection with SafeGuard, guard first = %s', async guardFirst => {
    const logger = host();
    const guard = new SafeGuardPlugin({ rateLimit: 1, mergeWindow: 2000 });
    if (guardFirst) logger.use(guard);
    const { upload, sent, drops } = attach(logger, { deduplication: identity });
    if (!guardFirst) logger.use(guard);
    for (const series of ['A', 'B']) {
      for (const sequence of [1, 2]) logger.info('summary', { context: { series, sequence } });
    }
    logger.warn('repeat');
    logger.warn('repeat');
    expect(guard.getHealth()).toMatchObject({ mergedCount: 1, currentRate: 6 });
    await flush(upload);
    expect(sent.filter(log => log.level === 'info').map(log => log.context)).toEqual([
      { series: 'A', sequence: 1 }, { series: 'A', sequence: 2 },
      { series: 'B', sequence: 1 }, { series: 'B', sequence: 2 },
    ]);
    expect(drops).toEqual([]);
    expect(sent.filter(log => log.level === 'warn')).toHaveLength(1);
  });

  it.each([false, true])('keeps native groups atomic, identity = %s', async enabled => {
    const logger = host();
    logger.use(new PayloadSanitizePlugin());
    const { upload, sent, enqueued, drops } = attach(logger, { deduplication: enabled ? identity : undefined });
    for (const ch of ['A', 'B']) {
      logger.info('same', { context: { left: ch.repeat(34000), right: ch.repeat(34000) } });
    }
    expect(enqueued).toHaveLength(4);
    expect(new Set(enqueued.map(log => log.tags?.splitId)).size).toBe(2);
    await flush(upload);
    const groups = new Map<unknown, unknown[]>();
    for (const log of sent) {
      const key = log.tags?.splitId;
      groups.set(key, [...(groups.get(key) ?? []), log.tags?.splitIndex]);
    }
    expect([...groups.values()]).toEqual(enabled ? [[1, 2], [1, 2]] : [[1, 2]]);
    expect(sent.map(log => String(log.context?.left ?? log.context?.right)[0]))
      .toEqual(enabled ? ['A', 'A', 'B', 'B'] : ['A', 'A']);
    expect(drops).toEqual(enabled ? [] : ['deduplicated', 'deduplicated']);
  });

  it('snapshots configuration, retains an in-flight owner and allows a new ID during a busy batch', async () => {
    const logger = host();
    const levels: LogLevel[] = [LogLevel.INFO];
    const seen: LogEntry[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { upload, enqueued, successes } = attach(logger, {
      deduplication: { strategy: 'logId', levels },
      onUpload: async log => { seen.push(log); if (seen.length === 1) await gate; return { success: true }; },
    });
    levels.pop();
    logger.info('same');
    logger.info('same');
    const pending = upload.flush();
    await vi.advanceTimersByTimeAsync(1);
    expect(seen).toHaveLength(1);
    upload.requeue(enqueued[0]!);
    logger.info('same');
    release();
    await vi.advanceTimersByTimeAsync(500);
    await pending;
    expect(enqueued).toHaveLength(3);
    expect(successes).toEqual(enqueued.map(log => log.logId));
  });

  it('keeps one retry owner per logId and sends a different requestId on retry', async () => {
    const logger = host();
    const seen: LogEntry[] = [];
    const { upload, successes, drops } = attach(logger, {
      deduplication: identity,
      onUpload: async log => {
        seen.push(log);
        return seen.length === 1 ? { success: false, retryReason: 'server' } : { success: true };
      },
    });
    const a = { level: LogLevel.TRACK, message: 'same', timestamp: Date.now(), logId: 'A' };
    upload.requeue([a, a, { ...a, logId: 'B' }]);
    await vi.advanceTimersByTimeAsync(300);
    expect(upload.isPending('A')).toBe(true);
    upload.requeue(a);
    await vi.advanceTimersByTimeAsync(3000);
    expect(seen.map(l => l.logId)).toEqual(['A', 'B', 'A']);
    expect(new Set(seen.map(l => l.requestId)).size).toBe(3);
    expect(successes).toEqual(['B', 'A']);
    expect(drops).toEqual([]);
    expect(upload.isPending('A')).toBe(false);
  });

  it('retains original delivery policy after cache restore even when the next page disables it', async () => {
    const platform = createNoopAdapter();
    platform.storage = localStorage;
    const cache = { enabled: true, key: 'identity-test' };
    const first = host(platform);
    const { upload } = attach(first, { cache, deduplication: identity });
    upload.setOnUpload(null);
    first.info('same');
    first.info('same');
    first.warn('warn');
    first.warn('warn');
    first.destroy();
    expect(JSON.parse(localStorage.getItem(cache.key)!)).toHaveLength(4);
    const { upload: restored, sent, drops } = attach(host(platform), { cache });
    await flush(restored);
    expect(sent.map(l => l.message).sort()).toEqual(['same', 'same', 'warn']);
    expect(drops).toEqual(['deduplicated']);
    expect(sent.every(l => !('deduplication' in l))).toBe(true);
  });

  it('protects independent cache entries on old readers without changing public source or legacy records', async () => {
    const platform = createNoopAdapter();
    platform.storage = localStorage;
    const cache = { enabled: true, key: 'identity-compat' };
    const first = host(platform);
    const { upload } = attach(first, { cache, deduplication: identity });
    upload.setOnUpload(null);
    first.track('same'); first.track('same'); first.warn('legacy');
    for (const source of ['custom', 'upload-cache']) {
      upload.requeue({ logId: source, level: LogLevel.TRACK, message: source, timestamp: Date.now() }, { source });
    }
    first.destroy();
    const rows = JSON.parse(localStorage.getItem(cache.key)!) as Array<{ source?: string; log: LogEntry }>;
    // Released readers have no policy field. They exempt replays by source.
    expect(rows.filter(row => row.log.message === 'same').map(row => row.source)).toEqual(['upload-cache', 'upload-cache']);
    expect(rows.find(row => row.log.message === 'legacy')).not.toHaveProperty('source');
    expect(rows.find(row => row.log.message === 'custom')?.source).toBe('custom');
    const next = host(platform);
    const sources: Record<string, Array<string | undefined>> = {};
    next.on('upload:success', ({ log, source }) => { (sources[log.message] ??= []).push(source); });
    const restored = attach(next, { cache });
    await flush(restored.upload);
    expect(sources).toEqual({ same: [undefined, undefined], legacy: [undefined], custom: ['custom'], 'upload-cache': ['upload-cache'] });
    expect(restored.sent.every(log => !('source' in log) && !('cacheSource' in log))).toBe(true);
  });

  it('applies initial singleton settings to lazy setUpload and keeps the breaker in force', async () => {
    const logger = initAemeath({
      platform: createNoopAdapter(), enableConsole: false, offlinePersistence: false,
      errorCapture: false, browserApiErrors: false, network: { enabled: false },
      deduplication: identity, safeGuard: { rateLimit: 1 },
    });
    const ids: string[] = [];
    setUpload(async log => { ids.push(log.logId); return { success: true }; });
    const guard = logger.getPluginInstance('safe-guard') as SafeGuardPlugin;
    logger.track('same'); logger.track('same'); logger.track('same');
    (logger.extensions.pause as () => void)();
    logger.track('blocked');
    await flush(logger.getPluginInstance('upload') as UploadPlugin);
    expect(new Set(ids).size).toBe(3);
    expect(guard.getHealth()).toMatchObject({ mergedCount: 0, state: 'open', droppedCount: 1 });
  });
  it('isolates registries, and changing the plugin affects only newly admitted entries', async () => {
    const a = host();
    const b = host();
    const first = attach(a);
    const second = attach(b);
    const policy = new DeduplicationPlugin(identity);
    a.use(policy);
    a.info('same'); a.info('same');
    expect(a.uninstall('deduplication')).toBe(true);
    b.info('same'); b.info('same');
    b.use(policy);
    b.info('same'); b.info('same');
    a.info('same'); a.info('same');
    await flush(first.upload);
    await flush(second.upload);
    for (const result of [first, second]) {
      expect(result.sent).toHaveLength(3);
      expect(result.drops).toEqual(['deduplicated']);
    }
    expect(first.successes).toContain(first.enqueued[1]!.logId);
    expect(second.successes).not.toContain(second.enqueued[1]!.logId);
  });

  it('gives an explicit plugin precedence over constructor shorthand in both stages', async () => {
    const logger = host();
    const guard = new SafeGuardPlugin({ rateLimit: 1 });
    logger.use(guard);
    const { upload, sent } = attach(logger, { deduplication: { strategy: 'content' } });
    logger.use(new DeduplicationPlugin(identity));
    logger.track('same'); logger.track('same'); logger.track('same');
    await flush(upload);
    expect(guard.getHealth().mergedCount).toBe(0);
    expect(sent).toHaveLength(3);
  });

  it('keeps one owner through parking, then sends both identities on recovery', async () => {
    const logger = host();
    let ready = false;
    const { upload, enqueued, successes, drops } = attach(logger, {
      deduplication: identity,
      queue: { maxRetries: 0, concurrency: 2 },
      onUpload: async () => ready ? { success: true } : { success: false, retryReason: 'server' },
    });
    logger.track('same'); logger.track('same');
    await vi.advanceTimersByTimeAsync(200);
    expect(upload.getQueueStatus().parked).toBe(2);
    upload.requeue(enqueued[0]!);
    expect(enqueued).toHaveLength(2);
    ready = true;
    await vi.advanceTimersByTimeAsync(61000);
    expect(successes.sort()).toEqual(enqueued.map(log => log.logId).sort());
    expect(drops).toEqual([]);
    expect(logger.getDeliveryStatus().totalPending).toBe(0);
  });

  it('does not change old cache identity on rollback of a recovery transfer', async () => {
    const platform = createNoopAdapter();
    platform.storage = localStorage;
    const cache = { enabled: true, key: 'legacy-transfer' };
    const old = ['A', 'B'].map(logId => ({
      log: { logId, timestamp: Date.now(), level: 'track', message: 'same' },
      timestamp: Date.now(), retryCount: 0, priority: 0,
    }));
    localStorage.setItem(cache.key, JSON.stringify(old));
    const sent: string[] = [];
    const upload = new UploadPlugin({ cache, deduplication: identity, onUpload: async () => ({ success: true }) });
    upload.setOnUpload(null);
    host(platform).use(upload);
    expect(upload.beginRecoveryCacheTransfer()).toHaveLength(2);
    upload.rollbackRecoveryCacheTransfer();
    upload.setOnUpload(async log => { sent.push(log.logId); return { success: true }; });
    await flush(upload);
    expect(sent).toEqual(['A']);
  });

  it('does not relax capacity or let legacy drop callbacks overwrite a new identity', async () => {
    const logger = host();
    const reasons: string[] = [];
    const { upload, sent } = attach(logger, {
      deduplication: identity, queue: { maxSize: 3 },
      onDrop: (_, info) => {
        reasons.push(info.reason);
        if (info.reason === 'deduplicated') logger.track('same', { context: { reentrant: true } });
      },
    });
    logger.warn('repeat'); logger.warn('repeat');
    logger.track('same'); logger.track('same');
    await flush(upload);
    expect(reasons).toEqual(['queue-overflow', 'deduplicated']);
    expect(sent).toHaveLength(3);
    expect(sent.filter(log => log.context?.reentrant)).toHaveLength(1);
  });

  it('accepts incremental configuration before lazy install and ignores replacement on a live uploader', async () => {
    const logger = initAemeath({
      platform: createNoopAdapter(), enableConsole: false, offlinePersistence: false,
      errorCapture: false, browserApiErrors: false, network: { enabled: false },
    });
    expect(logger.hasPlugin('deduplication')).toBe(false);
    const sent: string[] = [];
    initAemeath({ deduplication: identity, upload: async log => {
      sent.push(log.logId);
      return { success: true };
    } });
    initAemeath({ deduplication: { strategy: 'content' } });
    logger.track('same'); logger.track('same');
    await flush(logger.getPluginInstance('upload') as UploadPlugin);
    expect(new Set(sent).size).toBe(2);
  });

  it('keeps equally ranked independent entries in their original slots among legacy entries', async () => {
    const logger = host();
    const { upload, sent } = attach(logger, { deduplication: identity, getPriority: () => 1 });
    logger.track('A'); logger.warn('B'); logger.track('A'); logger.warn('B');
    await flush(upload);
    expect(sent.map(log => log.message)).toEqual(['A', 'B', 'A']);
  });

  it('stops sharing a directly detached uploader policy with its former logger', async () => {
    const previous = host();
    const current = host();
    const oldGuard = new SafeGuardPlugin({ rateLimit: 1 });
    const newGuard = new SafeGuardPlugin({ rateLimit: 1 });
    previous.use(oldGuard);
    current.use(newGuard);
    const { upload, sent } = attach(previous, { deduplication: identity });
    upload.uninstall();
    current.use(upload);
    for (const logger of [previous, current]) {
      logger.track('warmup');
      logger.track('same');
      logger.track('same');
    }
    await flush(upload);
    expect(oldGuard.getHealth().mergedCount).toBe(1);
    expect(newGuard.getHealth().mergedCount).toBe(0);
    expect(sent).toHaveLength(3);
  });
});
