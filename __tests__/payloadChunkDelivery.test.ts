import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AemeathLogger } from '../src/core/Logger';
import { initAemeath, resetAemeath } from '../src/singleton';
import { createNoopAdapter } from '../src/platform/noop';
import { PayloadSanitizePlugin } from '../src/plugins/PayloadSanitizePlugin';
import { BeforeSendPlugin } from '../src/plugins/BeforeSendPlugin';
import { PayloadCodecPlugin } from '../src/plugins/PayloadCodecPlugin';
import { OfflinePersistencePlugin } from '../src/plugins/OfflinePersistencePlugin';
import { UploadPlugin, type UploadCallback, type UploadPayload, type UploadResult } from '../src/plugins/UploadPlugin';
import { decodePayloadChunks, gzipJson, type PayloadChunk } from '../src/payload-codec';
import { LogLevel, type LogEntry } from '../src/types';
import { jsonBytes } from '../src/utils/payloadSanitize';

const levels = ['track'] as const;
const split = { maxBytes: 1024, maxParts: 32 };
const input = { series: 'demo', values: '微风🌲'.repeat(325) };
const cache = { enabled: true, key: 'sdk-chunk-test' };
const chunk = (log: LogEntry) => log.context?.$ap as PayloadChunk;
const ack = (log: LogEntry): UploadResult => ({ success: true, completedGroup: chunk(log)?.groupId });
const loggers: AemeathLogger[] = [];

