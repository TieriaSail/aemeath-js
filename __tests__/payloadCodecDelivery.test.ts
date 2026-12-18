import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OfflinePersistencePlugin } from '../src/plugins/OfflinePersistencePlugin';
import { AemeathLogger } from '../src/core/Logger';
import { createNoopAdapter } from '../src/platform/noop';
import { initAemeath, resetAemeath, getAemeath } from '../src/singleton';
import { PayloadSanitizePlugin } from '../src/plugins/PayloadSanitizePlugin';
import { PayloadCodecPlugin } from '../src/plugins/PayloadCodecPlugin';
import { BeforeSendPlugin } from '../src/plugins/BeforeSendPlugin';
import { DeduplicationPlugin } from '../src/plugins/DeduplicationPlugin';
import { UploadPlugin, classifyHttpUploadResponse, type UploadPluginOptions } from '../src/plugins/UploadPlugin';
import { decodePayload, gzipJson } from '../src/payload-codec';
import type { LogEntry } from '../src/types';

const levels = ['track', 'info'] as const;
const cache = { key: 'codec-cache', enabled: true };
const loggers: AemeathLogger[] = [];

function attach(onUpload: UploadPluginOptions['onUpload'], enabled = true) {
  const platform = createNoopAdapter();
  platform.storage = localStorage;
  const logger = new AemeathLogger({ platform, enableConsole: false });
  loggers.push(logger);
  const upload = new UploadPlugin({ cache, onUpload, saveOnUnload: false });
  const codec = gzipJson();
  const encode = vi.fn(codec.encode);
  const beforeSend = vi.fn((entry: LogEntry) => {
    if (entry.context) delete entry.context.token;
    return entry;
  });
  if (enabled) {
    logger.use(new DeduplicationPlugin({ strategy: 'logId', levels }));
    logger.use(new PayloadSanitizePlugin({ maxBytes: false }));
    logger.use(new BeforeSendPlugin({ beforeSend }));
    logger.use(new PayloadCodecPlugin({ levels, codec: { ...codec, encode }, keepContextKeys: ['sampleId'] }));
  }
  logger.use(upload);
  return { logger, upload, encode, beforeSend };
}

