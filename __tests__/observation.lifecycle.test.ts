import { expect, it } from 'vitest';
import { ObservationSession } from '../src/observation';

const grant = { mode:'send',policyVersion:'p',bodies:true } as const;
function setup(idleTimeoutMs?:number) {
  let serial = 0, tick = 100;
  let onId: (() => void) | undefined, onClock: (() => void) | undefined;
  const session = new ObservationSession({
    scope:'demo', identityEpoch:1, grant, idleTimeoutMs,
    id:() => {
      const work = onId;
      onId = undefined;
      work?.();
      return 'id-' + ++serial;
    },
    wall:() => {
      const work = onClock;
      onClock = undefined;
      work?.();
      return tick;
    },
    monotonic:() => tick,
  });
  return { session, at:(time:number) => { tick=time; },
    duringId:(fn:()=>void) => { onId=fn; }, duringClock:(fn:()=>void) => { onClock=fn; } };
}

it.each(['view','action','duration','resource'])('keeps a nested navigation from inheriting an unfinished %s',kind => {
  const { session:s, duringId } = setup();
  s.startView('one');
  let next:ReturnType<typeof s.startView>;
  duringId(() => { next=s.startView('nested'); });
  const result = kind==='view' ? s.startView('two') : kind==='action' ? s.startAction('tap')
    : kind==='duration' ? s.startDuration('work') : s.startResource();
  expect(next).toBeDefined();
  expect(result).toBeUndefined();
  expect(s.snapshot()?.viewId).toBe(next!.link.viewId);
  expect(s.status().open).toBe(1);
  expect(next!.end()?.view).toMatchObject({ actions:0, durations:0, resources:0 });
  expect(s.status().open).toBe(0);
});

it.each(['id','clock'])('does not create a request when its action ends inside the %s callback',where => {
  const { session:s, duringId, duringClock } = setup();
  const view = s.startView('first')!;
  const action = s.startAction('play')!;
  (where === 'id' ? duringId : duringClock)(() => { action.end('success'); });
  expect(action.request()).toBeUndefined();
  expect(view.end()?.view).toMatchObject({ actions:1, ended:1, resources:0 });
});

it('keeps the new identity free of a navigation initiated under the old grant', () => {
  const { session:s, duringClock } = setup();
  s.startView('one');
  duringClock(() => { s.changeIdentity(2); s.authorize(grant); });
  expect(s.startView('old')).toBeUndefined();
  expect(s.snapshot()?.identityEpoch).toBe(2);
  expect(s.snapshot()?.viewId).toBeUndefined();
  expect(s.startView('new')).toBeDefined();
});

it('preserves the active view when a clock tries to start a second sample', () => {
  const { session:s, duringClock } = setup();
  const v = s.startView('page')!;
  duringClock(() => { s.startView('nested'); });
  expect(s.snapshot()?.viewId).toBe(v.link.viewId);
  expect(v.end()).toBeDefined();
});

it('coalesces a nested action using the same source without spending two samples', () => {
  const { session:s, duringId } = setup();
  const source = {};
  const v = s.startView('page')!;
  let action:ReturnType<typeof s.startAction>;
  duringId(() => { action=s.startAction('play',source); });
  const outer = s.startAction('play',source);
  expect(outer).toBe(action);
  expect(s.status().budget.samples).toBe(2);
  expect(v.end()?.view?.actions).toBe(1);
});

it('keeps the open handle limit when a nested measurement fills the last slot', () => {
  const { session:s, duringId } = setup();
  for (let i=0; i<127; i++) s.startDuration('work');
  duringId(() => { s.startDuration('nested'); });
  expect(s.startAction('overflow')).toBeUndefined();
  expect(s.status()).toMatchObject({open:128,dropped:1});
  s.pause(); s.resume();
  expect(s.status().open).toBe(0);
  expect(s.startView('next')).toBeDefined();
});

it('invalidates a timed owner on clock rollback even above the last interaction tick', () => {
  const { session:s, at } = setup(100);
  const view = s.startView('first')!;
  const request = s.startResource()!;
  at(180);
  expect(request.active()).toBe(true);
  at(150);
  expect(request.allowsBody()).toBe(false);
  expect(request.completion()).toBeUndefined();
  expect(s.status().idle).toBe(true);
  const next = s.startView('next')!;
  expect(next.link.sessionId).not.toBe(view.link.sessionId);
});

it.each(['runtime','session'])('stops calling host providers when the %s ID callback revokes',where => {
  const calls:string[] = [];
  const s:ObservationSession = new ObservationSession({ scope:'demo',identityEpoch:1,sampleRate:0.5,
    id:() => {
      const field = calls.length ? 'session' : 'runtime';
      calls.push(field);
      if (field === where) s.revoke();
      return field;
    },
    random:() => { calls.push('random'); return 0; },
  });
  expect(s.authorize(grant)).toBe(false);
  expect(s.status().mode).toBe('off');
  expect(calls).toEqual(where === 'session' ? ['runtime','session'] : ['runtime']);
});

it('stops reading the host clock if its first half pauses the session', () => {
  let reads=0, pause=true;
  const s:ObservationSession = new ObservationSession({ scope:'demo',identityEpoch:1,grant,
    wall:() => { if (pause) s.pause(); return 100; },
    monotonic:() => { reads++; return 100; },
  });
  expect(s.snapshot()).toBeUndefined();
  expect(reads).toBe(0);
  pause=false;
  s.resume();
  expect(s.startView('live')).toBeDefined();
  expect(reads).toBe(1);
});

it('distinguishes a routine idle rotation from a pause during outgoing view closure', () => {
  const { session:s, at, duringClock } = setup(10);
  const previous = s.startView('first')!;
  at(110);
  const next = s.startView('second')!;
  expect(next.link.sessionId).not.toBe(previous.link.sessionId);
  duringClock(() => { s.pause(); s.resume(); });
  expect(s.startView('interrupted')).toBeUndefined();
  expect(s.status().open).toBe(0);
  expect(s.startView('third')).toBeDefined();
});

it('keeps concurrent instances independent when generating a request ID', () => {
  const { session:a, duringId } = setup();
  const { session:b } = setup();
  const original = a.startView('page')!;
  const alreadySent = a.startResource()!;
  duringId(() => { b.startView('new'); b.pause(); });
  expect(a.startResource()?.link.viewId).toBe(original.link.viewId);
  const landing = a.startView('next')!;
  expect(alreadySent.completion()).toMatchObject({ viewId:original.link.viewId,observedViewId:landing.link.viewId });
  expect(b.snapshot()).toBeUndefined();
});
