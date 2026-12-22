/**
 * Fetch instrumentation — singleton monkey-patch with multi-subscriber support.
 *
 * Design principles (addressing S-NEW-3, S-NEW-4, M-NEW-2, M-NEW-4):
 * - Patches `window.fetch` at most once regardless of how many subscribers.
 * - Each subscriber receives all captured events independently.
 * - When the last subscriber unsubscribes, the original fetch is restored
 *   only if no third-party code has overwritten our patch in the meantime.
 * - Request body type branching (string / FormData / Blob / etc.)
 * - Non-blocking, content-type-aware response body capture.
 * - Bounded response body retention via maxResponseBodySize.
 * - Capture deadlines and teardown cancellation for stalled streams.
 */

import type {
  NetworkEvent,
  NetworkHandler,
  InstrumentOptions,
  ResponseBodyCaptureContext,
  Unsubscribe,
  NetworkErrorType,
  NetworkErrorDetail,
} from './types';
import { safeParseJSON, extractBusinessInfo, captureRequestBody } from './helpers';
import { allowsCapture, observeFetchResult, readMethod, wrapMethod, plainNetworkInput } from '../utils/networkHooks';
import { shouldIgnoreNetworkCapture } from '../utils/ignoreNetworkCapture';

import {
  deliver, responseLimit, selectTargets, finishContext, wantsRequest, wantsResponse, type Subscriber, type Target,
} from './subscribers';

interface ResponseBodyReadResult {
  bytes: Uint8Array;
  truncated: boolean;
}

interface ResponseBodyReadTask {
  promise: Promise<ResponseBodyReadResult>;
  cancel: () => void;
}

interface ActiveCapture {
  targets: Set<Target>;
  task: ResponseBodyReadTask;
}

const DEFAULT_MAX_RESPONSE_BODY_SIZE = 10240;
const DEFAULT_RESPONSE_BODY_CAPTURE_TIMEOUT = 2000;

let subscribers: Subscriber[] = [];
let restoreFetch: Unsubscribe | undefined;
let patchedFetch: typeof fetch | null = null;
const activeCaptures = new Set<ActiveCapture>();

function notifySubscribers(targets: Target[], event: NetworkEvent): void {
  deliver(targets, sub => subscribers.includes(sub), event);
}

// RequestInit is a Web IDL dictionary. Leave conversion and accessors to
// the host, including getters inherited from an options prototype.
function inspectFetchOptions(init?: RequestInit): RequestInit | null {
  if (init == null) return {};
  const result: RequestInit = {};
  for (const key of ['method', 'body'] as const) {
    const property = Object.getOwnPropertyDescriptor(init, key);
    if (!property && !(key in init)) continue;
    if (!property || !('value' in property)) return null;
    if (key === 'method') result.method = property.value;
    else result.body = property.value;
  }
  return result;
}

function defaultShouldCaptureResponseBody(context: ResponseBodyCaptureContext): boolean {
  const disposition = context.headers.get('content-disposition') ?? '';
  if (/\battachment\b/i.test(disposition)) return false;

  const rawContentType = context.headers.get('content-type');
  if (!rawContentType) return false;

  const contentType = rawContentType.split(';', 1)[0]!.trim().toLowerCase();
  if (contentType === 'text/event-stream') return false;
  if (contentType.startsWith('text/')) return true;

  if (
    contentType === 'application/json' ||
    (contentType.startsWith('application/') && contentType.endsWith('+json'))
  ) {
    return true;
  }
  if (
    contentType === 'application/xml' ||
    (contentType.startsWith('application/') && contentType.endsWith('+xml'))
  ) {
    return true;
  }

  return (
    contentType === 'application/x-www-form-urlencoded' ||
    contentType === 'application/javascript' ||
    contentType === 'application/ecmascript' ||
    contentType === 'application/x-javascript'
  );
}

function evaluateFilter(
  filter: NonNullable<Target['filter']>,
  context: ResponseBodyCaptureContext,
): boolean {
  if (filter === defaultShouldCaptureResponseBody) return filter(context);
  return allowsCapture(filter({ ...context, headers: new Headers(context.headers) }));
}

