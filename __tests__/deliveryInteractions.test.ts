import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AemeathLogger } from '../src/core/Logger';
import { BeforeSendPlugin } from '../src/plugins/BeforeSendPlugin';
import { DeduplicationPlugin } from '../src/plugins/DeduplicationPlugin';
import { OfflinePersistencePlugin } from '../src/plugins/OfflinePersistencePlugin';
import { PayloadCodecPlugin } from '../src/plugins/PayloadCodecPlugin';
import { PayloadSanitizePlugin } from '../src/plugins/PayloadSanitizePlugin';
import { SafeGuardPlugin } from '../src/plugins/SafeGuardPlugin';
import { SubmissionPlugin } from '../src/plugins/SubmissionPlugin';
import { UploadPlugin, type UploadPluginOptions } from '../src/plugins/UploadPlugin';
import { decodePayloadChunks, gzipJson, type PayloadChunk } from '../src/payload-codec';
import type { DeliveryGroup, LogEntry } from '../src/types';

const hosts: AemeathLogger[] = [];
const key = 'sdk-interaction';
const levels = ['track'] as const;
const custom = { levels, strategy: 'custom', getKey: () => 'sample' } as const;
const cache = { enabled: true, key: key + '-cache' };
const codec = { levels, codec: gzipJson({ level: 0 }), split: { maxBytes: 1100 } };
const sample = { value: 'test'.repeat(800) };

