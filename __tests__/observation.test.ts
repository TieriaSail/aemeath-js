import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { AemeathLogger } from '../src/core/Logger';
import { ObservationSession, ObservationPlugin, readLink, eventTransport } from '../src/observation';
import { LogLevel, type LogEntry } from '../src/types';

const vectors = JSON.parse(readFileSync('contracts/examples.json', 'utf8'));
const grant = { mode: 'send', policyVersion: 'p1' } as const;
const options = { scope: 'test', identityEpoch: 1, grant };

it('projects only known fields and refuses incompatible or ambiguous input', () => {
  for (const x of vectors.valid) expect(readLink(x)).toBeDefined();
  for (const x of vectors.invalid) expect(readLink(x)).toBeUndefined();
  expect(readLink(vectors.valid[1])).toEqual(vectors.valid[0]);
  const unknown = Object.defineProperty({ ...vectors.valid[0] }, 'future', { get: () => { throw Error(); } });
  expect(readLink(unknown)).toEqual(vectors.valid[0]);
});

it('reanchors on drift and clock rollback, including time zero', () => {
  let index = 0;
  const s = new ObservationSession({ ...options, wall: () => vectors.clock[index].wall,
    monotonic: () => vectors.clock[index].tick });
  for (; index < vectors.clock.length; index++) {
    expect(s.snapshot()).toMatchObject({ elapsedMs: vectors.clock[index].elapsed, clockEpoch: vectors.clock[index].epoch });
  }
});

it('records two attempts and one explicit result without stealing concurrent ownership', () => {
  let now = 0;
  const session = new ObservationSession({ ...options, wall: () => now, monotonic: () => now });
  session.startView('index');
  const a = session.startAction('start')!;
  const b = session.startAction('concurrent')!;
  const first = a.request()!;
  now = vectors.retry[0].elapsedMs;
  const second = a.request()!;
  expect(first.link.actionId).toBe(second.link.actionId);
  expect(first.link.resourceId).not.toBe(second.link.resourceId);
  expect(b.request()!.link.actionId).not.toBe(first.link.actionId);
  expect(session.startResource()!.link.actionId).toBeUndefined();
  now = vectors.retry[2].elapsedMs;
  expect(a.end('success')).toMatchObject({ outcome: 'success', durationMs: 1250 });
  expect(a.end()).toBeUndefined();
  expect(a.request()).toBeUndefined();
  expect(first.active()).toBe(true);
  expect(session.changeIdentity(1)).toBe(false);
  expect(session.changeIdentity(2)).toBe(true);
  expect(session.snapshot()).toBeUndefined();
  session.authorize(grant);
  expect(first.completion()).toBeUndefined();
  expect(b.end()).toBeUndefined();
  expect(session.snapshot()!.sessionId).not.toBe(first.link.sessionId);
  expect(session.snapshot()!.identityEpoch).toBe(2);
  session.destroy();
  expect(session.authorize(grant)).toBe(false);
});

it('requires a send grant, samples once and bounds the number of open handles', () => {
  const id = vi.fn(() => 'test');
  const random = vi.fn(() => 0.25);
  const s = new ObservationSession({ ...options, id, grant: undefined, sampleRate: 0.5, random });
  expect(s.snapshot()).toBeUndefined();
  expect(id).not.toHaveBeenCalled();
  s.authorize({ ...grant, mode: 'local' });
  expect(s.forLog()).toBeUndefined();
  const local = s.startDuration('work')!;
  expect(s.startResource()).toBeUndefined();
  s.authorize(grant);
  expect(local.end()).toBeUndefined();
  for (let i = 0; i < 130; ++i) s.startDuration('work');
  expect(random).toHaveBeenCalledTimes(2);
  expect(s.status()).toMatchObject({ open: 128, dropped: 2 });
  expect(new ObservationSession({ ...options, sampleRate: 0 }).snapshot()).toBeUndefined();
});

it('uses the actual logger, retains existing context and isolates failures', () => {
  const logger = new AemeathLogger({ enableConsole: false });
  const received: LogEntry[] = [];
  logger.on('log', entry => { received.push(entry); });
  const s = new ObservationSession(options);
  const spy = vi.fn(s.forLog);
  const plugin = new ObservationPlugin(spy);
  logger.use(plugin);
  try {
    const start = s.startView('same')!;
    logger.info('first');
    s.startView('same');
    logger.info('caller', { context: { link: 'owned' } });
    spy.mockImplementationOnce(() => { throw Error('unavailable'); });
    logger.info('last');
    expect(received[0].context?.link).toMatchObject({ viewId: start.link.viewId });
    expect(received[1].context?.link).toBe('owned');
    expect(received[2].context?.link).toBeUndefined();
    expect(plugin.status()).toEqual({ conflicts: 1, unavailable: 1 });
  } finally { logger.destroy(); }
});

