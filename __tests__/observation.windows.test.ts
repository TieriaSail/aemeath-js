import { expect, it, vi } from 'vitest';
import { ObservationSession } from '../src/observation';

const grant = { mode: 'send', policyVersion: 'p', bodies: true } as const;
function runtime(rate = 1, idleTimeoutMs = 1000) {
  let time = 0, id = 0;
  const random = vi.fn(() => 0.15);
  const session = new ObservationSession({ scope: 'demo', identityEpoch: 1, grant, sampleRate: rate,
    idleTimeoutMs, wall: () => time, monotonic: () => time, id: () => 'n' + ++id, random });
  return { session, random, at: (ms: number) => { time = ms; } };
}

it('expires stale owners at the boundary, without keeping a session alive via logger reads', () => {
  const { session: s, at, random } = runtime(0.5);
  const before = s.startView('home')!.link;
  const action = s.startAction('play')!;
  const pending = action.request()!;
  at(999);
  expect(s.forLog()?.sessionId).toBe(before.sessionId);
  at(1000);
  expect(pending.allowsBody()).toBe(false);
  expect(pending.completion()).toBeUndefined();
  expect(s.snapshot()).toBeUndefined();
  expect(s.startResource()).toBeUndefined();
  expect(action.end('success')).toBeUndefined();
  expect(random).toHaveBeenCalledTimes(1);
  const after = s.startView('home')!.link;
  expect(after.sessionId).not.toBe(before.sessionId);
  expect(after.runtimeId).toBe(before.runtimeId);
  expect(random).toHaveBeenCalledTimes(2);
});

it('a first meaningful action can resample a previously excluded session after idle', () => {
  const { session: s, at, random } = runtime(0.1);
  expect(s.startAction('skip')).toBeUndefined();
  random.mockReturnValue(0.01);
  at(500);
  expect(s.startAction('skip')).toBeUndefined();
  at(1300);
  expect(s.startView('home')).toBeUndefined();
  at(2300);
  expect(s.startAction('new')).toBeDefined();
  expect(random).toHaveBeenCalledTimes(2);
});

it('deduplicates only explicit same-source actions and preserves duration identity', () => {
  const { session: s } = runtime();
  const source = {};
  s.startView('player');
  const first = s.startAction('play', source)!;
  expect(s.startAction('play', source)).toBe(first);
  expect(s.startAction('play', {})).not.toBe(first);
  expect(s.startAction('play')).not.toBe(first);
  const duration = s.startDuration('play')!;
  expect(duration.link.actionId).toBeUndefined();
  expect(duration.end('success')?.sampleId).toBeDefined();
  expect(first.end('success')?.sampleId).toBe(first.link.actionId);
  expect(s.startAction('play', source)).toBeUndefined();
  s.startView('player');
  expect(s.startAction('play', source)?.link.actionId).not.toBe(first.link.actionId);
});

it('resumes on a fresh clock anchor and never reuses a paused handle', () => {
  const { session: s, at } = runtime();
  const before = s.startView('page')!.link;
  const r = s.startResource()!;
  const action = s.startAction('open')!;
  at(4);
  s.pause();
  expect(s.forLog()).toBeUndefined();
  expect(s.startView('ignored')).toBeUndefined();
  at(55);
  s.resume();
  const after = s.startView('page')!.link;
  expect(after).toMatchObject({ sessionId: before.sessionId, elapsedMs: 0, clockEpoch: before.clockEpoch + 1 });
  expect(after.viewId).not.toBe(before.viewId);
  expect(r.completion()).toBeUndefined();
  expect(action.end()).toBeUndefined();
  s.pause();
  at(2055);
  s.resume();
  expect(s.startView('page')!.link.sessionId).not.toBe(before.sessionId);
  s.revoke();
  s.resume();
  expect(s.snapshot()).toBeUndefined();
});

it('a long suspended wall interval expires even if the native monotonic clock froze', () => {
  let wall = 100;
  const s = new ObservationSession({ scope: 'demo', identityEpoch: 1, grant,
    idleTimeoutMs: 1000, wall: () => wall, monotonic: () => 0 });
  const before = s.startView('one')!;
  s.pause();
  wall += 1050;
  s.resume();
  expect(s.startView('two')!.link.sessionId).not.toBe(before.link.sessionId);
});

it('does not call the clock after revoke and rejects unbounded inactivity thresholds', () => {
  const wall = vi.fn(() => 0);
  for (const idleTimeoutMs of [0, -1, NaN, Infinity, 1.5]) {
    const s = new ObservationSession({ scope: 'x', identityEpoch: 1, grant, wall, idleTimeoutMs });
    expect(s.snapshot()).toBeUndefined();
  }
  expect(wall).not.toHaveBeenCalled();
});

it('keeps manual ownership by default and rotates a configured session exactly at 30 minutes', () => {
  let time = 0;
  const options = { scope: 'demo', identityEpoch: 1, grant, wall: () => time, monotonic: () => time };
  const manual = new ObservationSession(options);
  const managed = new ObservationSession({ ...options, idleTimeoutMs: 30 * 60 * 1000 });
  const manualPage = manual.startView('page')!.link;
  const initial = managed.startView('page')!.link;
  time = 1800000 - 1;
  expect(managed.snapshot()?.viewId).toBe(initial.viewId);
  time++;
  expect(managed.startResource()).toBeUndefined();
  managed.markActivity();
  expect(managed.snapshot()?.sessionId).not.toBe(initial.sessionId);
  time = 86400000;
  expect(manual.startResource()?.completion()).toMatchObject({
    viewId: manualPage.viewId, sessionId: manualPage.sessionId,
  });
  manual.revoke();
  expect(manual.snapshot()).toBeUndefined();
});