function shouldCaptureResponseBody(
  target: Target,
  context: ResponseBodyCaptureContext,
  approved: Map<Target, NonNullable<Target['filter']>>,
): boolean {
  if (!wantsResponse(target)) return false;
  try {
    const initial = target.filter ?? defaultShouldCaptureResponseBody;
    const current = target.sub.options.shouldCaptureResponseBody ?? defaultShouldCaptureResponseBody;
    if (!evaluateFilter(initial, context) || (initial !== current && !evaluateFilter(current, context))) return false;
    approved.set(target, current);
    return true;
  } catch {
    return false;
  }
}

function normalizeByteLimit(value: number): number {
  return Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : DEFAULT_MAX_RESPONSE_BODY_SIZE;
}

function normalizeCaptureTimeout(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.max(1, Math.floor(value))
    : DEFAULT_RESPONSE_BODY_CAPTURE_TIMEOUT;
}

function parseContentLength(headers: Headers): number | undefined {
  const value = headers.get('content-length');
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function cancelReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    void reader.cancel().catch(() => {
      // Cancellation is best-effort and must never affect the business branch.
    });
  } catch {
    // Non-standard stream implementations may throw synchronously.
  }
}

function joinChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  const joined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

function readResponseBodyAtMost(
  response: Response,
  maxBytes: number,
  timeoutMs: number,
  permitted: () => boolean,
): ResponseBodyReadTask {
  if (!response.body) {
    return {
      promise: Promise.resolve({ bytes: new Uint8Array(), truncated: false }),
      cancel: () => {},
    };
  }

  const reader = response.body.getReader();
  const declaredLength = parseContentLength(response.headers);
  const byteLimit = normalizeByteLimit(maxBytes);
  let settled = false;
  let cancellationReason: 'timeout' | 'cancelled' | undefined;
  let resolveCancellation!: (reason: 'timeout' | 'cancelled') => void;
  const cancellation = new Promise<'timeout' | 'cancelled'>((resolve) => {
    resolveCancellation = resolve;
  });

  const cancel = (reason: 'timeout' | 'cancelled' = 'cancelled'): void => {
    if (settled || cancellationReason) return;
    cancellationReason = reason;
    resolveCancellation(reason);
    cancelReader(reader);
  };

  const timeoutId = setTimeout(
    () => cancel('timeout'),
    normalizeCaptureTimeout(timeoutMs),
  );

  const promise = (async (): Promise<ResponseBodyReadResult> => {
    const chunks: Uint8Array[] = [];
    let bytesRead = 0;

    if (byteLimit <= 0) {
      cancelReader(reader);
      return {
        bytes: new Uint8Array(),
        truncated: declaredLength !== 0,
      };
    }

    while (true) {
      if (!permitted()) {
        cancelReader(reader);
        return { bytes: new Uint8Array(), truncated: true };
      }
      const readOutcome = reader.read().then(
        (result) => ({ kind: 'read' as const, result }),
        (error: unknown) => ({ kind: 'error' as const, error }),
      );
      const outcome = await Promise.race([
        readOutcome,
        cancellation.then((reason) => ({ kind: 'cancel' as const, reason })),
      ]);

      if (outcome.kind === 'cancel') {
        return { bytes: joinChunks(chunks, bytesRead), truncated: true };
      }
      if (outcome.kind === 'error') throw outcome.error;

      // The last authorized subscriber can disappear while reader.read() is pending.
      if (!permitted()) {
        cancelReader(reader);
        return { bytes: new Uint8Array(), truncated: true };
      }
      const { done, value } = outcome.result;
      if (done) {
        return { bytes: joinChunks(chunks, bytesRead), truncated: false };
      }
      if (!value || value.byteLength === 0) continue;

      const remaining = byteLimit - bytesRead;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      // Copy only retained bytes so an oversized source chunk is not kept alive
      // by a small subarray view after this iteration.
      chunks.push(chunk.slice());
      bytesRead += chunk.byteLength;

      if (value.byteLength > remaining || bytesRead >= byteLimit) {
        cancelReader(reader);
        return {
          bytes: joinChunks(chunks, bytesRead),
          truncated:
            value.byteLength > remaining ||
            declaredLength === undefined ||
            declaredLength > bytesRead,
        };
      }
    }
  })().finally(() => {
    settled = true;
    clearTimeout(timeoutId);
  });

  return { promise, cancel: () => cancel('cancelled') };
}

function cancelCapturesForSubscriber(subscriber: Subscriber): void {
  for (const capture of activeCaptures) {
    for (const target of capture.targets) {
      if (target.sub === subscriber) capture.targets.delete(target);
    }
    if (capture.targets.size === 0) capture.task.cancel();
  }
}

