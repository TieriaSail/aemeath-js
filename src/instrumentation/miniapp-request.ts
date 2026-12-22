/**
 * MiniApp request instrumentation — singleton monkey-patch with multi-subscriber support.
 *
 * Design principles (addressing BUG-2, ARCH-3):
 * - Patches `api.request` at most once per API object.
 * - Transparently forwards success / fail / complete callbacks.
 * - Handles Alipay `status` vs WeChat `statusCode`, and `errorMessage` vs `errMsg`.
 * - Multi-subscriber: multiple handlers share a single patch.
 * - Safe restoration: only restores if no third-party patch was applied after ours.
 */

import { current, deliver, selectTargets, wantsRequest, type Subscriber } from './subscribers';
import type { NetworkEvent, NetworkHandler, InstrumentOptions, Unsubscribe } from './types';
import { readMethod, wrapMethod } from '../utils/networkHooks';
import { shouldIgnoreNetworkCapture } from '../utils/ignoreNetworkCapture';

// ---------------------------------------------------------------------------
// MiniApp request API shape (minimal)
// ---------------------------------------------------------------------------

export interface MiniAppRequestAPI {
  request?(options: Record<string, unknown>): unknown;
}

// ---------------------------------------------------------------------------
// Singleton state (per API object via WeakMap)
// ---------------------------------------------------------------------------

interface PatchState {
  subscribers: Subscriber[];
  originalRequest: (options: Record<string, unknown>) => unknown;
  restore?: Unsubscribe;
}

const patchStates = new WeakMap<object, PatchState>();

// The host may still be using these objects. Snapshot JSON data without
// evaluating getters, toJSON, or other application conversion hooks.
function snapshotData(value: unknown): unknown {
  const seen = new WeakMap<object, object>();
  const copy = (data: unknown): unknown => {
    if (data == null || typeof data !== 'object') {
      if (typeof data === 'function') throw new TypeError('Unsupported value');
      return data;
    }
    if (seen.has(data)) return seen.get(data);
    const array = Array.isArray(data);
    const proto = Object.getPrototypeOf(data);
    if (!array && proto !== Object.prototype && proto !== null) throw new TypeError('Unsupported object');
    const result = array ? new Array(data.length) : {};
    seen.set(data, result);
    for (const key of Object.keys(data)) {
      const field = Object.getOwnPropertyDescriptor(data, key);
      if (!field || !('value' in field)) throw new TypeError('Unsupported accessor');
      Object.defineProperty(result, key, {
        value: copy(field.value), enumerable: true, writable: true, configurable: true,
      });
    }
    return result;
  };
  try { return copy(value); } catch { return undefined; }
}

