import { expect, it, vi } from 'vitest';
import { diagnosticState, resolveFrame, startMiniDiagnostics, startWebDiagnostics } from '../src/observation';

const local = { mode: 'local', scope: 'demo', identityEpoch: 1, policyVersion: 'p1', performance: true, allowExport: true } as const;
it('distinguishes disabled, invalid, denied and unsampled before touching a host', async () => {
  const get = vi.fn(() => { throw Error(); });
  const host = new Proxy(window, { get });
  expect(diagnosticState()).toBe('not-loaded');
  expect(startWebDiagnostics({ mode: 'off' }, host).status().state).toBe('off');
  expect(startWebDiagnostics({ ...local, mode: 'send' }, host).status().state).toBe('invalid');
  expect(startWebDiagnostics({ ...local, sampleRate: 0 }, host).status().state).toBe('not-sampled');
  const d = startWebDiagnostics({ ...local, performance: false, allowExport: false, post: get }, host);
  expect(d.exportJSON()).toBeUndefined();
  expect((await d.send()).state).toBe('local');
  d.stop();
  expect(d.status().state).toBe('forbidden');
  expect(get).not.toHaveBeenCalled();
});
it('routes page-scoped history and live updates without stealing listeners', () => {
  const page = { setUpdatePerformanceListener: vi.fn() };
  const route = { pageId: 7, name: 'route', entryType: 'navigation', startTime: 8, duration: 2 };
  let live!: (list: { getEntries(): unknown[] }) => void;
  const observer = { observe: vi.fn(), disconnect: vi.fn() };
  const perf = { getEntries: () => [route, { ...route, pageId: 8 }],
    createObserver(callback: typeof live) { live = callback; return observer; } };
  const d = startMiniDiagnostics(local, { getPerformance: () => perf }, page, 7);
  live({ getEntries: () => [route, route, { ...route, duration: -4 }] });
  const item = { updateProcessId: 1, pendingStartTimestamp: 4, updateStartTimestamp: 7, updateEndTimestamp: 13 };
  d.update({}, item);
  d.update(page, item);
  d.update(page, item);
  d.update(page, { ...item, updateProcessId: 2, pendingStartTimestamp: 99 });
  expect(JSON.parse(d.exportJSON()!).points.map((p:{value:number}) => p.value)).toEqual([2, 2, 3, 6]);
  expect(page.setUpdatePerformanceListener).not.toHaveBeenCalled();
  expect(observer.observe).toHaveBeenCalledOnce();
  d.stop(); d.stop();
  const read = vi.fn();
  live({ getEntries: read });
  expect(read).not.toHaveBeenCalled();
  expect(observer.disconnect).toHaveBeenCalledOnce();
});
it('keeps visits separate and excludes raw resource names and stale entries', () => {
  const callbacks = new Map<string, (entry: object) => void>();
  const disconnect = vi.fn();
  class Observer {
    constructor(readonly cb: (list: object) => void) {}
    observe({ type }: { type: string }) {
      callbacks.set(type, entry => this.cb({ getEntries: () => [{ entryType: type, ...entry }] }));
    }
    disconnect = disconnect;
  }
  const host = Object.assign(new EventTarget(), { PerformanceObserver: Observer, performance: { now: () => 10 } });
  const d = startWebDiagnostics(local, host as unknown as Window);
  callbacks.get('paint')!({ name: 'first-contentful-paint', startTime: 3 });
  callbacks.get('layout-shift')!({ startTime: 6, hadRecentInput: false, value: 0.05 });
  callbacks.get('event')!({ startTime: 7, interactionId: 22, duration: 64 });
  d.route();
  callbacks.get('resource')!({ name: 'PRIVATE', startTime: 2, duration: 4 });
  callbacks.get('resource')!({ name: 'PRIVATE', startTime: 11, duration: 5 });
  host.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  callbacks.get('longtask')!({ startTime: 14, duration: 70 });
  expect(d.exportJSON()).not.toContain('PRIVATE');
  expect(JSON.parse(d.exportJSON()!).points.map((p:{visit:string}) => p.visit)).toEqual(['initial','initial','initial','route','restore']);
  d.stop();
  expect(disconnect).toHaveBeenCalledTimes(callbacks.size);
});
it('uses per-item durable receipts with a stable id and respects revocation', async () => {
  const ids: string[] = [];
  const d = startWebDiagnostics({ ...local, mode: 'send', performance: false, post: async batch => {
    const logId = batch.events[0].logId;
    ids.push(logId);
    return { status: 200, body: { version: 1, batchId: batch.batchId, results: [
      { logId, status: 'accepted', durable: ids.length > 1 }] } };
  } });
  expect((await d.send()).state).toBe('queued');
  expect((await d.send()).state).toBe('unindexed');
  expect(ids[0]).toBe(ids[1]);
  d.stop();
  expect(d.exportJSON()).toBeUndefined();
});
it('looks up only the requested build and asset', () => {
  const frame = { release: 'r1', asset: 'js', line: 1, column: 0 };
  const lookup = vi.fn(() => 5);
  expect(resolveFrame(frame, { ...frame, release: 'r2', lookup })).toBeUndefined();
  expect(resolveFrame(frame, { ...frame, lookup })).toBe(5);
  expect(lookup).toHaveBeenCalledOnce();
});

