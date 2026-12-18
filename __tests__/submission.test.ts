import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AemeathLogger } from '../src/core/Logger';
import { BeforeSendPlugin } from '../src/plugins/BeforeSendPlugin';
import { CrossTabDeliveryPlugin } from '../src/plugins/CrossTabDeliveryPlugin';
import { DeduplicationPlugin } from '../src/plugins/DeduplicationPlugin';
import { OfflinePersistencePlugin } from '../src/plugins/OfflinePersistencePlugin';
import { PayloadCodecPlugin } from '../src/plugins/PayloadCodecPlugin';
import { PayloadSanitizePlugin } from '../src/plugins/PayloadSanitizePlugin';
import { SubmissionPlugin, type SubmissionOptions, type SubmissionSnapshot } from '../src/plugins/SubmissionPlugin';
import { UploadPlugin, type UploadPluginOptions, type UploadResult } from '../src/plugins/UploadPlugin';
import { gzipJson, type PayloadChunk } from '../src/payload-codec';
import type { DeliveryGroup, LogEntry } from '../src/types';

const loggers: AemeathLogger[] = [];
const custom = { strategy: 'custom', levels: ['track', 'error'], getKey: () => 'private-key' } as const;
const byId = { strategy: 'logId' } as const;
const large = { context: { first: 'a'.repeat(35000), second: 'b'.repeat(35000) } };
const key = 'sdk-submission';
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  for (const logger of loggers.splice(0)) logger.destroy();
  for (const name of Object.keys(localStorage)) if (name.startsWith(key + ':')) localStorage.removeItem(name);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(options: Partial<UploadPluginOptions> = {}, limits?: SubmissionOptions) {
  const logger = new AemeathLogger({ enableConsole: false });
  loggers.push(logger);
  const sent: LogEntry[] = [], groups: DeliveryGroup[] = [];
  const plugin = new SubmissionPlugin(limits);
  const upload = new UploadPlugin({
    cache: { enabled: false }, saveOnUnload: false,
    onUpload: async log => { sent.push(log); return { success: true }; }, ...options,
  });
  logger.use(plugin);
  logger.use(new PayloadSanitizePlugin());
  logger.use(upload);
  logger.on('delivery:group', event => groups.push(event));
  return { logger, plugin, upload, sent, groups };
}

