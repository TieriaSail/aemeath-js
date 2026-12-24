import { expect, it, vi } from 'vitest';
import { LogLevel } from '../src/types';
import { eventTransport, startMiniDiagnostics, startWebDiagnostics, type EventResponse } from '../src/observation';

const options = { mode: 'send', scope: 'demo', identityEpoch: 1, policyVersion: 'p' } as const;
const event = { logId: 'log', requestId: 'req', level: LogLevel.INFO, message: 'test', timestamp: 1 };
const response = (extra: object) => ({ status: 200, retryAfterMs: 500, body: { version: 1, batchId: 'req',
  results: [{ logId: 'log', status: 'accepted', durable: false, ...extra }] } });

it.each([
  ['unavailable', { status: 503, retryAfterMs: 500 }, 500],
  ['incomplete', { status: 202, retryAfterMs: 500 }, 500],
  ['short item', response({ retryAfterMs: 20 }), 500],
  ['long item', response({ retryAfterMs: 800 }), 800],
  ['wrong item', response({ retryAfterMs: 800, logId: 'other' }), 500],
  ['zero', { status: 503, retryAfterMs: 0 }, 0],
] as const)('respects retry hints for %s', async (_, reply, delay) => {
  expect(await eventTransport(async () => reply)(event)).toMatchObject({ shouldRetry: true, retryAfterMs: delay });
});

it('ignores invalid delays and keeps terminal decisions', async () => {
  const get = vi.fn(() => 123);
  for (const reply of [{ status: 503, retryAfterMs: -1 }, { status: 429, retryAfterMs: Infinity },
    Object.defineProperty({ status: 503 }, 'retryAfterMs', { get })]) {
    expect((await eventTransport(async () => reply)(event)).retryAfterMs).toBeUndefined();
  }
  expect(get).not.toHaveBeenCalled();
  expect(await eventTransport(async () => response({ durable: true }))(event)).toEqual({ success: true });
  expect(await eventTransport(async () => response({ status: 'conflict' }))(event)).toMatchObject({ shouldRetry: false });
});

it.each(['rollback', 'invalid', 'throw'] as const)('restarts a full wait after clock %s', async fault => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(10000);
  const ids: string[] = [];
  const d = startWebDiagnostics({ ...options, post: async batch => {
    ids.push(batch.events[0].logId);
    if (fault === 'invalid') now.mockReturnValue(NaN);
    if (fault === 'throw') now.mockImplementation(() => { throw Error('clock'); });
    return { status: 429, retryAfterMs: 500 };
  } });
  try {
    await d.send();
    now.mockReturnValue(1000);
    await d.send();
    now.mockReturnValue(1499);
    await d.send();
    expect(ids).toHaveLength(1);
    now.mockReturnValue(1500);
    await d.send();
    expect(ids).toEqual([ids[0], ids[0]]);
  } finally { now.mockRestore(); d.stop(); }
});

it.each(['during', 'after'] as const)('settles a blocked send on stop %s dispatch', async when => {
  let finish!: (reply: EventResponse) => void;
  const blocked = new Promise<EventResponse>(resolve => { finish = resolve; });
  const post = vi.fn(() => {
    if (when === 'during') d.stop();
    return blocked;
  });
  const d = startMiniDiagnostics({ ...options, post }, { getPerformance: () => ({}) }, {}, 1);
  const sending = d.send();
  await d.send();
  d.stop();
  d.stop();
  const timeout = new Promise<undefined>(resolve => setTimeout(resolve, 50));
  const result = await Promise.race([sending, timeout]);
  finish({ status: 429, retryAfterMs: 50 });
  expect(result?.state).toBe('forbidden');
  expect((await d.send()).state).toBe('forbidden');
  expect(post).toHaveBeenCalledOnce();
});
