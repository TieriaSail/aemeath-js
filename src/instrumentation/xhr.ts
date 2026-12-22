/**
 * XHR instrumentation — singleton monkey-patch with multi-subscriber support.
 *
 * Design principles (addressing M-NEW-1, M-NEW-3, M-NEW-4, M-NEW-6):
 * - Patches XMLHttpRequest.prototype.open and .send at most once.
 * - Uses `arguments` forwarding in open() to preserve 2-arg and 5-arg semantics.
 * - Checks responseType before reading responseText to avoid InvalidStateError.
 * - Truncates response text via maxResponseBodySize.
 * - Cleans up event listeners on error/timeout/loadend to avoid leaks.
 */

import type {
  NetworkHandler,
  InstrumentOptions,
  Unsubscribe,
  NetworkErrorType,
  NetworkErrorDetail,
} from './types';
import { safeParseJSON, extractBusinessInfo, captureRequestBody } from './helpers';
import { readMethod, wrapMethod, plainNetworkInput, pendingXHRListeners } from '../utils/networkHooks';
import { shouldIgnoreNetworkCapture } from '../utils/ignoreNetworkCapture';

import { current, deliver, responseLimit, selectTargets, wantsRequest, type Subscriber } from './subscribers';

const pending = pendingXHRListeners();
let subscribers: Subscriber[] = [];
let restoreXHR: Unsubscribe | undefined;
let patchedOpen: typeof XMLHttpRequest.prototype.open | null = null;
let patchedSend: typeof XMLHttpRequest.prototype.send | null = null;

// ---------------------------------------------------------------------------
// Patch logic
// ---------------------------------------------------------------------------