const event = { logId: 'log1', requestId: 'request1', level: LogLevel.INFO, message: 'sample', timestamp: 1 } as const;
const ok = { logId: 'log1', status: 'accepted', durable: true };
function response(results: unknown[], batchId = 'request1') {
  return { status: 200, body: { version: 1, batchId, results } };
}
it('requires a durable item receipt on the correct attempt; no guessing from a 200', async () => {
  for (const reply of [{ status: 200 }, response([]), response([ok, ok]), response([ok], 'request2'),
    response([{ ...ok, durable: false }]), response([{ ...ok, logId: 'wrong' }]),
    response([{ ...ok, status: 'duplicate' }]), response([{ ...ok, status: 'unknown' }])]) {
    expect(await eventTransport(async () => reply)(event)).toMatchObject({ success: false, shouldRetry: true });
  }
  expect(await eventTransport(async () => response([ok]))(event)).toEqual({ success: true });
  expect(await eventTransport(async () => response([{ ...ok, status: 'duplicate', sameContent: true }]))(event)).toEqual({ success: true });
  expect(await eventTransport(async () => response([{ ...ok, status: 'conflict' }]))(event)).toMatchObject({ shouldRetry: false });
  expect(await eventTransport(async () => ({ status: 429, retryAfterMs: 50 }))(event)).toMatchObject({ shouldRetry: true, retryAfterMs: 50 });
});

it('does not confirm the last fragment without completion for the same group', async () => {
  const chunk = { ...event, logId: 'owner-2', payloadMode: 'chunk-v1' as const,
    context: { $ap: { kind: 'chunk-v1', groupId: 'owner', index: 2, total: 2 } } };
  for (const completedGroup of [undefined, 'different', 'owner']) {
    const send = eventTransport(async () => response([{ ...ok, logId: chunk.logId, completedGroup }]));
    expect((await send(chunk)).success).toBe(completedGroup === 'owner');
  }
});

it('does not revive a grant revoked from an accessor or inherit wire identifiers', () => {
  const s = new ObservationSession(options);
  expect(s.authorize({ ...grant, get bodies() { s.revoke(); return true; } })).toBe(false);
  expect(s.startResource()).toBeUndefined();
  expect(readLink(Object.create(vectors.valid[0]))).toBeUndefined();
  expect(readLink({ ...vectors.valid[0], actionId: undefined })).toBeUndefined();
});

it('requires explicit receipt identity and rejects inherited positive answers', async () => {
  for (const reply of [
    response([Object.create(ok)]),
    { status: 200, body: Object.create(response([ok]).body) },
    response([{ ...ok, durable: true, sameContent: false, status: 'duplicate' }]),
  ]) expect(await eventTransport(async () => reply)(event)).toMatchObject({ success: false, shouldRetry: true });
});

it('never accepts accessor responses, array receipts or unrelated group confirmations', async () => {
  const read = vi.fn(() => 200);
  for (const reply of [
    Object.defineProperty(response([ok]), 'status', { get: read }),
    Object.assign([], response([ok])),
    response([Object.assign([], ok)]),
    response([{ ...ok, completedGroup: 'unrelated' }]),
    response([{ ...ok, status: 'conflict', durable: true, completedGroup: 'other' }]),
  ]) expect(await eventTransport(async () => reply)(event)).toMatchObject({ success: false, shouldRetry: true });
  expect(read).not.toHaveBeenCalled();
});

it('cannot resurrect an owner by nesting a new grant inside a clock callback', () => {
  let nested = false;
  const session: ObservationSession = new ObservationSession({ ...options, idleTimeoutMs: 50,
    wall: () => { if (nested) session.changeIdentity(2); return 1; } });
  const request = session.startResource()!;
  nested = true;
  expect(request.completion()).toBeUndefined();
});

it('does not let a clock failure disable idle expiry then resume a stale request', () => {
  let valid = true;
  const session = new ObservationSession({ ...options, idleTimeoutMs: 50,
    wall: () => valid ? 1 : NaN, monotonic: () => 0 });
  const pending = session.startResource()!;
  valid = false;
  expect(pending.active()).toBe(false);
  valid = true;
  expect(pending.active()).toBe(false);
});

it('does not settle an event on a receipt with malformed optional fields', async () => {
  for (const change of [{ retryAfterMs: -1 }, { retryAfterMs: 0.5 }, { sameContent: 'true' },
    { status: 'rejected', durable: 'yes' }, { status: 'conflict', retryAfterMs: null }]) {
    const upload = eventTransport(async () => response([{ ...ok, ...change }]));
    expect(await upload(event)).toMatchObject({ success: false, shouldRetry: true });
  }
  const getter = vi.fn(() => 'unexpected');
  const receipt = Object.defineProperty({ ...ok }, 'completedGroup', { get: getter });
  expect(await eventTransport(async () => response([receipt]))(event)).toMatchObject({ shouldRetry: true });
  expect(getter).not.toHaveBeenCalled();
});
