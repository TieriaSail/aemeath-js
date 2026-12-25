import { expect, it, vi } from 'vitest';
import { createFeedbackIndex, ObservationSession, startMiniDiagnostics, startWebDiagnostics, type EventResponse } from '../src/observation';

const local = { mode: 'local', scope: 'demo', identityEpoch: 1, policyVersion: 'p',
  performance: true, allowExport: true } as const;
function host(type: string) {
  const observers = new Set<(data: object) => void>();
  class Observer {
    static supportedEntryTypes = [type];
    constructor(private callback: (data: object) => void) {}
    observe() { observers.add(this.callback); }
    disconnect() { observers.delete(this.callback); }
  }
  const target = Object.assign(new EventTarget(), { PerformanceObserver: Observer, performance: { now: () => 1 } });
  function emit(...entries: object[]) {
    for (const callback of observers) callback({ getEntries: () => entries });
  }
  return { emit, start: () => startWebDiagnostics(local, target as unknown as Window), observers };
}

it('keeps counting overflow without ranking events that cannot be stored', () => {
  const { emit, start, observers } = host('event');
  const first = start(), second = start();
  const batch = Array.from({ length: 200 }, (_, i) =>
    ({ startTime: 1, entryType: 'event', interactionId: i + 1, duration: i + 1 }));
  emit(...batch);
  first.stop();
  const sort = vi.spyOn(Array.prototype, 'sort');
  let sorts: number;
  try {
    second.route();
    emit(...batch, { ...batch[0], interactionId: 201 }, { ...batch[0], duration: -1 });
    sorts = sort.mock.calls.length;
  } finally { sort.mockRestore(); }
  expect(second.status()).toMatchObject({ count: 128, dropped: 272 });
  expect(JSON.parse(second.exportJSON()!).points[49].value).toBe(49);
  second.stop();
  expect(observers.size).toBe(0);
  expect(sorts).toBe(0);
});

it.each(['event', 'layout-shift', 'largest-contentful-paint'])('ignores an overflowing %s before updating visit state', type => {
  const { start, emit } = host(type);
  const d = start();
  const point = (n: number) => ({ entryType: type, interactionId: 1, duration: n, value: n,
    hadRecentInput: false, startTime: type === 'largest-contentful-paint' ? n : 1 });
  emit(point(Number.MAX_VALUE), point(3));
  expect(JSON.parse(d.exportJSON()!).points.map((p: { value: number }) => p.value)).toEqual([3]);
  d.stop();
});

it('does not poison later shifts when only the sum overflows', () => {
  const { start, emit } = host('layout-shift');
  const d = start();
  const shift = (value: number) => ({ entryType: 'layout-shift', hadRecentInput: false, startTime: 1, value });
  emit(shift(1), shift(Number.MAX_SAFE_INTEGER), shift(2));
  expect(JSON.parse(d.exportJSON()!).points.map((p: { value: number }) => p.value)).toEqual([1, 3]);
  d.stop();
});

it.each(['web', 'mini'])('does not inspect a late %s response after stop', async platform => {
  let resolve!: (response: EventResponse) => void;
  const blocked = new Promise<EventResponse>(done => { resolve = done; });
  const options = { ...local, mode: 'send', post: () => blocked } as const;
  const d = platform === 'web' ? startWebDiagnostics(options) :
    startMiniDiagnostics(options, { getPerformance: () => ({}) }, {}, 1);
  const pending = d.send();
  d.stop();
  expect((await pending).state).toBe('forbidden');
  const read = vi.fn(Reflect.getOwnPropertyDescriptor);
  resolve(new Proxy<EventResponse>({ status: 503 }, { getOwnPropertyDescriptor: read }));
  await blocked;
  await Promise.resolve();
  expect(read).not.toHaveBeenCalled();
});

it.each(['status', 'retryAfterMs', 'durable'])('stops receipt reads when an adapter stops during %s', key => {
  const reads: PropertyKey[] = [];
  const handler = { getOwnPropertyDescriptor(o: object, k: PropertyKey) {
    reads.push(k);
    if (k === key) d.stop();
    return Reflect.getOwnPropertyDescriptor(o, k);
  } };
  const d = startWebDiagnostics({ ...local, mode: 'send', post: async batch =>
    new Proxy<EventResponse>({ status: 200, body: { version: 1, batchId: batch.batchId, results: [
      new Proxy({ logId: batch.events[0].logId, durable: true, status: 'accepted' }, handler),
    ] } }, handler) });
  return d.send().then(result => {
    expect(result.state).toBe('forbidden');
    expect(reads).toContain(key);
    expect(reads.slice(reads.indexOf(key))).toEqual([key]);
  });
});