function setup(options: Partial<UploadPluginOptions> = {}) {
  const logger = new AemeathLogger({ enableConsole: false });
  hosts.push(logger);
  const sent: LogEntry[] = [];
  const upload = new UploadPlugin({
    cache: { enabled: false }, saveOnUnload: false,
    onUpload: async log => { sent.push(log); return { success: true }; }, ...options,
  });
  const plugin = new SubmissionPlugin();
  logger.use(plugin);
  logger.use(new PayloadSanitizePlugin({ maxBytes: false }));
  logger.use(upload);
  return { logger, plugin, upload, sent };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  for (const logger of hosts.splice(0)) logger.destroy();
  for (const name of Object.keys(localStorage)) if (name.startsWith(key)) localStorage.removeItem(name);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('handoff between guard, redaction and per-call admission', () => {
  it('does not replay a filtered call from the parking lot, but retains legacy parking', async () => {
    const { logger, plugin, sent } = setup();
    const guard = new SafeGuardPlugin({ mode: 'cautious' });
    logger.use(guard);
    logger.use(new DeduplicationPlugin(custom));
    (logger.extensions.pause as () => void)();
    const ticket = plugin.submit('track', 'filtered');
    logger.track('ordinary');
    expect(await ticket.done).toMatchObject({ state: 'filtered', reason: 'safe-guard' });
    (logger.extensions.resume as () => void)();
    await vi.advanceTimersByTimeAsync(500);
    expect(sent.map(entry => entry.message)).toEqual(['ordinary']);
  });

  it('does not retain a refused input for a delayed aggregate on the next retry', async () => {
    const { logger, plugin, upload, sent } = setup({ queue: { maxSize: 1 } });
    logger.use(new SafeGuardPlugin({ rateLimit: 1, mergeWindow: 500 }));
    upload.setOnUpload(null);
    logger.info('resident');
    const rejected = plugin.submit('track', 'sample', { context: { value: 'old' } });
    expect(await rejected.done).toMatchObject({ reason: 'queue-overflow', retryable: true });
    upload.setOnUpload(async log => { sent.push(log); return { success: true }; });
    await vi.advanceTimersByTimeAsync(100);
    const accepted = plugin.submit('track', 'sample', { context: { value: 'new' } });
    await vi.advanceTimersByTimeAsync(1200);
    expect(sent.map(entry => entry.context?.value)).toEqual([undefined, 'new']);
    expect((await accepted.done).stage).toBe('delivered');
  });

  it('never parks unredacted input on disk while a terminal codec is active', () => {
    const { logger } = setup();
    const storageKey = key + '-park';
    logger.use(new SafeGuardPlugin({ mode: 'strict', storageKey }));
    logger.use(new BeforeSendPlugin({ beforeSend(log) { delete log.context!.secret; return log; } }));
    logger.use(new PayloadCodecPlugin(codec));
    (logger.extensions.pause as () => void)();
    logger.track('blocked', { context: { secret: 'should-be-removed' } });
    logger.destroy();
    expect(localStorage.getItem(storageKey)).toBeNull();
  });

  it('rejects a failed redaction without changing the fallback of an ordinary nested call', async () => {
    const { logger, plugin, sent } = setup();
    logger.use(new BeforeSendPlugin({ beforeSend(log) {
      if (log.message === 'outer') logger.info('inner');
      throw new Error('redaction unavailable');
    } }));
    const ticket = plugin.submit('track', 'outer', { context: { secret: 'test' } });
    await vi.advanceTimersByTimeAsync(500);
    expect(sent.map(log => log.message)).toEqual(['inner']);
    expect(await ticket.done).toMatchObject({ state: 'rejected', reason: 'pipeline-failed' });
  });

  it('does not send a submission if its redactor is removed during the pipeline', async () => {
    const { logger, plugin, sent } = setup();
    logger.use(new BeforeSendPlugin({ beforeSend: () => null }));
    logger.use({ name: 'remove-filter', install() {}, beforeLog() { logger.uninstall('before-send'); } });
    const ticket = plugin.submit('track', 'private');
    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toEqual([]);
    expect((await ticket.done).state).toBe('rejected');
  });
});

describe('durable custom groups across repeated restarts', () => {
  it.each(['attached', 'detached'])('preserves both IDs after recovery without the policy and a second restart (%s)', async mode => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const attach = async (logger: AemeathLogger) => {
      const store = new OfflinePersistencePlugin({ storage: 'localstorage', key });
      logger.use(store);
      await store.whenReady();
      return store;
    };
    const a = setup({ deduplication: custom });
    a.logger.use(new PayloadCodecPlugin(codec));
    await attach(a.logger);
    const tickets = [1, 2].map(() => a.plugin.submit('track', 'measurement', { context: sample }));
    await vi.advanceTimersByTimeAsync(500);
    const ids = tickets.map(ticket => ticket.getSnapshot().logIds[0]);
    expect(tickets[1]!.getSnapshot()).toMatchObject({ count: 2, state: 'merged', stage: 'persisted' });
    a.logger.destroy();

    online.mockReturnValue(true);
    const b = setup({ cache, onUpload: () => new Promise(() => {}) });
    await attach(b.logger);
    await vi.advanceTimersByTimeAsync(500);
    expect(b.upload.isPending(ids[1]!)).toBe(true);
    expect(JSON.parse(localStorage.getItem(key + ':r:' + ids[0])!).sharedIds).toEqual(ids);
    if (mode === 'detached') expect(b.logger.uninstall('offline-persistence')).toBe(true);
    b.logger.destroy();
    const rows = JSON.parse(localStorage.getItem(cache.key) ?? '[]');
    if (mode === 'detached') expect(rows[0].sharedIds).toEqual(ids);
    else expect(rows).toEqual([]);

    const parts: PayloadChunk[] = [], delivered: string[] = [], groups: DeliveryGroup[] = [];
    const c = setup({ cache, onUpload: async log => {
      const part = log.context?.$ap as PayloadChunk;
      parts.push(part);
      return { success: true, completedGroup: part.groupId };
    } });
    c.logger.on('delivery:receipt', e => { if (e.state === 'delivered') delivered.push(e.logId); });
    c.logger.on('delivery:group', e => { if (e.state === 'delivered') groups.push(e); });
    const store = await attach(c.logger);
    await vi.advanceTimersByTimeAsync(2500);
    expect(parts.length).toBeGreaterThan(1);
    expect(await decodePayloadChunks(parts)).toMatchObject({ status: 'ok', value: sample });
    expect(delivered).toEqual(ids);
    expect(groups).toEqual([{ ownerLogId: ids[0], count: 2, mergedCount: 1, state: 'delivered' }]);
    expect(store.getStatus().pending).toBe(0);
  });
});
describe('encoded retries, pause and per-call accounting', () => {
  it.each(['pause', 'replace'] as const)('keeps the group after a binding change with zero retry budget (%s)', async mode => {
    const resumed: PayloadChunk[] = [];
    const send = async (log: LogEntry) => {
      const part = log.context?.$ap as PayloadChunk;
      resumed.push(part);
      return { success: true, completedGroup: part.groupId };
    };
    const { logger, plugin, upload } = setup({
      deduplication: custom, queue: { maxRetries: 0, offlinePolicy: 'legacy' },
      onUpload: async () => {
        upload.setOnUpload(mode === 'pause' ? null : send);
        return { success: true };
      },
    });
    logger.use(new PayloadCodecPlugin(codec));
    const first = plugin.submit('track', 'measurement', { context: sample });
    const second = plugin.submit('track', 'measurement', { context: sample });
    await vi.advanceTimersByTimeAsync(500);
    if (mode === 'pause') {
      expect(first.getSnapshot().final).toBe(false);
      upload.setOnUpload(send);
    }
    await vi.advanceTimersByTimeAsync(5000);
    expect(resumed[0]?.index).toBe(1);
    expect(await decodePayloadChunks(resumed)).toMatchObject({ status: 'ok', value: sample });
    for (const ticket of [first, second]) expect(await ticket.done).toMatchObject({ stage: 'delivered', count: 2 });
  });

  it('still charges a cancellation returned by the application against its retry budget', async () => {
    const { logger, plugin } = setup({
      queue: { maxRetries: 0, offlinePolicy: 'legacy' },
      onUpload: async () => ({ success: false, retryReason: 'cancelled' }),
    });
    logger.use(new PayloadCodecPlugin(codec));
    const ticket = plugin.submit('track', 'measurement', { context: sample });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await ticket.done).toMatchObject({ state: 'rejected', reason: 'max-retries' });
  });

  it('protects error evidence across whole-record attempts', async () => {
    const headers: string[] = [];
    const { logger, plugin } = setup({
      deduplication: custom,
      onUpload: async entry => {
        headers.push(entry.error!.value);
        if (headers.length === 1) {
          entry.error!.value = 'changed by uploader';
          return { success: false, retryReason: 'server' };
        }
        return { success: true };
      },
    });
    logger.use(new PayloadCodecPlugin({ levels: ['error'], codec: gzipJson() }));
    const ticket = plugin.submit('error', 'failure', { error: new Error('original'), context: { n: 1 } });
    await vi.advanceTimersByTimeAsync(5000);
    expect((await ticket.done).stage).toBe('delivered');
    expect(headers).toEqual(['original', 'original']);
  });
});