function installPatch(api: MiniAppRequestAPI, state: PatchState): boolean {
  const original = state.originalRequest;
  const active = (sub: Subscriber) => state.subscribers.includes(sub);

  const patched = function (this: unknown, options: Record<string, unknown>): unknown {
    const forward = () => Reflect.apply(original, this, arguments);
    if (
      !options ||
      typeof options !== 'object' ||
      !state.subscribers.length ||
      shouldIgnoreNetworkCapture()
    )
      return forward();

    let wrapped: Record<string, unknown>;
    try {
      const descriptors = Object.getOwnPropertyDescriptors(options);
      const canInspect = ['url', 'method', 'success', 'fail', 'complete'].every(
        key => !(key in options) || (descriptors[key] && 'value' in descriptors[key]),
      );
      const url = descriptors.url?.value;
      const methodValue = descriptors.method?.value ?? 'GET';
      const targets = canInspect && typeof url === 'string' && typeof methodValue === 'string'
        ? selectTargets(state.subscribers, url).filter(t => active(t.sub))
        : [];
      if (!targets.length) {
        wrapped = options;
      } else {
        const method = (methodValue || 'GET').toUpperCase();
        const timestamp = Date.now();
        const requestBody = targets.some((t) => wantsRequest(t))
          ? snapshotData(descriptors.data?.value)
          : undefined;

        const observe = (success: boolean, result: Record<string, unknown>) => {
          if (!targets.some(target => active(target.sub) && current(target))) return;
          const field = (key: string) => Object.getOwnPropertyDescriptor(result, key)?.value;
          const event: NetworkEvent = {
            type: 'request',
            url,
            method,
            timestamp,
            duration: Date.now() - timestamp,
            requestBody,
          };
          if (success) {
            const status = field('statusCode') ?? field('status');
            if (typeof status === 'number') event.status = status;
            event.statusText = '';
            deliver(targets, active, event, () => {
              const data = snapshotData(field('data'));
              if (data == null) return {};
              const obj = data as Record<string, unknown>;
              return {
                responseBody: data,
                responseCode: obj.code as number | string | undefined,
                responseMessage: (obj.message || obj.msg) as string | undefined,
              };
            });
          } else {
            const message = field('errMsg') || field('errorMessage');
            const raw = typeof message === 'string' ? message : 'Request failed';
            deliver(targets, active, {
              ...event,
              status: 0,
              statusText: 'Request Failed',
              error: 'Network Error: ' + raw,
              errorType: raw.includes('timeout')
                ? 'network.timeout'
                : raw.includes('abort')
                  ? 'network.aborted'
                  : 'network.unknown',
              errorDetail: { statusCode: 0, raw },
            });
          }
        };

        for (const key of ['success', 'fail', 'complete']) {
          const descriptor = descriptors[key];
          const callback = descriptor?.value;
          if (callback != null && typeof callback !== 'function') continue;
          if (key === 'complete' && !callback) continue;
          descriptors[key] = {
            enumerable: true,
            writable: true,
            configurable: true,
            ...descriptor,
            value: function (this: unknown, result: Record<string, unknown>) {
              if (key !== 'complete') {
                try {
                  observe(key === 'success', result);
                } catch {
                  /* diagnostics only */
                }
              }
              if (callback)
                return Reflect.apply(callback, this === wrapped ? options : this, arguments);
            },
          };
        }
        wrapped = Object.create(Object.getPrototypeOf(options), descriptors);
      }
    } catch {
      return forward();
    }
    if (wrapped === options) return forward();
    const args = Array.from(arguments);
    args[0] = wrapped;
    return Reflect.apply(original, this, args);
  };

  state.restore = wrapMethod(api, 'request', original, patched);
  return !!state.restore;
}

function uninstallPatch(api: MiniAppRequestAPI, state: PatchState): void {
  state.restore?.();
  state.subscribers = [];
  patchStates.delete(api);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Subscribe to miniapp network request events.
 *
 * @param api - The miniapp global API object (e.g. wx, my, tt, swan) or a
 *   wrapped MiniAppAPI from `createMiniAppAdapter`.
 * @param handler - Callback receiving network events.
 * @param options - Capture configuration.
 * @returns Unsubscribe function.
 */
export function instrumentMiniAppRequest(
  api: MiniAppRequestAPI,
  handler: NetworkHandler,
  options: InstrumentOptions,
): Unsubscribe {
  if (!api) {
    return () => {};
  }

  const sub = { handler, options };

  let state = patchStates.get(api);
  if (!state) {
    const originalRequest = readMethod(api, 'request');
    if (!originalRequest) return () => {};
    state = { subscribers: [sub], originalRequest };
    if (!installPatch(api, state)) return () => {};
    patchStates.set(api, state);
  } else {
    state.subscribers.push(sub);
  }

  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    const s = patchStates.get(api);
    if (!s) return;
    s.subscribers = s.subscribers.filter((x) => x !== sub);
    if (s.subscribers.length === 0) {
      uninstallPatch(api, s);
    }
  };
}

/**
 * Reset all internal state for a given API object. Intended for testing only.
 * @internal
 */
export function _resetMiniAppRequestInstrumentation(api: MiniAppRequestAPI): void {
  const state = patchStates.get(api as object);
  if (state) {
    uninstallPatch(api, state);
  }
}
