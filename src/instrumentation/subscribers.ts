import type { ResourceObservation, LinkV1 } from '../observation/link';
import { allowsCapture } from '../utils/networkHooks';
import type { InstrumentOptions, NetworkEvent, NetworkHandler } from './types';

export interface Subscriber {
  handler: NetworkHandler;
  options: InstrumentOptions;
}

export interface Target {
  readonly sub: Subscriber;
  readonly observation?: ResourceObservation;
  completion?: LinkV1;
  readonly request: boolean;
  readonly response: boolean;
  readonly limit: number;
  readonly filter: InstrumentOptions['shouldCaptureResponseBody'];
  readonly timeout: number | undefined;
}

function limit(value: number): number {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 10240;
}

// URL/route membership is determined at dispatch, never by the completion page.
// Capture flags and byte limits can subsequently narrow, but cannot expand.
export function selectTargets(subscribers: Subscriber[], url: string): Target[] {
  const targets: Target[] = [];
  for (const sub of subscribers.slice()) {
    try {
      const o = sub.options;
      if (allowsCapture(o.shouldCapture(url))) {
        const start = o.startObservation;
        const observation = start?.();
        if (start && (!observation || typeof observation.active !== 'function')) {
          // A grant provider is synchronous. Consume an accidental async rejection
          // without consulting an arbitrary then getter or opting this target in.
          if (observation) {
            try { void Promise.prototype.then.call(observation, undefined, () => {}); } catch { /* not a promise */ }
          }
          continue;
        }
        if (observation && observation.active() !== true) continue;
        const bodies = !observation || observation.allowsBody() === true;
        targets.push({
          sub, observation,
          request: bodies && o.captureRequestBody,
          response: bodies && o.captureResponseBody,
          limit: limit(o.maxResponseBodySize),
          filter: o.shouldCaptureResponseBody,
          timeout: o.responseBodyCaptureTimeout,
        });
      }
    } catch {
      /* a broken filter opts out only this subscriber */
    }
  }
  return targets;
}

export function current(target: Target): boolean {
  try { return !target.observation || target.observation.active() === true; }
  catch { return false; }
}

export function wantsRequest(target: Target): boolean {
  try {
    return target.request && current(target) && target.sub.options.captureRequestBody &&
      (!target.observation || target.observation.allowsBody() === true);
  } catch { return false; }
}

// Preserve the response page even when Fetch body processing finishes on a later page.
export function finishContext(target: Target): boolean {
  if (!current(target)) return false;
  if (!target.observation) return true;
  try {
    target.completion ??= target.observation.completion();
    return !!target.completion && current(target);
  } catch { return false; }
}

export function wantsResponse(target: Target): boolean {
  try {
    return target.response && current(target) && target.sub.options.captureResponseBody &&
      (!target.observation || target.observation.allowsBody() === true);
  } catch {
    return false;
  }
}

export function responseLimit(target: Target): number {
  try {
    return Math.min(target.limit, limit(target.sub.options.maxResponseBodySize));
  } catch {
    return 0;
  }
}

// Miniapp data may alias business objects. Never expose those references to handlers.
// Parsed request bodies may also be shared across multiple interested subscribers.
export function copyObservedBody(body: unknown): unknown {
  if (typeof body === 'function') return undefined;
  if (body === null || typeof body !== 'object') return body;
  try {
    if (typeof structuredClone === 'function') return structuredClone(body);
    return JSON.parse(JSON.stringify(body));
  } catch {
    return undefined;
  }
}

export function deliver(
  targets: Target[],
  active: (sub: Subscriber) => boolean,
  event: NetworkEvent,
  readResponse?: (target: Target) => Partial<NetworkEvent>,
): void {
  for (const target of targets) {
    const { sub } = target;
    if (!active(sub) || !finishContext(target)) continue;
    try {
      const projected = { ...event };
      if (target.completion) projected.link = target.completion;
      if (event.errorDetail) projected.errorDetail = { ...event.errorDetail };
      if (readResponse && wantsResponse(target))
        Object.assign(projected, readResponse(target));
      if (!wantsRequest(target)) delete projected.requestBody;
      else if (event.requestBody !== undefined) {
        projected.requestBody = copyObservedBody(event.requestBody);
      }
      if (!wantsResponse(target)) {
        delete projected.responseBody;
        delete projected.responseCode;
        delete projected.responseMessage;
        delete projected.responseBodyTruncated;
      }
      if (!active(sub) || !current(target)) continue;
      const result: unknown = sub.handler(projected);
      if (result !== null && typeof result === 'object') {
        // An async observer can reject after delivery. Use the native Promise
        // brand check without consulting arbitrary return values' then getters.
        void Promise.prototype.then.call(result, undefined, () => {});
      }
    } catch {
      /* isolate reporting failures from the host and other subscribers */
    }
  }
}