function setup(onUpload: UploadCallback, policy: false | typeof split | undefined = split, offline = false) {
  const platform = createNoopAdapter();
  platform.storage = localStorage;
  const logger = new AemeathLogger({ enableConsole: false, ...(offline ? {} : { platform }) });
  loggers.push(logger);
  const queued: LogEntry[] = [], done: string[] = [], dropped: string[] = [], errors: string[] = [];
  logger.on('delivery:queued', e => queued.push(e.log));
  logger.on('delivery:delivered', e => done.push(e.log.logId));
  logger.on('delivery:dropped', e => dropped.push(e.log.logId));
  logger.on('payload:codec-error', e => errors.push(e.stage));
  const codec = gzipJson({ level: 0 });
  const encode = vi.fn(codec.encode);
  const beforeSend = vi.fn((log: LogEntry) => { if (log.context) delete log.context.secret; return log; });
  if (policy !== false) {
    logger.use(new PayloadSanitizePlugin({ maxBytes: false }));
    logger.use(new BeforeSendPlugin({ beforeSend }));
    logger.use(new PayloadCodecPlugin({
      levels, codec: { ...codec, encode }, keepContextKeys: ['series'], split: policy,
    }));
  }
  const upload = new UploadPlugin({
    cache: offline ? { enabled: false } : cache, saveOnUnload: false, onUpload,
    queue: { concurrency: 1 }, deduplication: { strategy: 'logId', levels },
  });
  logger.use(upload);
  return { logger, upload, queued, done, dropped, errors, encode, beforeSend };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  localStorage.removeItem(cache.key);
});
afterEach(() => {
  resetAemeath();
  for (const host of loggers.splice(0)) host.destroy();
  for (const key of Object.keys(localStorage)) if (key.startsWith(cache.key)) localStorage.removeItem(key);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('post-encoding upload', () => {
  it('sends bounded JSON, preserves the header and settles one owner only after final confirmation', async () => {
    const sent: UploadPayload[] = [];
    const a = setup(async log => {
      expect(a.done).toHaveLength(0);
      sent.push(log);
      const part = chunk(log);
      return part.index === part.total ? ack(log) : { success: true };
    });
    a.logger.track('采样', { tags: { category: '温度' }, context: { ...input, secret: 'remove-me' } });
    await vi.advanceTimersByTimeAsync(500);
    expect(a.queued).toHaveLength(1);
    const id = a.queued[0]!.logId;
    expect(sent.length).toBeGreaterThan(2);
    expect(sent).toHaveLength(chunk(sent[0]!).total);
    for (const [i, log] of sent.entries()) {
      expect(log.payloadMode).toBe('chunk-v1');
      expect(log.logId).toBe(id + '-' + (i + 1));
      expect(chunk(log)).toMatchObject({ groupId: id, index: i + 1 });
      expect(log.tags?.category).toBe('温度');
      expect(log.context?.series).toBe('demo');
      expect(jsonBytes(log)).toBeLessThanOrEqual(1024);
    }
    expect(new Set(sent.map(log => log.requestId)).size).toBe(sent.length);
    expect(a.encode).toHaveBeenCalledTimes(1);
    expect(a.beforeSend).toHaveBeenCalledTimes(1);
    expect(a.done).toEqual([id]);
    expect(a.dropped).toEqual([]);
    expect(await decodePayloadChunks(sent.map(chunk).reverse())).toEqual({ status: 'ok', groupId: id, value: input });
  });

  it('uses the one-record format when compression fits, and leaves unselected levels alone', async () => {
    const sent: LogEntry[] = [];
    const a = setup(async log => { sent.push(log); return { success: true }; });
    a.logger.track('small', { context: { n: 1 } });
    a.logger.info('ordinary', { context: input });
    await vi.advanceTimersByTimeAsync(500);
    expect(sent.map(l => l.payloadMode)).toEqual(['whole-v1', undefined]);
    expect(a.done).toHaveLength(2);
  });

  it('retries the same group from the start, with fresh request IDs and no second encode', async () => {
    const sent: LogEntry[] = [];
    const a = setup(async log => {
      sent.push(JSON.parse(JSON.stringify(log)));
      const result = sent.length === 2 ? { success: false, retryReason: 'server' as const } : ack(log);
      log.tags!.category = 'mutated';
      (log.context!.$ap as { data: string }).data = 'mutated';
      return result;
    });
    a.logger.track('sample', { tags: { category: 'original' }, context: input });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sent.length).toBeGreaterThan(4);
    expect(sent.slice(0, 2).map(chunk)).toEqual(sent.slice(2, 4).map(chunk));
    expect(sent.every(log => log.tags?.category === 'original')).toBe(true);
    expect(new Set(sent.map(l => l.requestId)).size).toBe(sent.length);
    expect(a.encode).toHaveBeenCalledTimes(1);
    expect(a.done).toEqual([chunk(sent[0]!).groupId]);
  });

  it.each(['missing', 'wrong', 'terminal'])('does not falsely confirm a group on %s acknowledgment', async mode => {
    const sent: LogEntry[] = [];
    const a = setup(async log => {
      sent.push(log);
      if (mode === 'terminal' && sent.length === 2) return { success: false, retryReason: 'payload' };
      return mode === 'wrong' ? { success: true, completedGroup: 'another' } : { success: true };
    });
    a.logger.track('sample', { context: input });
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent).toHaveLength(mode === 'terminal' ? 2 : chunk(sent[0]!).total);
    expect(a.done).toHaveLength(0);
    expect(a.dropped).toEqual([a.queued[0]!.logId]);
  });

  it.each([{ maxBytes: 256, maxParts: 32 }, { maxBytes: 1024, maxParts: 2 }])('rejects an impossible budget without a partial upload', async policy => {
    const send = vi.fn(async () => ({ success: true }));
    const a = setup(send, policy);
    a.logger.track('sample', { context: input });
    await vi.advanceTimersByTimeAsync(500);
    expect(a.errors).toEqual(['encoding']);
    expect(a.dropped).toHaveLength(1);
    expect(a.queued).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('persists one encoded owner and restores the same plan after turning off the writer', async () => {
    const a = setup(async () => ({ success: true }));
    a.upload.setOnUpload(null);
    a.logger.track('sample', { context: input });
    a.logger.destroy();
    const rows = JSON.parse(localStorage.getItem(cache.key)!);
    expect(rows).toHaveLength(1);
    const sent: LogEntry[] = [];
    const b = setup(async log => { sent.push(log); return ack(log); }, false);
    await vi.advanceTimersByTimeAsync(500);
    expect(b.encode).not.toHaveBeenCalled();
    expect(sent.length).toBeGreaterThan(1);
    expect(await decodePayloadChunks(sent.map(chunk))).toEqual({ status: 'ok', value: input, groupId: rows[0].log.logId });
    expect(b.done).toEqual([rows[0].log.logId]);
  });

  it('does not send corrupt persisted group data or an invalid plan as a whole record', async () => {
    const a = setup(async () => ({ success: true }));
    a.upload.setOnUpload(null);
    a.logger.track('one', { context: input });
    a.logger.track('two', { context: input });
    a.logger.destroy();
    const rows = JSON.parse(localStorage.getItem(cache.key)!);
    rows[0].log.context.$ap.data = 'AAAA' + rows[0].log.context.$ap.data.slice(4);
    rows[1].log.context.$ap.plan.chars = 0;
    localStorage.setItem(cache.key, JSON.stringify(rows));
    const send = vi.fn(async () => ({ success: true }));
    const b = setup(send, false);
    await vi.advanceTimersByTimeAsync(500);
    expect(send).not.toHaveBeenCalled();
    expect(b.dropped.sort()).toEqual(rows.map((r: { log: LogEntry }) => r.log.logId).sort());
  });

  it('restores a sealed group from offline storage with the writer disabled', async () => {
    const key = cache.key + '-offline';
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const a = setup(async () => ({ success: true }), split, true);
    const first = new OfflinePersistencePlugin({ storage: 'localstorage', key });
    a.logger.use(first);
    await first.whenReady();
    a.logger.track('sample', { context: input });
    await vi.advanceTimersByTimeAsync(500);
    expect(first.getStatus().pending).toBe(1);
    a.logger.destroy();
    online.mockReturnValue(true);
    const sent: LogEntry[] = [];
    const b = setup(async log => { sent.push(log); return ack(log); }, false, true);
    const second = new OfflinePersistencePlugin({ storage: 'localstorage', key });
    b.logger.use(second);
    await second.whenReady();
    await vi.advanceTimersByTimeAsync(2500);
    expect(b.done).toEqual([a.queued[0]!.logId]);
    expect(second.getStatus().pending).toBe(0);
    expect(await decodePayloadChunks(sent.map(chunk))).toMatchObject({ status: 'ok', value: input });
  });

  it('does not continue a stale group after uninstall or timeout', async () => {
    for (const mode of ['uninstall', 'timeout']) {
      let release!: () => void;
      const wait = new Promise<void>(done => { release = done; });
      const send = vi.fn(async (log: UploadPayload) => { await wait; return ack(log); });
      const a = setup(send);
      a.logger.track('sample', { context: input });
      await vi.advanceTimersByTimeAsync(200);
      expect(send).toHaveBeenCalledTimes(1);
      if (mode === 'uninstall') a.logger.uninstall('upload');
      else await vi.advanceTimersByTimeAsync(30_000);
      release();
      await vi.advanceTimersByTimeAsync(1);
      expect(send).toHaveBeenCalledTimes(1);
      a.logger.destroy();
      localStorage.removeItem(cache.key);
    }
  });

  it('shares the complete delivery with custom deduplication, never the individual pieces', async () => {
    const sent: LogEntry[] = [], done: string[] = [];
    const getKey = vi.fn(() => 'series');
    const logger = initAemeath({
      platform: createNoopAdapter(), enableConsole: false, errorCapture: false, browserApiErrors: false,
      offlinePersistence: false, network: { enabled: false }, cache: { enabled: false },
      payloadCodec: { levels, codec: gzipJson({ level: 0 }), split },
      deduplication: { strategy: 'custom', levels, getKey },
      upload: async log => { sent.push(log); return ack(log); },
    });
    logger.on('delivery:receipt', r => { if (r.state === 'delivered') done.push(r.logId); });
    logger.track('sample', { context: input });
    logger.track('sample', { context: input });
    await vi.advanceTimersByTimeAsync(500);
    expect(getKey).toHaveBeenCalledTimes(2);
    expect(new Set(done).size).toBe(2);
    expect(sent).toHaveLength(chunk(sent[0]!).total);
    expect(new Set(sent.map(l => chunk(l).groupId)).size).toBe(1);
  });

  it('does not accept a group confirmation inherited from the prototype', async () => {
    const a = setup(async log => Object.assign(Object.create({ completedGroup: chunk(log).groupId }), { success: true }));
    a.logger.track('sample', { context: input });
    await vi.advanceTimersByTimeAsync(500);
    expect(a.done).toEqual([]);
    expect(a.dropped).toEqual([a.queued[0]!.logId]);
  });

  it('stops before calling a replacement transport halfway through a group', async () => {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const first = vi.fn(async (log: UploadPayload) => { await wait; return ack(log); });
    const replacement = vi.fn(async (log: UploadPayload) => ack(log));
    const a = setup(first);
    a.logger.track('sample', { context: input });
    await vi.advanceTimersByTimeAsync(200);
    a.upload.setOnUpload(replacement);
    release();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(first).toHaveBeenCalledTimes(1);
    expect(chunk(replacement.mock.calls[0]![0]).index).toBe(1);
    expect(a.done).toEqual([a.queued[0]!.logId]);
  });

  it('rejects cached edits to the planned cut even when the number of parts stays the same', async () => {
    const a = setup(async () => ({ success: true }));
    a.upload.setOnUpload(null);
    a.logger.track('sample', { context: input });
    a.logger.destroy();
    const rows = JSON.parse(localStorage.getItem(cache.key)!);
    const envelope = rows[0].log.context.$ap;
    envelope.plan.chars -= 4;
    expect(Math.ceil(envelope.data.length / envelope.plan.chars)).toBe(envelope.plan.total);
    localStorage.setItem(cache.key, JSON.stringify(rows));
    const send = vi.fn(async (log: UploadPayload) => ack(log));
    const b = setup(send, false);
    await vi.advanceTimersByTimeAsync(500);
    expect(send).not.toHaveBeenCalled();
    expect(b.dropped).toEqual([rows[0].log.logId]);
  });

  it('passes through legacy caller-defined modes without an SDK envelope', async () => {
    const sent: LogEntry[] = [];
    const a = setup(async log => { sent.push(log); return { success: true }; }, false);
    a.upload.requeue({
      logId: 'legacy', timestamp: Date.now(), level: LogLevel.TRACK, message: 'sample',
      payloadMode: 'chunked-v1', context: { series: 'demo' },
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(sent.map(log => log.logId)).toEqual(['legacy']);
    expect(a.dropped).toEqual([]);
  });

  it('retains one terminal result when the final response accessor throws', async () => {
    const a = setup(async () => ({ success: true, get completedGroup(): never { throw Error(); } }));
    a.logger.track('sample', { context: input });
    await vi.advanceTimersByTimeAsync(500);
    expect(a.done).toEqual([]);
    expect(a.dropped).toEqual([a.queued[0]!.logId]);
  });

  it('does not reapply a second split protocol to an existing SDK group', async () => {
    const sent: LogEntry[] = [];
    const a = setup(async log => { sent.push(log); return ack(log); });
    a.logger.track('sample', { tags: { splitId: 'original', splitIndex: 1, splitTotal: 1 }, context: input });
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toHaveLength(0);
    expect(a.errors).toEqual(['encoding']);
    expect(a.dropped).toHaveLength(1);
  });
});