it('isolates retry data from transport mutation and honors explicit backoff', async () => {
  const seen: unknown[] = [];
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    const d = startWebDiagnostics({ ...local, performance:false, mode:'send', post: async batch => {
      const context = batch.events[0].context!;
      seen.push(context.metrics);
      context.metrics = 'MUTATED';
      return { status:429, retryAfterMs:500 };
    } });
    await d.send();
    await d.send();
    expect(seen).toEqual([[]]);
    now.mockReturnValue(1500);
    await d.send();
    expect(seen).toEqual([[],[]]);
    d.stop();
  } finally { now.mockRestore(); }
});
it('does not expose an inactive observer as an active capability', () => {
  const d = startWebDiagnostics(local);
  d.stop();
  expect(d.capabilities()).toEqual([]);
});

it('retains the sealed metric array when an adapter changes its argument', async () => {
  const received: number[] = [];
  const d = startWebDiagnostics({ ...local, performance:false, mode:'send', post:async batch => {
    const array = batch.events[0].context!.metrics as unknown[];
    received.push(array.length);
    array.push('untrusted');
    return { status:503 };
  } });
  await d.send();
  await d.send();
  expect(received).toEqual([0,0]);
  d.stop();
});

it.each(['update', 'observer', 'batch'] as const)('stops reading the current mini program %s on synchronous withdrawal', source => {
  const page = {};
  let notify!: (list: { getEntries(): unknown[] }) => void;
  const observer = { observe:vi.fn(), disconnect:vi.fn() };
  const d = startMiniDiagnostics(local,{ getPerformance: () => ({
    createObserver(callback) { notify = callback; return observer; },
  }) },page,1);
  const reads: PropertyKey[] = [];
  const protectedEntry = new Proxy({pageId:1,updateProcessId:1,name:'route',entryType:'navigation',
    startTime:3,duration:5,pendingStartTimestamp:1,updateStartTimestamp:2,updateEndTimestamp:3}, {
    getOwnPropertyDescriptor(target,key) {
      reads.push(key);
      d.stop();
      return Reflect.getOwnPropertyDescriptor(target,key);
    },
  });
  if (source === 'update') d.update(page,protectedEntry);
  else if (source === 'observer') notify({getEntries:()=>[protectedEntry]});
  else notify({getEntries:()=>new Proxy([protectedEntry],{get(target,key) {
    reads.push(key);d.stop();return Reflect.get(target,key);
  }})});
  expect(reads).toEqual([source === 'batch' ? 'length' : source === 'update' ? 'updateProcessId' : 'pageId']);
  expect(observer.disconnect).toHaveBeenCalledOnce();
  expect(d.exportJSON()).toBeUndefined();
});

it('disconnects failed mini program observers immediately and ignores late batches while history stays usable', () => {
  let notify!: (list: { getEntries(): unknown[] }) => void;
  const disconnect = vi.fn(() => { throw Error('unavailable'); });
  const page = {};
  const entry = {pageId:1,name:'route',entryType:'navigation',startTime:3,duration:5};
  const d = startMiniDiagnostics(local,{ getPerformance: () => ({
    createObserver(callback) { notify = callback; return { observe() { throw Error('unsupported'); }, disconnect }; },
    getEntries:()=>[entry],
  }) },page,1);
  try {
    const getEntries = vi.fn(()=>[{...entry,duration:8}]);
    notify({getEntries});
    expect(getEntries).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(d.capabilities()).toMatchObject({observing:false,history:true});
    expect(d.status().count).toBe(1);
  } finally { d.stop(); }
  expect(disconnect).toHaveBeenCalledOnce();
});

it('discards callbacks from a Web observer that failed to start', () => {
  let notify!: (list: { getEntries(): unknown[] }) => void;
  const disconnect = vi.fn();
  class Observer {
    static supportedEntryTypes = ['resource'];
    constructor(callback: typeof notify) { notify = callback; }
    observe() { throw Error('unavailable'); }
    disconnect = disconnect;
  }
  const host = Object.assign(new EventTarget(),{ performance, PerformanceObserver:Observer });
  const d = startWebDiagnostics(local,host as unknown as Window);
  try {
    const getEntries = vi.fn(()=>[{entryType:'resource',startTime:22,duration:4}]);
    notify({getEntries});
    expect(getEntries).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledOnce();
    expect(d.capabilities()).toEqual([]);
    expect(d.status().count).toBe(0);
  } finally { d.stop(); }
  expect(disconnect).toHaveBeenCalledOnce();
});

it('stops reading a live Web batch when a performance entry revokes permission', () => {
  let notify!: (list: { getEntries(): unknown[] }) => void;
  class Observer {
    static supportedEntryTypes = ['resource'];
    constructor(callback: typeof notify) { notify = callback; }
    observe() {}
    disconnect() {}
  }
  const host = Object.assign(new EventTarget(),{performance,PerformanceObserver:Observer});
  const d = startWebDiagnostics(local,host as unknown as Window);
  const reads: string[] = [];
  const first = {
    get entryType() { reads.push('entryType'); d.stop(); return 'resource'; },
    get startTime() { reads.push('startTime'); return 0; },
    get duration() { reads.push('duration'); return 2; },
  };
  const entries = [first,first];
  Object.defineProperty(entries,1,{get(){reads.push('next');return first;}});
  notify({getEntries:()=>entries});
  expect(reads).toEqual(['entryType']);
  expect(d.exportJSON()).toBeUndefined();
});