it.each([Object.prototype, Array.prototype])('isolates diagnostic copies from inherited serializers (%#)', async prototype => {
  const page = {};
  const sent: number[] = [];
  const d = startMiniDiagnostics({ ...local, mode: 'send', post: async batch => {
    const metrics = batch.events[0].context!.metrics as { value: number }[];
    sent.push(metrics[0].value);
    metrics[0].value = 90;
    return { status: 503 };
  } }, { getPerformance: () => ({}) }, page, 1);
  d.update(page, { updateProcessId: 1, pendingStartTimestamp: 2, updateStartTimestamp: 5, updateEndTimestamp: 6 });
  const old = Object.getOwnPropertyDescriptor(prototype, 'toJSON');
  let pending: ReturnType<typeof d.send>, json: string | undefined;
  try {
    Object.defineProperty(prototype, 'toJSON', { configurable: true, value() { throw Error('host'); } });
    pending = d.send();
    json = d.exportJSON();
  } finally {
    if (old) Object.defineProperty(prototype, 'toJSON', old);
    else Reflect.deleteProperty(prototype, 'toJSON');
  }
  await pending;
  await d.send();
  expect(sent).toEqual([3, 3]);
  expect(JSON.parse(json!).points[0].value).toBe(3);
  d.stop();
});

it('continues collecting for a sibling after a disconnect and a later re-install', () => {
  const f = host('resource');
  const a = f.start(), b = f.start();
  const entry = { entryType: 'resource', startTime: 5, duration: 6 };
  f.emit(entry); a.stop();
  const c = f.start();
  f.emit(entry);
  expect([a, b, c].map(x => x.status().count)).toEqual([0, 2, 1]);
  b.stop(); c.stop();
  expect(f.observers.size).toBe(0);
});

it('never treats a malformed resource duration as a calculator', () => {
  const f = host('resource');
  const d = f.start();
  const duration = vi.fn(() => 4);
  f.emit({ entryType: 'resource', startTime: 1, duration });
  expect(duration).not.toHaveBeenCalled();
  expect(d.status().count).toBe(0);
  d.stop();
});

it('recovers from an out-of-range visit clock without accepting events in the gap', () => {
  let tick = Number.MAX_VALUE;
  let emit!: () => void;
  class Observer {
    static supportedEntryTypes = ['resource'];
    constructor(callback: (data: object) => void) {
      emit = () => callback({ getEntries: () => [{ entryType: 'resource', startTime: 5, duration: 1 }] });
    }
    observe() {}
    disconnect() {}
  }
  const target = Object.assign(new EventTarget(), { PerformanceObserver: Observer, performance: { now: () => tick } });
  const d = startWebDiagnostics(local, target as unknown as Window);
  d.route(); emit();
  tick = 2;
  d.route(); emit();
  expect(JSON.parse(d.exportJSON()!).points).toEqual([{ metric: 'resourceMs', value: 1, visit: 'route', view: 3 }]);
  d.stop();
});

// Simulate libraries installing a serializer before or after SDK initialization.
function withSerializer<T>(prototype: object, task: () => T) {
  const previous = Object.getOwnPropertyDescriptor(prototype, 'toJSON');
  try {
    Object.defineProperty(prototype, 'toJSON', { configurable: true, value: () => 'foreign' });
    return task();
  } finally {
    if (previous) Object.defineProperty(prototype, 'toJSON', previous);
    else Reflect.deleteProperty(prototype, 'toJSON');
  }
}

it.each([Object.prototype, Array.prototype])('exports stable feedback in a shared runtime (%#)', prototype => {
  const session = new ObservationSession({ ...local, grant: local });
  session.startView('visit');
  const index = createFeedbackIndex(session, { allowed: () => true, allowExport: () => true });
  expect(index.mark('point')).toBe(true);
  const original = index.exportJSON();
  expect(JSON.parse(original!).points[0].id).toBe('point');
  expect(withSerializer(prototype, () => index.exportJSON())).toBe(original);
  index.dispose();
  session.destroy();
});

it('leaves retained host callbacks inert and keeps sender receiver and listener identity', async () => {
  const installed = new Map<string, EventListener>();
  const removed = new Map<string, EventListener>();
  let entries!: (list: object) => void;
  const clock = vi.fn(() => 1);
  const read = vi.fn(() => []);
  class Observer {
    static supportedEntryTypes = ['resource'];
    constructor(send: (list: object) => void) { entries = send; }
    observe() {}
    disconnect() { throw Error('already gone'); }
  }
  const target = {
    PerformanceObserver: Observer, performance: { now: clock },
    addEventListener(key: string, listener: EventListener) { installed.set(key, listener); },
    removeEventListener(key: string, listener: EventListener) {
      removed.set(key, listener);
      throw Error('unmounted');
    },
  };
  let receiver: unknown = null;
  const handle = startWebDiagnostics({ ...local, mode: 'send', post: async function (this: unknown) {
    receiver = this;
    return { status: 503 };
  } }, target as unknown as Window);
  entries({ getEntries: read });
  installed.get('popstate')!(new Event('popstate'));
  await handle.send();
  handle.stop();
  entries({ getEntries: read });
  installed.get('popstate')!(new Event('popstate'));
  expect(receiver).toBeUndefined();
  expect(removed.size).toBe(2);
  for (const [key, listener] of installed) expect(removed.get(key)).toBe(listener);
  expect(read).toHaveBeenCalledOnce();
  expect(clock).toHaveBeenCalledOnce();
});