function installPatch(): boolean {
  if (typeof window === 'undefined' || typeof XMLHttpRequest === 'undefined') return false;
  if (restoreXHR) return true;
  const proto = XMLHttpRequest.prototype;
  const savedOpen = readMethod(proto, 'open');
  const savedSend = readMethod(proto, 'send');
  if (!savedOpen || !savedSend) return false;

  const opened = new WeakMap<
    XMLHttpRequest,
    { method: string; url: string; cleanup?: () => void }
  >();
  const nextOpen: typeof proto.open = function aemeathXHROpen(
    this: XMLHttpRequest,
    method: string,
    url: string | URL,
  ): void {
    if (patchedOpen !== aemeathXHROpen) return Reflect.apply(savedOpen, this, arguments);
    const previous = opened.get(this);
    try {
      if (typeof method === 'string' && plainNetworkInput(url)) {
        opened.set(this, {
          method: method.toUpperCase(),
          url: typeof url === 'string' ? url : url.href,
        });
      } else {
        opened.delete(this);
      }
    } catch {
      opened.delete(this);
    }
    try {
      const result = Reflect.apply(savedOpen, this, arguments);
      previous?.cleanup?.();
      return result;
    } catch (error) {
      if (previous) opened.set(this, previous);
      else opened.delete(this);
      throw error;
    }
  };

  const nextSend: typeof proto.send = function aemeathXHRSend(
    this: XMLHttpRequest,
    body?: Document | XMLHttpRequestBodyInit | null,
  ): void {
    const forward = (): void => Reflect.apply(savedSend, this, arguments);
    const request = opened.get(this);
    if (
      patchedSend !== aemeathXHRSend ||
      !request ||
      request.cleanup ||
      shouldIgnoreNetworkCapture()
    ) {
      return forward();
    }
    let targets = selectTargets(subscribers, request.url).filter((t) =>
      subscribers.includes(t.sub),
    );
    if (!targets.length) return forward();

    let startTime: number;
    try { startTime = Date.now(); } catch { return forward(); }
    const info = {
      method: request.method,
      url: request.url,
      startTime,
      requestBody: targets.some((t) => wantsRequest(t)) ? captureRequestBody(body) : undefined,
    };
    const active = (sub: Subscriber) =>
      opened.get(this) === request && subscribers.includes(sub);
    let isRecorded = false;
    let untrack: (() => void) | undefined;
    const cleanup = (onlyInactive = false) => {
      if (onlyInactive) {
        targets = targets.filter(t => active(t.sub));
        if (!targets.some(t => wantsRequest(t))) info.requestBody = undefined;
        if (targets.length) return;
      }
      untrack?.();
      isRecorded = true;
      if (request.cleanup === cleanup) delete request.cleanup;
      for (const [type, listener] of listeners) {
        try {
          this.removeEventListener(type, listener);
        } catch {
          /* best effort */
        }
      }
    };

    const captureSuccess = () => {
      deliver(
        targets,
        active,
        {
          type: 'xhr',
          url: info.url,
          method: info.method,
          status: this.status,
          statusText: this.statusText,
          duration: Date.now() - info.startTime,
          timestamp: info.startTime,
          requestBody: info.requestBody,
        },
        (target) => {
          try {
            if (this.responseType !== '' && this.responseType !== 'text') {
              return { responseBody: `[${this.responseType} response]` };
            }
            const responseBody = safeParseJSON(
              this.responseText.slice(0, responseLimit(target)),
            );
            const biz = extractBusinessInfo(responseBody);
            return { responseBody, responseCode: biz.code, responseMessage: biz.message };
          } catch {
            return { responseBody: '[Unable to read response body]' };
          }
        },
      );
    };

    // Capture early on readyState=4 with a valid HTTP status.
    // This defends against iOS WKWebView firing a spurious `error` event
    // after the response has already been delivered via onreadystatechange.
    const handleReadyStateChange = () => {
      if (this.readyState !== 4) return;
      if (this.status === 0) return;

      isRecorded = true;
      captureSuccess();
    };

    const handleLoadEnd = () => {
      isRecorded = true;
      captureSuccess();
    };

    // Per WHATWG XHR spec, error / abort / timeout / load events are mutually
    // exclusive. abort() fires the `abort` event, never `error` — so an
    // `error` event always indicates a genuine network failure.
    const handleError = () => {
      isRecorded = true;
      const navigatorOnLine = typeof navigator !== 'undefined' ? navigator.onLine : true;

      let errorType: NetworkErrorType;
      let errorMessage: string;
      if (!navigatorOnLine) {
        errorType = 'network.offline';
        errorMessage = 'Network Error: Device appears to be offline';
      } else {
        // The XHR error event does not expose the underlying cause
        // (CORS / DNS / connection refused / SSL are indistinguishable).
        errorType = 'network.unknown';
        errorMessage =
          'Network Error: No response received (possible causes: CORS, DNS failure, connection refused, SSL error)';
      }

      const errorDetail: NetworkErrorDetail = {
        navigatorOnLine,
        readyState: this.readyState,
        statusCode: this.status,
      };

      deliver(targets, active, {
        type: 'xhr',
        url: info.url,
        method: info.method,
        status: this.status,
        statusText: this.statusText || 'Network Error',
        duration: Date.now() - info.startTime,
        timestamp: info.startTime,
        requestBody: info.requestBody,
        error: errorMessage,
        errorType,
        errorDetail,
      });
    };

    // The `abort` event is fired only by an explicit xhr.abort() call
    // (spec-guaranteed, mutually exclusive with `error`), making this
    // classification 100% reliable.
    const handleAbort = () => {
      isRecorded = true;
      const navigatorOnLine = typeof navigator !== 'undefined' ? navigator.onLine : true;

      deliver(targets, active, {
        type: 'xhr',
        url: info.url,
        method: info.method,
        status: 0,
        statusText: 'Request Aborted',
        duration: Date.now() - info.startTime,
        timestamp: info.startTime,
        requestBody: info.requestBody,
        error: 'Network Error: Request aborted',
        errorType: 'network.aborted',
        errorDetail: {
          navigatorOnLine,
          readyState: this.readyState,
          statusCode: 0,
        },
      });
    };

    const handleTimeout = () => {
      isRecorded = true;
      const duration = Date.now() - info.startTime;
      const navigatorOnLine = typeof navigator !== 'undefined' ? navigator.onLine : true;

      deliver(targets, active, {
        type: 'xhr',
        url: info.url,
        method: info.method,
        status: 0,
        statusText: 'Request Timeout',
        duration,
        timestamp: info.startTime,
        requestBody: info.requestBody,
        error: `Request Timeout: No response within ${duration}ms`,
        errorType: 'network.timeout',
        errorDetail: {
          navigatorOnLine,
          readyState: this.readyState,
          statusCode: 0,
        },
      });
    };

    // Only our own listeners are guarded. The native send and business
    // listeners must keep their original return and exception semantics.
    const guard = (observe: () => void) => () => {
      if (isRecorded) return;
      if (!targets.some(target => active(target.sub) && current(target))) return cleanup();
      try {
        observe();
      } catch {
        // Host accessors may become unavailable after a request completes.
        isRecorded = true;
      } finally {
        if (isRecorded) cleanup();
      }
    };
    const listeners = [
      ['readystatechange', guard(handleReadyStateChange)],
      ['loadend', guard(handleLoadEnd)],
      ['error', guard(handleError)],
      ['abort', guard(handleAbort)],
      ['timeout', guard(handleTimeout)],
    ] as const;
    request.cleanup = cleanup;
    try {
      for (const [type, listener] of listeners) this.addEventListener(type, listener);
      if (!targets.some(t => active(t.sub))) cleanup();
      else if (!isRecorded) untrack = pending.track(cleanup);
    } catch {
      cleanup();
    }
    try {
      return forward();
    } catch (error) {
      cleanup();
      throw error;
    }
  };

  const restoreOpen = wrapMethod(proto, 'open', savedOpen, nextOpen);
  if (!restoreOpen) return false;
  const restoreSend = wrapMethod(proto, 'send', savedSend, nextSend);
  if (!restoreSend) {
    restoreOpen();
    return false;
  }
  restoreXHR = () => {
    restoreOpen();
    restoreSend();
  };
  patchedOpen = nextOpen;
  patchedSend = nextSend;
  return true;
}

function uninstallPatch(): void {
  restoreXHR?.();
  restoreXHR = undefined;
  patchedOpen = null;
  patchedSend = null;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Subscribe to XHR network events. The first subscriber triggers the
 * monkey-patch; unsubscribing the last one safely restores the originals.
 */
export function instrumentXHR(
  handler: NetworkHandler,
  options: InstrumentOptions,
): Unsubscribe {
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
    subscribers = subscribers.filter((s) => s !== sub);
    pending.prune();
    if (subscribers.length === 0) {
      uninstallPatch();
    }
  };
}

/**
 * Reset all internal state. Intended for testing only.
 * @internal
 */
export function _resetXHRInstrumentation(): void {
  uninstallPatch();
  subscribers = [];
  pending.prune();
}