function cancelAllActiveCaptures(): void {
  for (const capture of activeCaptures) capture.task.cancel();
  activeCaptures.clear();
}

// ---------------------------------------------------------------------------
// Patch logic
// ---------------------------------------------------------------------------

function installPatch(): boolean {
  if (typeof window === 'undefined') return false;
  if (restoreFetch) return true;
  const saved = readMethod(window, 'fetch');
  if (!saved) return false;

  const replacement: typeof fetch = function aemeathFetchPatch(
    this: unknown,
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const forward = (): Promise<Response> => Reflect.apply(saved, this, arguments);
    if (patchedFetch !== replacement || shouldIgnoreNetworkCapture()) return forward();

    let options: RequestInit | null;
    try {
      options = plainNetworkInput(input) ? inspectFetchOptions(init) : null;
      if (options?.method != null && typeof options.method !== 'string') options = null;
    } catch {
      return forward();
    }
    if (!options) return forward();

    let url: string;
    let method: string;
    let initialSubscribers: Target[];
    let requestBody: unknown;
    let startTime: number;
    try {
      startTime = Date.now();
      url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const isRequest = typeof Request !== 'undefined' && input instanceof Request;
      method = (options.method ?? (isRequest ? input.method : 'GET')).toUpperCase();
      initialSubscribers = selectTargets(subscribers, url).filter(t => subscribers.includes(t.sub));
      if (initialSubscribers.some(t => wantsRequest(t))) {
        const body = options.body ?? (isRequest ? input.body : null);
        if (body != null) requestBody = captureRequestBody(body);
      }
    } catch {
      return forward();
    }
    const pending = forward();
    if (!initialSubscribers.length) return pending;

    function onResponse(response: Response): void {
      // A request belongs to the subscribers that matched when it started.
      // This prevents late subscribers and route changes from reclassifying it.
      const matchingSubscribers = initialSubscribers.filter((target) =>
        subscribers.includes(target.sub) && finishContext(target),
      );
      if (!matchingSubscribers.length) return;
      const duration = Date.now() - startTime;
      const event: NetworkEvent = {
        type: 'fetch',
        url,
        method,
        status: response.status,
        statusText: response.statusText,
        duration,
        timestamp: startTime,
        requestBody,
      };

      const captureContext: ResponseBodyCaptureContext = {
        url,
        method,
        status: response.status,
        headers: response.headers,
      };
      const approved = new Map<Target, NonNullable<Target['filter']>>();
      const bodySubscribers = matchingSubscribers.filter((sub) =>
        shouldCaptureResponseBody(sub, captureContext, approved),
      );
      const canDeliverBody = (target: Target) => {
        if (!wantsResponse(target)) return false;
        try {
          // Reading the stream is asynchronous. Only evaluate a replacement policy.
          const current = target.sub.options.shouldCaptureResponseBody ?? defaultShouldCaptureResponseBody;
          if (current === approved.get(target)) return true;
          if (!evaluateFilter(current, captureContext)) return false;
          approved.set(target, current);
          return true;
        } catch {
          return false;
        }
      };
      const metadataSubscribers = matchingSubscribers.filter(
        (sub) => !bodySubscribers.includes(sub),
      );

      // Subscribers that do not want this body receive metadata immediately.
      notifySubscribers(metadataSubscribers, event);

      const remaining = bodySubscribers.filter(t => subscribers.includes(t.sub) && canDeliverBody(t));
      notifySubscribers(bodySubscribers.filter(t => !remaining.includes(t)), event);
      if (remaining.length > 0) {
        const maxSize = Math.max(...remaining.map(responseLimit));
        const timeout = Math.min(...remaining.map(t => normalizeCaptureTimeout(t.timeout)));
        try {
          const cloned = response.clone();
          const task = readResponseBodyAtMost(cloned, maxSize, timeout, () =>
            remaining.some(target => subscribers.includes(target.sub) && wantsResponse(target)),
          );
          const capture: ActiveCapture = {
            targets: new Set(remaining),
            task,
          };
          activeCaptures.add(capture);

          void task.promise
            .then((result) => {
              for (const sub of Array.from(capture.targets)) {
                if (!canDeliverBody(sub)) {
                  notifySubscribers([sub], event);
                  continue;
                }
                const subscriberLimit = responseLimit(sub);
                const bytes = result.bytes.subarray(0, subscriberLimit);
                const responseBody = safeParseJSON(new TextDecoder().decode(bytes));
                const biz = extractBusinessInfo(responseBody);
                notifySubscribers([sub], {
                  ...event,
                  responseBody,
                  responseBodyTruncated:
                    result.truncated || result.bytes.byteLength > subscriberLimit
                      ? true
                      : undefined,
                  responseCode: biz.code,
                  responseMessage: biz.message,
                });
              }
            })
            .catch(() => {
              for (const target of capture.targets) {
                notifySubscribers([target], canDeliverBody(target)
                  ? { ...event, responseBody: '[Unable to read response body]' }
                  : event);
              }
            })
            .finally(() => {
              activeCaptures.delete(capture);
            });
        } catch {
          for (const target of remaining) {
            notifySubscribers([target], canDeliverBody(target)
              ? { ...event, responseBody: '[Unable to read response body]' }
              : event);
          }
        }
      }
    }

    function onFailure(error: unknown): void {
      const matching = initialSubscribers.filter(target =>
        subscribers.includes(target.sub) && finishContext(target),
      );
      if (!matching.length) return;
      const navigatorOnLine = typeof navigator !== 'undefined' ? navigator.onLine : true;
      // Read `name` / `message` as plain properties instead of relying on
      // `instanceof Error`: cross-realm errors (iframe / worker / jsdom)
      // fail instanceof checks while still carrying the standard fields.
      const errObj = error as { name?: unknown; message?: unknown } | null;
      const rawMessage =
        errObj != null && typeof errObj.message === 'string' ? errObj.message : String(error);
      // Per WHATWG fetch spec, abort/timeout reject with a DOMException whose
      // `name` is standardized ('AbortError' / 'TimeoutError'). `name` is
      // locale-independent and reliable across browsers, unlike `message`.
      const errName = errObj != null && typeof errObj.name === 'string' ? errObj.name : '';

      let errorType: NetworkErrorType;
      let errorMessage: string;
      if (errName === 'AbortError') {
        errorType = 'network.aborted';
        errorMessage = 'Network Error: Request aborted';
      } else if (errName === 'TimeoutError') {
        errorType = 'network.timeout';
        errorMessage = 'Network Error: Request timed out (AbortSignal.timeout)';
      } else if (!navigatorOnLine) {
        errorType = 'network.offline';
        errorMessage = 'Network Error: Device appears to be offline';
      } else {
        // fetch TypeError does not expose the underlying cause
        // (CORS / DNS / connection refused / SSL are indistinguishable).
        errorType = 'network.unknown';
        errorMessage = `Network Error: ${rawMessage}`;
      }

      const errorDetail: NetworkErrorDetail = {
        navigatorOnLine,
        statusCode: 0,
        raw: rawMessage,
      };

      const event: NetworkEvent = {
        type: 'fetch',
        url,
        method,
        status: 0,
        statusText: 'Network Error',
        duration: Date.now() - startTime,
        timestamp: startTime,
        requestBody,
        error: errorMessage,
        errorType,
        errorDetail,
      };

      notifySubscribers(matching, event);
    }

    return observeFetchResult(pending, onResponse, onFailure);
  };

  restoreFetch = wrapMethod(window, 'fetch', saved, replacement);
  if (!restoreFetch) return false;
  patchedFetch = replacement;
  return true;
}

function uninstallPatch(): void {
  cancelAllActiveCaptures();
  restoreFetch?.();
  restoreFetch = undefined;
  patchedFetch = null;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Subscribe to fetch network events. The first subscriber triggers the
 * monkey-patch; unsubscribing the last one safely restores the original.
 */
export function instrumentFetch(handler: NetworkHandler, options: InstrumentOptions): Unsubscribe {
  const sub: Subscriber = { handler, options };
  const needsPatch = subscribers.length === 0;
  subscribers.push(sub);

  if (needsPatch && !installPatch()) {
    subscribers = subscribers.filter((s) => s !== sub);
    return () => {};
  }

  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    cancelCapturesForSubscriber(sub);
    subscribers = subscribers.filter((s) => s !== sub);
    if (subscribers.length === 0) {
      uninstallPatch();
    }
  };
}

/**
 * Reset all internal state. Intended for testing only.
 * @internal
 */
export function _resetFetchInstrumentation(): void {
  uninstallPatch();
  subscribers = [];
}