beforeEach(() => {
  localStorage.removeItem(cache.key);
  vi.useFakeTimers();
});
afterEach(() => {
  for (const logger of loggers.splice(0)) logger.destroy();
  resetAemeath();
  localStorage.removeItem(cache.key);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('delivery of whole records', () => {
  it('keeps independent same-title reports and one immutable encoded value across retries', async () => {
    const sent: LogEntry[] = [];
    const { logger, encode, beforeSend } = attach(async entry => {
      sent.push(entry);
      return sent.length === 1 ? { success: false, retryReason: 'server' } : { success: true };
    });
    const body = 'a'.repeat(1024 * 1024);
    const source = { sampleId: 'a', body, token: 'private' };
    logger.track('same', { context: source });
    source.sampleId = 'b';
    logger.track('same', { context: source });
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent.map(log => log.context?.sampleId)).toEqual(['a', 'b', 'a']);
    expect(sent[0]?.logId).toBe(sent[2]?.logId);
    expect(sent[0]?.logId).not.toBe(sent[1]?.logId);
    expect(new Set(sent.map(log => log.requestId)).size).toBe(3);
    expect(sent[0]?.context?.$ap).toEqual(sent[2]?.context?.$ap);
    expect(encode).toHaveBeenCalledTimes(2);
    expect(beforeSend).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
    expect(await decodePayload(sent[2]?.context?.$ap)).toEqual({ status: 'ok', value: { sampleId: 'a', body } });
  });

  it('restores sealed cache after rollback and legacy records after opt-in, without a second pass', async () => {
    const write = attach(async () => ({ success: true }));
    write.upload.setOnUpload(null);
    write.logger.info('same', { context: { sampleId: 'a', token: 'private' } });
    write.logger.info('same', { context: { sampleId: 'b', token: 'private' } });
    write.logger.destroy();
    const saved = localStorage.getItem(cache.key)!;
    expect(JSON.parse(saved)).toHaveLength(2);
    expect(saved).not.toContain('private');
    const sent: LogEntry[] = [];
    const legacy = attach(async log => { sent.push(log); return { success: true }; }, false);
    await vi.advanceTimersByTimeAsync(1500);
    expect(sent.map(log => log.context?.sampleId)).toEqual(['a', 'b']);
    expect(sent.every(log => log.payloadMode === 'whole-v1')).toBe(true);
    legacy.upload.setOnUpload(null);
    legacy.logger.info('plain', { context: { version: 0 } });
    legacy.logger.info('field', { context: { customFormat: 'legacy', data: 'original' } });
    legacy.logger.destroy();
    const restore = attach(async log => { sent.push(log); return { success: true }; });
    await vi.advanceTimersByTimeAsync(1500);
    expect(restore.encode).not.toHaveBeenCalled();
    expect(restore.beforeSend).not.toHaveBeenCalled();
    expect(sent.slice(2).map(log => log.context)).toEqual([{ version: 0 }, { customFormat: 'legacy', data: 'original' }]);
  });

  it('preserves the encoded body if a callback edits a restored attempt', async () => {
    const write = attach(async () => ({ success: true }));
    write.upload.setOnUpload(null);
    write.logger.info('restored', { context: { sampleId: 'a' } });
    write.logger.destroy();
    const attempts: string[] = [];
    attach(async log => {
      const ap = log.context?.$ap as { data: string };
      attempts.push(ap.data);
      if (attempts.length === 1) {
        ap.data = 'mutated';
        return { success: false, retryReason: 'server' };
      }
      return { success: true };
    }, false);
    await vi.advanceTimersByTimeAsync(5000);
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[0]);
  });

  it('replays the original sealed log from offline storage with the upload cache disabled', async () => {
    const key = 'whole-offline-test';
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const sent: LogEntry[] = [];
    const codec = gzipJson();
    const encode = vi.fn(codec.encode);
    const start = async () => {
      const logger = new AemeathLogger({ enableConsole: false });
      loggers.push(logger);
      logger.use(new PayloadSanitizePlugin({ maxBytes: false }));
      logger.use(new PayloadCodecPlugin({ levels, codec: { ...codec, encode } }));
      logger.use(new UploadPlugin({
        cache: { enabled: false }, saveOnUnload: false,
        onUpload: async log => { sent.push(log); return { success: true }; },
      }));
      const offline = new OfflinePersistencePlugin({ storage: 'localstorage', key });
      logger.use(offline);
      await offline.whenReady();
      return { logger, offline };
    };
    try {
      const first = await start();
      const seen: LogEntry[] = [];
      first.logger.on('log', entry => seen.push(entry));
      first.logger.track('offline', { context: { body: 'only inside the payload' } });
      await vi.advanceTimersByTimeAsync(500);
      expect(first.offline.getStatus().pending).toBe(1);
      const stored = localStorage.getItem(key + ':r:' + seen[0]!.logId);
      expect(stored).toContain('whole-v1');
      expect(stored).not.toContain('only inside the payload');
      expect(sent).toHaveLength(0);
      first.logger.destroy();
      online.mockReturnValue(true);
      const second = await start();
      await vi.advanceTimersByTimeAsync(1500);
      expect(sent).toHaveLength(1);
      expect(sent[0]?.logId).toBe(seen[0]?.logId);
      expect(sent[0]?.context).toEqual(seen[0]?.context);
      expect(sent[0]?.tags?.offlineReplay).toBe(true);
      expect(encode).toHaveBeenCalledTimes(1);
      expect(second.offline.getStatus().pending).toBe(0);
    } finally {
      for (const name of Object.keys(localStorage)) if (name.startsWith(key + ':')) localStorage.removeItem(name);
    }
  });

  it('settles HTTP 413 once with the original identity and no split', async () => {
    const sent: LogEntry[] = [];
    const { logger, encode } = attach(async log => { sent.push(log); return classifyHttpUploadResponse(413); });
    const drops = vi.fn();
    logger.on('upload:drop', drops);
    logger.track('whole', { context: { body: '大'.repeat(40000) } });
    await vi.advanceTimersByTimeAsync(10000);
    expect(encode).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(1);
    expect(drops).toHaveBeenCalledTimes(1);
    expect(drops).toHaveBeenCalledWith(expect.objectContaining({
      reason: 'no-retry', log: expect.objectContaining({ logId: sent[0]?.logId }),
    }));
    expect(sent[0]?.tags?.splitId).toBeUndefined();
  });

  it('honors an explicit server retry delay without changing default 413 handling', async () => {
    expect(classifyHttpUploadResponse(413, '5')).toMatchObject({ shouldRetry: false, retryReason: 'payload' });
    const sent: LogEntry[] = [];
    const { logger, upload, encode } = attach(async log => {
      sent.push(log);
      return sent.length === 1
        ? { success: false, shouldRetry: true, retryReason: 'server', retryAfter: '5' }
        : { success: true };
    });
    const confirmed = vi.fn();
    logger.on('delivery:delivered', confirmed);
    logger.track('whole', { context: { value: 42 } });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toHaveLength(1);
    await upload.flush();
    await vi.advanceTimersByTimeAsync(3900);
    expect(sent).toHaveLength(1);
    expect(confirmed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent).toHaveLength(2);
    expect(confirmed).toHaveBeenCalledTimes(1);
    expect(encode).toHaveBeenCalledTimes(1);
    expect(sent[1]?.context).toEqual(sent[0]?.context);
    expect(sent[1]?.logId).toBe(sent[0]?.logId);
    expect(sent[1]?.requestId).not.toBe(sent[0]?.requestId);
  });

  it('upgrades a fallback singleton explicitly and keeps installation stable across repeat init', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const logger = getAemeath();
    const payloadCodec = { levels, codec: gzipJson() };
    initAemeath({ payloadCodec, payloadSanitize: { maxBytes: false } });
    const current = logger.getPluginInstance('payload-codec');
    initAemeath({ payloadSanitize: false });
    expect(current).toBeInstanceOf(PayloadCodecPlugin);
    expect(logger.getPluginInstance('payload-codec')).toBe(current);
    const seen: LogEntry[] = [];
    logger.on('log', entry => seen.push(entry));
    logger.track('fallback', { context: { body: 'x'.repeat(70000) } });
    expect(seen[0]?.payloadMode).toBe('whole-v1');
  });
});
