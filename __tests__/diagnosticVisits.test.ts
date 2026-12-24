import { expect, it, vi } from 'vitest';
import { startMiniDiagnostics, startWebDiagnostics } from '../src/observation';

const options = { mode:'local',scope:'demo',identityEpoch:1,policyVersion:'p',performance:true,allowExport:true } as const;
const entry = { entryType:'resource', startTime:11, duration:10 };
type Report = { points:{ visit:string; metric:string; value:number; view:number }[] };
function fixture(now = () => 10, target = new EventTarget()) {
  const observers = new Map<string,(...entries: object[]) => void>();
  const batches = new Map<string,(getEntries: () => object[]) => void>();
  class Observer {
    constructor(public cb:(list: object) => void) {}
    observe({ type }: { type: string }) {
      batches.set(type, getEntries => this.cb({ getEntries }));
      observers.set(type, (...items) => this.cb({ getEntries:() => items }));
    }
    disconnect() {}
  }
  const host = Object.assign(target,{ PerformanceObserver:Observer,performance:{ now } });
  const diag = startWebDiagnostics(options,host as unknown as Window);
  const points = () => (JSON.parse(diag.exportJSON()!) as Report).points;
  return { diag, host, points, batch: batches.get('resource')!, push:(...entries: object[]) => observers.get('resource')!(...entries), observers };
}

it.each(['throw','invalid','backwards'])('never files metrics under a stale visit after a %s navigation clock', fault => {
  let broken = false;
  const f = fixture(() => {
    if (!broken) return 10;
    if (fault === 'throw') throw Error('clock unavailable');
    return fault === 'invalid' ? NaN : 5;
  });
  try {
    f.diag.route();
    const previous = f.diag.snapshot()!.viewId;
    f.push(entry);
    broken = true;
    f.diag.route();
    f.push({ ...entry,duration:20 });
    expect(f.diag.snapshot()?.viewId).not.toBe(previous);
    broken = false;
    f.diag.route();
    f.push({ ...entry,duration:30 });
    expect(f.points().map(p => p.value)).toEqual([10,30]);
  } finally { f.diag.stop(); }
});

it('drops metrics for an unallocated visit and resumes after the minute limit', () => {
  let tick = 0;
  const clock = vi.spyOn(performance,'now').mockImplementation(() => tick);
  const f = fixture(() => tick);
  try {
    for (let i=0;i<599;i++) f.diag.route();
    f.push(entry);
    f.diag.route();
    expect(f.diag.snapshot()?.viewId).toBeUndefined();
    f.push({ ...entry,duration:20 });
    tick = 60001;
    f.diag.route();
    f.push({ ...entry,startTime:60002,duration:30 });
    expect(f.points().map(p => p.value)).toEqual([10,30]);
  } finally { clock.mockRestore(); f.diag.stop(); }
});

it.each(['resource','event','layout-shift','paint','navigation'])('does not move a partially read %s entry into the next visit', type => {
  const f = fixture();
  try {
    const change = () => { f.diag.route(); return 80; };
    f.observers.get(type)!({ entryType:type,startTime:1,interactionId:2,hadRecentInput:false,
      get responseStart(){return change()},get name(){ change();return 'first-contentful-paint'; },
      get duration(){ return change(); }, get value(){return change()} });
    f.push(entry);
    expect(f.points()).toEqual([{metric:'resourceMs',value:10,visit:'route',view:2}]);
  } finally { f.diag.stop(); }
});

it('continues a web batch after an unreadable entry', () => {
  const f = fixture();
  try {
    f.push({ ...entry, get duration(){throw Error('unavailable')} },entry);
    expect(f.points().map(p=>p.value)).toEqual([10]);
  } finally { f.diag.stop(); }
});

it('isolates malformed entries in both mini program streams', () => {
  const first = { pageId:1,entryType:'navigation',name:'route',startTime:1,duration:4 };
  const broken = new Proxy(first,{getOwnPropertyDescriptor(){throw Error('gone')}});
  let push!: (list:{getEntries():object[]}) => void;
  const d = startMiniDiagnostics(options,{getPerformance:()=>({
    getEntries:()=>[broken,first],
    createObserver(callback){push=callback;return {observe(){},disconnect(){}};},
  })},{},1);
  try {
    push({getEntries:()=>[broken,{ ...first,startTime:8,duration:6 }]});
    expect((JSON.parse(d.exportJSON()!) as Report).points.map(p=>p.value)).toEqual([4,6]);
    expect(d.capabilities()).toMatchObject({history:true,observing:true,invalid:2});
  } finally { d.stop(); }
});

it('keeps other observers when the host throws after installing one page listener', () => {
  const host = new EventTarget();
  const add = host.addEventListener.bind(host);
  const remove = vi.spyOn(host,'removeEventListener');
  vi.spyOn(host,'addEventListener').mockImplementation((key,handler,opts) => {
    add(key,handler,opts);
    if (key==='pageshow') throw Error('partial');
  });
  const f=fixture(undefined,host);
  try {
    expect(f.diag.capabilities()).toContain('resource');
    host.dispatchEvent(Object.assign(new Event('pageshow'),{persisted:true}));
    f.push(entry);
    host.dispatchEvent(new Event('popstate'));
    f.push(entry);
    expect(f.points().map(p=>p.visit)).toEqual(['initial','route']);
  } finally { f.diag.stop(); }
  expect(remove.mock.calls.map(([name])=>name)).toEqual(['pageshow','popstate']);
});

it('keeps both neighbors of an unreadable array position', () => {
  const f = fixture();
  try {
    f.batch(() => Object.defineProperty([entry,entry,{ ...entry,duration:30 }], 1,
      { get() { throw Error('entry removed'); } }));
    expect(f.points().map(p => p.value)).toEqual([10,30]);
  } finally { f.diag.stop(); }
});

it.each(['list','position'])('discards a stale delivery when reading the %s navigates', where => {
  const f = fixture();
  try {
    f.batch(() => {
      if (where === 'list') { f.diag.route(); return [entry]; }
      return Object.defineProperty([entry], 0, { get() { f.diag.route(); return entry; } });
    });
    f.push({ ...entry,duration:30 });
    expect(f.points().map(p => p.value)).toEqual([30]);
  } finally { f.diag.stop(); }
});

it('resets interaction and layout aggregates on restore and ignores late deliveries', () => {
  const f = fixture();
  let reads = 0;
  const deliver = (value: number) => {
    f.observers.get('event')!({ entryType:'event', interactionId:1, startTime:12, duration:value });
    f.observers.get('layout-shift')!({ entryType:'layout-shift', startTime:12, value, hadRecentInput:false });
  };
  try {
    deliver(10);
    f.host.dispatchEvent(Object.assign(new Event('pageshow'), {persisted:true}));
    deliver(2);
    expect(f.points().map(p => [p.visit,p.value])).toEqual([
      ['initial',10],['initial',10],['restore',2],['restore',2],
    ]);
  } finally { f.diag.stop(); }
  f.batch(() => { reads++; return [entry]; });
  expect([reads,f.diag.status().count]).toEqual([0,0]);
});
