import { expect, it } from 'vitest';
import { createFeedbackIndex, eventTransport, ObservationSession, readLink } from '../src/observation';
import { LogLevel } from '../src/types';

const event = { logId: 'log1', requestId: 'request1', level: LogLevel.INFO, message: 'demo', timestamp: 1 } as const;
const ok = { logId: event.logId, status: 'accepted', durable: true };
const send = (item: object) => eventTransport(async () => ({
  status: 200, body: { version: 1, batchId: event.requestId, results: [item] },
}));

// The adapter changes only the second observation of one data field.
function changing(item: object, name: string, later: unknown) {
  let seen = false;
  return new Proxy(item, { getOwnPropertyDescriptor(target, key) {
    if (key === name) {
      if (seen) return later === undefined ? undefined : { configurable: true, value: later };
      seen = true;
    }
    return Reflect.getOwnPropertyDescriptor(target, key);
  } });
}

it('cannot turn a non-durable receipt into success', async () => {
  const item = changing({ ...ok, durable: false }, 'durable', true);
  expect(await send(item)(event)).toMatchObject({ success: false, shouldRetry: true });
});

it('cannot promote a different duplicate to identical', async () => {
  const item = changing({ ...ok, status: 'duplicate', sameContent: false }, 'sameContent', true);
  expect(await send(item)(event)).toMatchObject({ success: false, shouldRetry: true });
});

it('keeps the validated retry delay', async () => {
  const item = changing({ ...ok, status: 'pending', retryAfterMs: 300 }, 'retryAfterMs', 0);
  expect(await send(item)(event)).toMatchObject({ shouldRetry: true, retryAfterMs: 300 });
});

it('cannot confirm a foreign completion on a second read', async () => {
  const chunk = { ...event, logId: 'owner-2', payloadMode: 'chunk-v1' as const,
    context: { $ap: { kind: 'chunk-v1', groupId: 'owner', index: 2, total: 2 } } };
  const item = changing({ ...ok, logId: chunk.logId, completedGroup: 'other' }, 'completedGroup', 'owner');
  expect(await send(item)(chunk)).toMatchObject({ success: false, shouldRetry: true });
});

it('requires completion for the original final chunk', async () => {
  let reads = 0;
  const part = { kind: 'chunk-v1', groupId: 'owner', index: 2, get total() { return ++reads === 1 ? 2 : 3; } };
  const chunk = { ...event, logId: 'owner-2', payloadMode: 'chunk-v1' as const, context: { $ap: part } };
  expect(await send({ ...ok, logId: chunk.logId })(chunk)).toMatchObject({ success: false, shouldRetry: true });
});

const link = { version: 1, scope: 'demo', identityEpoch: 1, runtimeId: 'rt', sessionId: 's', policyVersion: 'p',
  clockEpoch: 0, clockQuality: 'estimated', sampleRate: 1, elapsedMs: 1, occurredAtMs: 1 };

it('keeps a view from the original descriptor', () => {
  expect(readLink(changing({ ...link, viewId: 'v' }, 'viewId', undefined))?.viewId).toBe('v');
});

it('does not consult a prototype to validate optional ids', () => {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, 'observedViewId');
  let result;
  try {
    Object.defineProperty(Object.prototype, 'observedViewId', { configurable: true, get() { throw Error(); } });
    result = readLink(link);
  } finally {
    if (previous) Object.defineProperty(Object.prototype, 'observedViewId', previous);
    else Reflect.deleteProperty(Object.prototype, 'observedViewId');
  }
  expect(result).toEqual(link);
});

it('does not mark feedback on a prototype view', () => {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, 'viewId');
  const index = createFeedbackIndex({ snapshot: () => link }, { allowed: () => true, allowExport: () => true });
  let marked;
  try {
    Object.defineProperty(Object.prototype, 'viewId', { configurable: true, value: 'inherited' });
    marked = index.mark('feedback');
  } finally {
    if (previous) Object.defineProperty(Object.prototype, 'viewId', previous);
    else Reflect.deleteProperty(Object.prototype, 'viewId');
    index.dispose();
  }
  expect(marked).toBe(false);
});

it('retires held handles while preserving live resources across normal span end', () => {
  const session = new ObservationSession({ scope: 'demo', identityEpoch: 1,
    grant: { mode: 'send', policyVersion: 'p', bodies: true } });
  const span = session.startAction('tap')!, resource = span.request()!;
  const { end, request } = span;
  expect(end('success')?.outcome).toBe('success');
  expect(end()).toBeUndefined();
  expect(request()).toBeUndefined();
  expect(resource.allowsBody()).toBe(true);
  expect(resource.completion()).toBe(resource.completion());
  session.pause();
  session.resume();
  expect(resource.active()).toBe(false);
  expect(resource.completion()).toBeUndefined();
  expect(session.startResource()?.active()).toBe(true);
  session.destroy();
});
