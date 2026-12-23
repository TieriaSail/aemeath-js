import { expect, it } from 'vitest';
import { createMiniAppTimingWindow } from '../src/observation/miniAppTiming';

const page = {};
const update = { phase: 'update', queuedAtMs: 0, startMs: 2.5, endMs: 10 };

it('splits update time and deduplicates history and live copies by identity, never by time', () => {
  const window = createMiniAppTimingWindow(page, () => true);
  expect(window.accept(page, 0, update)).toEqual({ phase: 'update', waitMs: 2.5, executionMs: 7.5, totalMs: 10 });
  expect(window.accept(page, 0, { ...update })).toBeUndefined();
  expect(window.accept(page, 1, update)).toBeDefined();
  expect(window.accept({}, 2, update)).toBeUndefined();
  expect(window.accept(page, 2, update)).toBeDefined();
  expect(createMiniAppTimingWindow(page, () => true).accept(page, 0, update)).toBeDefined();
});

it('accepts measured zero and drops invalid clocks without inventing a duration', () => {
  const window = createMiniAppTimingWindow(page, () => true);
  for (const change of [{ startMs: -1 }, { queuedAtMs: 3 }, { endMs: 1 }, { startMs: undefined },
    { queuedAtMs: NaN }, { endMs: Infinity }, { startMs: '2' }, { phase: 'other' }]) {
    expect(window.accept(page, 4, { ...update, ...change })).toBeUndefined();
  }
  for (const [i, phase] of ['launch', 'route', 'render'].entries()) {
    expect(window.accept(page, 4 + i, { phase, startMs: 0, endMs: 0 })).toEqual({ phase, totalMs: 0 });
  }
});

it('ignores unrelated fields and accessors and checks grant before every read', () => {
  let allowed = true;
  let reads = 0;
  const window = createMiniAppTimingWindow(page, () => allowed);
  const input = { ...update, get data() { reads++; return {}; } };
  expect(window.accept(page, 1, input)).toBeDefined();
  expect(window.accept(page, 2, { ...update, get endMs() { reads++; return 10; } })).toBeUndefined();
  const revoked = new Proxy(input, {
    getOwnPropertyDescriptor(object, key) {
      reads++;
      allowed = false;
      return Reflect.getOwnPropertyDescriptor(object, key);
    },
  });
  expect(window.accept(page, 3, revoked)).toBeUndefined();
  allowed = true;
  expect(window.accept(page, 3, revoked)).toBeUndefined();
  expect(reads).toBe(1);
});

it('contains throwing and reentrant hosts, and never reads a stale page', () => {
  let reads = 0;
  const input = new Proxy(update, { getOwnPropertyDescriptor() { reads++; throw Error(); } });
  const window = createMiniAppTimingWindow(page, () => true);
  window.accept({}, 0, input);
  createMiniAppTimingWindow(page, () => false).accept(page, 0, input);
  createMiniAppTimingWindow(page, () => { throw Error(); }).accept(page, 0, input);
  expect(reads).toBe(0);
  expect(window.accept(page, 0, input)).toBeUndefined();
  expect(reads).toBe(1);
  let nested: unknown = 'not called';
  const stop = createMiniAppTimingWindow(page, () => {
    nested = stop.accept(page, 0, update);
    stop.close();
    return true;
  });
  expect(stop.accept(page, 0, input)).toBeUndefined();
  expect(nested).toBeUndefined();
  expect(reads).toBe(1);
});

it('keeps prior identities when the fixed window fills', () => {
  const window = createMiniAppTimingWindow(page, () => true);
  for (let i = 0; i < 256; i++) expect(window.accept(page, i, update)).toBeDefined();
  expect(window.accept(page, 256, update)).toBeUndefined();
  expect(window.accept(page, 0, update)).toBeUndefined();
});

it('drops a sample if authorization ends on the last read and ignores later callbacks', () => {
  let active = true;
  const window = createMiniAppTimingWindow(page, () => active);
  const raw = new Proxy(update, {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'queuedAtMs') active = false;
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  expect(window.accept(page, 0, raw)).toBeUndefined();
  active = true;
  expect(window.accept(page, 1, update)).toBeUndefined();
});
