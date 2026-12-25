import { readLink, type LinkV1 } from './link';

const key = '__AEMEATH_EARLY_OBSERVATION__';
const marker = '__aemeathObservationKey';
type Bridge = { capture(token: object): void; take(token: object): LinkV1 | undefined };

function current(): Bridge | undefined {
  return Object.getOwnPropertyDescriptor(window, key)?.value;
}

/** Shared by separately bundled early capture, npm and IIFE consumers.
 * Tokens are opaque and non-enumerable. The fallback payload never owns a link. */
export function attachEarly(capture: () => (() => LinkV1 | undefined) | undefined): () => void {
  try {
    if (typeof window !== 'undefined' && !(key in window)) {
      let lease: { capture: typeof capture; pending: WeakMap<object, () => LinkV1 | undefined> } | undefined =
        { capture, pending: new WeakMap() };
      const bridge: Bridge = {
        capture(token) {
          const take = lease?.capture();
          if (take) lease?.pending.set(token, take);
        },
        take(token) {
          const take = lease?.pending.get(token);
          lease?.pending.delete(token);
          const link = take?.();
          return lease ? link : undefined;
        },
      };
      Object.defineProperty(window, key, { configurable: true, value: Object.freeze(bridge) });
      return () => {
        // A different bundle may still hold the bridge or an old token.
        if (!lease) return;
        lease = undefined;
        try { if (current() === bridge) Reflect.deleteProperty(window, key); } catch { /* detached */ }
      };
    }
  } catch { /* unavailable window */ }
  return () => {};
}

export function takeEarly(record: object): LinkV1 | undefined {
  try {
    const token = Object.getOwnPropertyDescriptor(record, marker)?.value;
    if (token && typeof token === 'object') return readLink(current()?.take(token));
  } catch { /* a broken observer must not prevent the original handoff */ }
  return undefined;
}