describe('opt-in submission tickets', () => {
  it('leaves legacy calls alone and replays synchronous filtering to late subscribers', async () => {
    const { logger, plugin, sent } = setup();
    logger.use(new BeforeSendPlugin({ beforeSend: log => log.message === 'blocked' ? null : log }));
    expect(logger.track('legacy')).toBeUndefined();
    expect(logger.info('blocked')).toBeUndefined();
    const ticket = plugin.submit('info', 'blocked');
    const snapshot = ticket.getSnapshot();
    expect(snapshot).toMatchObject({ state: 'filtered', reason: 'before-send', stage: 'none', final: true });
    expect(await ticket.done).toBe(snapshot);
    const seen = vi.fn();
    ticket.subscribe(seen);
    expect(seen).toHaveBeenCalledWith(snapshot);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot.logIds)).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    expect(sent.map(l => l.message)).toEqual(['legacy']);
  });

  it('separates an intentional filter, an invalid hook, and a sanitizer rejection', async () => {
    const { logger, plugin, upload } = setup();
    logger.use({ name: 'check', install() {}, beforeLog(_, message) {
      if (message === 'filter') return false;
      if (message === 'throw') throw new Error('not public');
      return undefined;
    } });
    expect(await plugin.submit('info', 'filter').done).toMatchObject({ state: 'filtered', reason: 'check' });
    expect(await plugin.submit('info', 'throw').done).toMatchObject({ state: 'rejected', reason: 'pipeline-failed' });
    expect(await plugin.submit('info', 'too big', { context: { value: 'a'.repeat(80000) } }).done)
      .toMatchObject({ state: 'rejected', reason: 'payload-sanitize' });
    expect(upload.getQueueStatus().length).toBe(0);
  });

  it('preserves the current queue when only one slot remains, without changing legacy eviction', async () => {
    const { logger, plugin, upload } = setup({ queue: { maxSize: 200 }, deduplication: byId });
    upload.setOnUpload(null);
    const drops: string[] = [];
    logger.on('upload:drop', ({ log }) => drops.push(log.message));
    for (let i = 0; i < 199; i++) logger.track('old-' + i);
    const [one, two, three] = ['1', '2', '3'].map(value => plugin.submit('track', value));
    expect(one!.getSnapshot()).toMatchObject({ state: 'accepted', stage: 'memory', final: false });
    for (const ticket of [two!, three!]) expect(await ticket.done)
      .toMatchObject({ state: 'rejected', reason: 'queue-overflow', retryable: true, stage: 'none' });
    expect(drops).toEqual([]);
    logger.track('legacy');
    expect(drops).toEqual(['old-0']);
    expect(upload.getQueueStatus().length).toBe(200);
  });

  it('reports eviction and content deduplication without claiming a verified merge', async () => {
    const { plugin, upload, logger } = setup({ queue: { maxSize: 1 } });
    upload.setOnUpload(null);
    const evicted = plugin.submit('info', 'one');
    logger.info('two');
    expect(await evicted.done).toMatchObject({ state: 'rejected', reason: 'queue-overflow' });
    const b = setup();
    b.logger.info('same');
    const deduplicated = b.plugin.submit('info', 'same');
    await vi.advanceTimersByTimeAsync(1000);
    expect(await deduplicated.done).toMatchObject({ state: 'filtered', reason: 'deduplicated' });
  });

  it('isolates observers, supports unsubscribe and does not trust public event injection', async () => {
    const { plugin, logger, upload } = setup();
    upload.setOnUpload(null);
    const ticket = plugin.submit('info', 'example');
    const updates: SubmissionSnapshot[] = [];
    const unsubscribe = ticket.subscribe(item => updates.push(item));
    ticket.subscribe(() => { throw Error('ignore'); });
    ticket.subscribe(async () => { throw Error('ignore'); });
    unsubscribe();
    const id = ticket.getSnapshot().logIds[0]!;
    logger.emit('delivery:persisted', { logId: id, capturedAt: 1, bytes: 1, backend: 'indexeddb' });
    logger.emit('delivery:delivered', { log: { logId: id } as LogEntry });
    expect(ticket.getSnapshot().stage).toBe('memory');
    upload.setOnUpload(async () => ({ success: true }));
    await vi.advanceTimersByTimeAsync(500);
    expect(await ticket.done).toMatchObject({ state: 'accepted', stage: 'delivered', final: true });
    expect(updates.map(item => item.stage)).toEqual(['memory']);
  });

  it('bounds active tickets, releases on timeout, and ignores late completion without cancelling delivery', async () => {
    const { plugin, upload } = setup({}, { maxPending: 1, timeoutMs: 100 });
    upload.setOnUpload(null);
    const one = plugin.submit('track', 'one');
    expect(await plugin.submit('track', 'two').done).toMatchObject({ reason: 'pending-limit', retryable: true });
    await vi.advanceTimersByTimeAsync(100);
    const expired = await one.done;
    expect(expired).toMatchObject({ reason: 'timeout', retryable: false, stage: 'memory' });
    const three = plugin.submit('track', 'three');
    expect(three.getSnapshot().stage).toBe('memory');
    const sent: string[] = [];
    upload.setOnUpload(async log => { sent.push(log.message); return { success: true }; });
    await vi.advanceTimersByTimeAsync(1000);
    expect(one.getSnapshot()).toBe(expired);
    expect(sent.sort()).toEqual(['one', 'three']);
  });

  it.each(['upload', 'submission', 'destroy', 'direct'])('settles on %s teardown and rejects unavailable calls', async mode => {
    const { plugin, logger, upload } = setup();
    const ticket = plugin.submit('track', 'example');
    if (mode === 'destroy') logger.destroy();
    else if (mode === 'direct') upload.uninstall();
    else logger.uninstall(mode);
    expect(await ticket.done).toMatchObject({ state: 'rejected', final: true, retryable: false });
    expect(await plugin.submit('track', 'late').done).toMatchObject({ state: 'rejected', retryable: true });
  });

  it('refuses substituted identities, unrelated fan-out and incomplete field groups', async () => {
    const { plugin, logger, sent } = setup();
    logger.use({ name: 'transform', priority: 9999, install() {}, afterLog(log) {
      if (log.message === 'substitute') return { ...log, logId: 'other' };
      if (log.message === 'duplicate') return [log, log];
      return Number(log.tags?.splitIndex) === 2 ? false : log;
    } });
    for (const name of ['substitute', 'duplicate']) {
      expect(await plugin.submit('info', name).done).toMatchObject({ state: 'rejected', reason: 'invalid-identity' });
    }
    expect(await plugin.submit('info', 'large', large).done).toMatchObject({ state: 'filtered', reason: 'transform' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toHaveLength(0);
  });

  it('requires every field split to fit and finish, including a failure after the first success', async () => {
    const a = setup({ queue: { maxSize: 1 } });
    expect(await a.plugin.submit('track', 'large', large).done).toMatchObject({ reason: 'group-too-large', retryable: false });
    expect(a.upload.getQueueStatus().length).toBe(0);
    let complete!: (result: UploadResult) => void;
    const b = setup({ queue: { concurrency: 1 }, onUpload: async log => Number(log.tags?.splitIndex) === 1
      ? { success: true } : new Promise(resolve => { complete = resolve; }) });
    const ticket = b.plugin.submit('track', 'large', large);
    expect(ticket.getSnapshot().logIds).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(ticket.getSnapshot()).toMatchObject({ stage: 'memory', final: false });
    complete({ success: false, shouldRetry: false });
    await vi.advanceTimersByTimeAsync(500);
    expect(await ticket.done).toMatchObject({ state: 'rejected', reason: 'no-retry' });
  });

  it.each([true, false])('requires a complete encoded group acknowledgment (ack=%s)', async ack => {
    const levels = ['track'] as const;
    const sent: LogEntry[] = [];
    const { plugin, logger } = setup({ deduplication: byId, onUpload: async log => {
      sent.push(log);
      return { success: true, completedGroup: ack ? (log.context?.$ap as PayloadChunk).groupId : undefined };
    } });
    logger.uninstall('payload-sanitize');
    logger.use(new PayloadSanitizePlugin({ maxBytes: false }));
    logger.use(new PayloadCodecPlugin({ levels, codec: gzipJson({ level: 0 }), split: { maxBytes: 1024, maxParts: 32 } }));
    const ticket = plugin.submit('track', 'encoded', { context: { value: 'abcdef'.repeat(500) } });
    expect(ticket.getSnapshot().logIds).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(sent.length).toBeGreaterThan(1);
    expect((await ticket.done).stage === 'delivered').toBe(ack);
  });
});
describe('logical member counts', () => {
  it('counts members per owner, distinguishes conflicts and isolates keys and error evidence', async () => {
    const { plugin, logger, sent, groups } = setup();
    logger.use(new DeduplicationPlugin(custom));
    const calls = Array.from({ length: 10 }, () => plugin.submit('track', 'sample', { context: { value: 1 } }));
    const conflict = plugin.submit('track', 'sample', { context: { value: 2 } });
    const error = new Error('example');
    const errors = Array.from({ length: 10 }, () => plugin.submit('error', 'error', { error }));
    const owner = calls[0]!.getSnapshot().logIds[0];
    expect(new Set(calls.map(ticket => ticket.id)).size).toBe(10);
    expect(calls[0]!.getSnapshot()).toMatchObject({ state: 'accepted', ownerLogId: owner, count: 10 });
    expect(calls[9]!.getSnapshot()).toMatchObject({ state: 'merged', ownerLogId: owner, count: 10 });
    expect(conflict.getSnapshot().count).toBe(1);
    await vi.advanceTimersByTimeAsync(2500);
    for (const ticket of calls) expect(await ticket.done).toMatchObject({ stage: 'delivered', count: 10, mergedCount: 9 });
    for (const ticket of errors) expect(await ticket.done).toMatchObject({ stage: 'delivered', count: 1, mergedCount: 0 });
    expect(sent).toHaveLength(12);
    expect(sent.every(log => !('count' in log) && !('mergedCount' in log) && !('sharedIds' in log))).toBe(true);
    expect(groups.filter(group => group.state === 'delivered').map(group => group.count).sort()).toEqual([1, 10]);
    expect(JSON.stringify([sent, groups, await calls[0]!.done])).not.toContain('private-key');
  });

  it('includes in-flight members and legacy calls once, independently of attempt count', async () => {
    let first!: (result: UploadResult) => void;
    const request = new Promise<UploadResult>(resolve => { first = resolve; });
    const sent: string[] = [];
    const { logger, groups, plugin } = setup({ deduplication: custom, onUpload: async log => {
      sent.push(log.logId);
      return sent.length === 1 ? request : { success: true };
    } });
    logger.track('same');
    await vi.advanceTimersByTimeAsync(100);
    expect(sent).toHaveLength(1);
    const alias = plugin.submit('track', 'same');
    logger.track('same');
    expect(alias.getSnapshot()).toMatchObject({ state: 'merged', stage: 'memory', count: 3 });
    expect(groups[groups.length - 1]).toMatchObject({ state: 'attempt', count: 3 });
    first({ success: false, retryReason: 'server' });
    await vi.advanceTimersByTimeAsync(10000);
    expect(sent).toEqual([sent[0], sent[0]]);
    expect(await alias.done).toMatchObject({ state: 'merged', stage: 'delivered', count: 3, mergedCount: 2 });
    expect(groups.filter(g => g.state === 'delivered')).toEqual([
      { state: 'delivered', ownerLogId: sent[0], count: 3, mergedCount: 2 },
    ]);
  });

  it('uses persisted membership after restart, seals the saved group and detaches old tickets', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const a = setup({ deduplication: custom });
    const store = new OfflinePersistencePlugin({ storage: 'localstorage', key });
    a.logger.use(store);
    await store.whenReady();
    const one = a.plugin.submit('track', 'same');
    const two = a.plugin.submit('track', 'same');
    await vi.advanceTimersByTimeAsync(500);
    expect(one.getSnapshot()).toMatchObject({ state: 'accepted', stage: 'persisted', count: 2 });
    expect(two.getSnapshot()).toMatchObject({ state: 'merged', stage: 'persisted', count: 2 });
    const three = a.plugin.submit('track', 'same');
    await vi.advanceTimersByTimeAsync(500);
    expect(three.getSnapshot()).toMatchObject({ state: 'accepted', stage: 'persisted', count: 1 });
    a.logger.destroy();
    expect(await two.done).toMatchObject({ state: 'rejected', stage: 'persisted', retryable: false });
    online.mockReturnValue(true);
    const b = setup();
    const replay = new OfflinePersistencePlugin({ storage: 'localstorage', key });
    b.logger.use(replay);
    await replay.whenReady();
    await vi.advanceTimersByTimeAsync(2500);
    expect(b.groups.filter(g => g.state === 'delivered').map(g => g.count).sort()).toEqual([1, 2]);
    expect(b.sent).toHaveLength(2);
    expect(two.getSnapshot().stage).toBe('persisted');
  });

  it('handles nested sharing from an enqueue listener and a later terminal refusal once', async () => {
    const { plugin, logger } = setup({ deduplication: custom, onUpload: async () => ({ success: false, shouldRetry: false }) });
    let nested!: ReturnType<typeof plugin.submit>;
    logger.on('upload:enqueued', () => { nested = plugin.submit('track', 'same'); });
    const first = plugin.submit('track', 'same');
    expect(first.getSnapshot().count).toBe(2);
    await vi.advanceTimersByTimeAsync(500);
    for (const ticket of [first, nested]) expect(await ticket.done)
      .toMatchObject({ state: 'rejected', reason: 'no-retry', count: 2, mergedCount: 1 });
  });
});
describe('reentrant lifecycle', () => {
  it('commits success before an upload listener can destroy the host', async () => {
    const { plugin, logger } = setup({ deduplication: custom });
    const first = plugin.submit('track', 'same');
    const second = plugin.submit('track', 'same');
    logger.on('upload:success', () => logger.destroy());
    await vi.advanceTimersByTimeAsync(1000);
    for (const ticket of [first, second]) expect(await ticket.done).toMatchObject({ stage: 'delivered', count: 2 });
  });

  it('does not feed synchronous group observers back into themselves', () => {
    const { plugin, logger } = setup({ deduplication: custom });
    let calls = 0;
    logger.on('delivery:group', () => {
      if (++calls < 5) logger.track('same');
    });
    const ticket = plugin.submit('track', 'same');
    expect(calls).toBe(1);
    expect(ticket.getSnapshot().count).toBe(2);
  });

  it('never lets a priority callback use a tracked admission to evict an earlier item', () => {
    let reentered = false;
    const { plugin, logger, upload } = setup({ queue: { maxSize: 1 }, getPriority() {
      if (!reentered) {
        reentered = true;
        logger.info('inner');
      }
      return 0;
    } });
    upload.setOnUpload(null);
    const dropped: string[] = [];
    logger.on('upload:drop', ({ log }) => dropped.push(log.message));
    const ticket = plugin.submit('info', 'outer');
    expect(dropped).toEqual(['outer']);
    expect(ticket.getSnapshot()).toMatchObject({ state: 'rejected', reason: 'queue-overflow' });
  });

  it('tracks the offline handoff across an eviction during the original enqueue', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const { plugin, logger } = setup({ queue: { maxSize: 1 } });
    const store = new OfflinePersistencePlugin({ storage: 'localstorage', key });
    logger.use(store);
    await store.whenReady();
    logger.on('upload:enqueued', ({ log }) => { if (log.message === 'one') logger.info('two'); });
    const ticket = plugin.submit('info', 'one');
    expect(ticket.getSnapshot()).toMatchObject({ state: 'pending', stage: 'none' });
    await vi.advanceTimersByTimeAsync(1000);
    expect(ticket.getSnapshot()).toMatchObject({ state: 'accepted', stage: 'persisted' });
  });
});
describe('multiple copies of one delivery', () => {
  it('retains the memory milestone if only the offline copy is lost', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const { logger, plugin, upload } = setup();
    const store = new OfflinePersistencePlugin({ storage: 'localstorage', key });
    logger.use(store);
    await store.whenReady();
    let saved!: LogEntry;
    logger.on('log', entry => { saved = entry; });
    const ticket = plugin.submit('track', 'one');
    await vi.advanceTimersByTimeAsync(500);
    expect(ticket.getSnapshot().stage).toBe('persisted');
    upload.reportExternalDrop(saved, { source: 'offline-store', reason: 'storage-rejected', retryCount: 0 });
    expect(upload.isPending(saved.logId)).toBe(true);
    expect(ticket.getSnapshot()).toMatchObject({ state: 'accepted', stage: 'memory', final: false });
  });

  it('can confirm a persisted owner after its memory copy was evicted, only with cross-tab support', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const { logger, plugin, upload } = setup({ queue: { maxSize: 1 }, deduplication: custom });
    const store = new OfflinePersistencePlugin({ storage: 'localstorage', key });
    logger.use(store);
    await store.whenReady();
    const ticket = plugin.submit('track', 'same');
    logger.track('same');
    const id = ticket.getSnapshot().ownerLogId!;
    await vi.advanceTimersByTimeAsync(500);
    logger.track('new');
    await vi.advanceTimersByTimeAsync(500);
    expect(upload.isPending(id)).toBe(false);
    expect(ticket.getSnapshot().stage).toBe('persisted');
    upload.acknowledgeDelivered(id);
    expect(ticket.getSnapshot().stage).toBe('persisted');
    logger.use(new CrossTabDeliveryPlugin());
    upload.acknowledgeDelivered(id);
    expect(ticket.getSnapshot()).toMatchObject({ stage: 'delivered', count: 2 });
  });
});
