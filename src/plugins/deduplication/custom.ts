import type { LogEntry } from '../../types';
import { ignoreAsyncResult } from '../../utils/ignoreAsyncResult';
import type { Policy } from './policy';

export interface CustomIdentity {
  readonly policy: Policy;
  readonly scope: string;
  readonly key: string;
  readonly log: LogEntry;
}

// Inspect only plain data. Reject accessors, coercion hooks, sparse arrays
// and opaque instances instead of inferring equality from lossy JSON.
export function snapshot(entry: LogEntry, freeze = true): LogEntry {
  let budget = 50_000;
  function copy(value: unknown, depth: number): unknown {
    if (--budget < 0 || depth > 20) throw new RangeError();
    if (value === null || typeof value === 'string' || typeof value === 'boolean'
        || typeof value === 'undefined' || Number.isFinite(value)) return value;
    if (typeof value !== 'object') throw new TypeError();
    const array = Array.isArray(value);
    const proto = Object.getPrototypeOf(value);
    if (!array && proto !== null && Object.getPrototypeOf(proto) !== null) throw new TypeError();
    const keys = Object.keys(value);
    if (Reflect.ownKeys(value).length !== keys.length + (array ? 1 : 0)) throw new TypeError();
    if (keys.length > budget || (array && keys.length !== value.length)) throw new RangeError();
    const out: object = array ? [] : {};
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(value, key);
      if (!field || !('value' in field) || key === 'toJSON') throw new TypeError();
      Object.defineProperty(out, key, {
        value: copy(field.value, depth + 1), enumerable: true, writable: true, configurable: true,
      });
    }
    if (array && Array.isArray(out) && out.length !== value.length) throw new TypeError();
    return freeze ? Object.freeze(out) : out;
  }
  return copy(entry, 0) as LogEntry;
}

const generated = new Set(['logId', 'requestId', 'timestamp']);

// Compare the entire immutable payload, not a possibly colliding hash. Only
// top-level SDK identity and timing fields differ between equivalent calls.
export function sameContent(a: unknown, b: unknown, root = true): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = (value: object) => root ? Object.keys(value).filter(k => !generated.has(k)) : Object.keys(value);
  const left = keys(a);
  if (left.length !== keys(b).length) return false;
  return left.every(k => Object.prototype.hasOwnProperty.call(b, k) &&
    sameContent((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], false));
}

export function identify(log: LogEntry, policy: Policy, scope: string): CustomIdentity | undefined {
  const select = policy.custom?.getKey;
  if (!select) return undefined;
  const view = snapshot(log);
  const key = select(view);
  if (ignoreAsyncResult(key) || typeof key !== 'string' || key.length > 256 || !key.trim()
      || encodeURIComponent(key).replace(/%../g, 'x').length > 256) return undefined;
  return { log: view, key, scope, policy };
}
