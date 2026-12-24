import { expect, it } from 'vitest';
import { ObservationSession } from '../src/observation';
import { getEarlyErrorCaptureScript } from '../src/build-plugins/early-error-script';
import { forwardEarlyError } from '../src/utils/forwardEarlyError';
import { AemeathLogger } from '../src/core/Logger';
import type { LogEntry } from '../src/types';

const grant = { mode: 'send', policyVersion: 'p' } as const;
const opts = { scope: 'app', identityEpoch: 1, grant };
it('summarizes only the owning view, including same source deduplication and pending work', () => {
  let t = 0;
  const s = new ObservationSession({ ...opts, wall: () => t, monotonic: () => t,
    automaticActions: ['tap'] });
  const v = s.startView('home')!;
  const source = {};
  expect(s.autoAction('other', source)).toBeUndefined();
  const play = s.autoAction('tap', source)!;
  expect(s.startAction('tap', source)).toBe(play);
  s.startDuration('idle')!.end('success');
  const req = play.request()!;
  const late = play.request()!;
  expect(req.completion()).toBe(req.completion());
  play.end('failure');
  const pending = s.startAction('leave')!;
  t = 21;
  const ended = v.end()!;
  expect(ended.durationMs).toBe(21);
  expect(ended.view).toEqual({ actions: 2, ended: 1, failed: 1, resources: 2, completed: 1, durations: 1 });
  s.startView('home');
  pending.end('failure');
  const result = late.completion()!;
  s.startView('other');
  expect(late.completion()).toEqual(result);
  expect(s.lastView()?.view).toMatchObject({ actions: 0, completed: 0 });
  s.revoke();
  expect(s.lastView()).toBeUndefined();
  expect(late.completion()).toBeUndefined();
});

it('bounds each kind separately, never losing accepted outcomes or reopening on pause', () => {
  let t = 0;
  const s = new ObservationSession({ ...opts, wall: () => t, monotonic: () => t,
    budget: { resourcesPerMinute: 1, samplesPerMinute: 2, sessionBytes: 4096 } });
  s.startView('page');
  const a = s.startAction('open')!;
  expect(a.request()).toBeDefined();
  expect(a.request()).toBeUndefined();
  expect(s.startDuration('work')).toBeUndefined();
  expect(a.end('success')?.outcome).toBe('success');
  s.pause(); s.resume();
  expect(s.startResource()).toBeUndefined();
  t = 60000;
  expect(s.startResource()).toBeDefined();
  expect(s.status().dropped).toBe(3);
  expect(new ObservationSession({ ...opts, budget: { sessionBytes: 1 } }).startView('none')).toBeUndefined();
  expect(new ObservationSession({ ...opts, budget: { samplesPerMinute: -1 } }).forLog()).toBeUndefined();
});

it('transfers only an original, still authorized early snapshot, once and outside fallback JSON', () => {
  const s = new ObservationSession(opts);
  const logger = new AemeathLogger({ enableConsole: false });
  const logs: LogEntry[] = [];
  logger.on('log', entry => { logs.push(entry); });
  const win = window as any;
  const detach = s.attachEarly();
  try {
    const page = s.startView('initial')!;
    new Function(getEarlyErrorCaptureScript({ checkCompatibility: false }))();
    window.dispatchEvent(new ErrorEvent('error', { message: 'first' }));
    window.dispatchEvent(new ErrorEvent('error', { message: 'second' }));
    expect(win.__EARLY_ERRORS__).toHaveLength(2);
    expect(JSON.stringify(win.__EARLY_ERRORS__)).not.toContain(page.link.sessionId);
    s.startView('next');
    win.__flushEarlyErrors__((batch: any[]) => {
      forwardEarlyError(logger, batch[0]);
      forwardEarlyError(logger, batch[0]);
      s.changeIdentity(2);
      s.authorize(grant);
      forwardEarlyError(logger, batch[1]);
    });
    expect(logs[0].context?.link).toMatchObject({ viewId: page.link.viewId });
    expect(logs.slice(1).every(log => !log.context?.link)).toBe(true);
  } finally {
    detach(); s.destroy(); logger.destroy();
    win.__stopEarlyErrorCapture__?.();
    for (const key of ['__EARLY_ERRORS__','__EARLY_ERROR_CAPTURE_LOADED__','__flushEarlyErrors__',
      '__LOGGER_INITIALIZED__','__stopEarlyErrorCapture__']) delete win[key];
  }
});

it('does not accept inherited or computed grants or an expired closed summary', () => {
  let time = 0;
  const s = new ObservationSession({ ...opts, idleTimeoutMs: 50, wall: () => time, monotonic: () => time });
  s.startView('page')!.end();
  time = 50;
  expect(s.lastView()).toBeUndefined();
  expect(s.authorize(Object.create(grant))).toBe(false);
  expect(s.authorize({ ...grant, get mode() { return 'send' as const; } })).toBe(false);
  expect(s.snapshot()).toBeUndefined();
});

it('never expands body permission through a prototype', () => {
  const s = new ObservationSession({ ...opts, grant: Object.assign(Object.create({ bodies: true }), grant) });
  expect(s.startResource()?.allowsBody()).toBe(false);
});

it('invalidates prior handles if the observation clock becomes discontinuous during a timed window', () => {
  let now = 10;
  const s = new ObservationSession({ ...opts, idleTimeoutMs: 100, wall: () => now, monotonic: () => now });
  const old = s.startView('old')!;
  now = 0;
  expect(old.end()).toBeUndefined();
  expect(s.startView('new')?.link.sessionId).not.toBe(old.link.sessionId);
});

it('recovers minute limits after a clock restart without granting a second burst or resetting session bytes', () => {
  let tick = 3600000;
  const session = new ObservationSession({ ...opts, wall:() => tick, monotonic:() => tick,
    budget:{ samplesPerMinute:1, resourcesPerMinute:1, logsPerMinute:1 } });
  const first = session.startView('first')!;
  expect(first).toBeDefined();
  expect(session.forLog()).toBeDefined();
  expect(session.startResource()).toBeDefined();
  const before = session.status().budget;
  tick = 0;
  expect(session.forLog()).toBeUndefined();
  expect(session.startResource()).toBeUndefined();
  tick = 59999;
  expect(session.startAction('early')).toBeUndefined();
  expect(session.status().budget).toEqual(before);
  tick = 60000;
  expect(session.forLog()?.sessionId).toBe(first.link.sessionId);
  expect(session.startResource()).toBeDefined();
  expect(session.startAction('late')).toBeDefined();
  expect(session.status().budget.bytes).toBeGreaterThan(before.bytes);
  expect(session.forLog()).toBeUndefined();
});
