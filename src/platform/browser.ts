import { storageFailure } from './storageFailure';
import { runCapture } from '../utils/captureGuard';
/**
 * Browser platform adapter
 *
 * Implements PlatformAdapter using standard browser APIs:
 * localStorage, beforeunload, requestIdleCallback, window.onerror,
 * window.__EARLY_ERRORS__.
 *
 * Network interception (fetch/XHR) has been moved to the instrumentation layer.
 */

import type {
  PlatformAdapter,
  GlobalErrorInfo,
  UnhandledRejectionInfo,
  EarlyError,
} from './types';

const errorHandlers = new WeakMap<Function, { previous: OnErrorEventHandler; active: boolean }>();

function readEarlyFlush(): unknown {
  try {
    return typeof window === 'undefined'
      ? undefined
      : (window as { __flushEarlyErrors__?: unknown }).__flushEarlyErrors__;
  } catch {
    // Embedded hosts can expose inaccessible properties on window.
    return undefined;
  }
}

function currentWindowError(): Event | undefined {
  try {
    const event = window.event;
    return event instanceof window.ErrorEvent && event.type === 'error' && event.currentTarget === window
      ? event : undefined;
  } catch {
    // Without a reliable dispatch identity, never suppress a global error.
    return undefined;
  }
}

export function createBrowserAdapter(): PlatformAdapter {
  // An error getter may initialize the SDK in the capture phase. In that
  // case the deferred handoff and the new window.onerror see one dispatch.
  // Never retain the thrown value or suppress another event for the same Error.
  let transferred: WeakSet<Event> | undefined;

  let lastStorageError: unknown;
  return {
    type: 'browser',

    storage: {
      getItem(key: string): string | null {
        lastStorageError = undefined;
        try {
          return localStorage.getItem(key);
        } catch (error) {
          lastStorageError = storageFailure(error);
          return null;
        }
      },
      setItem(key: string, value: string): void {
        lastStorageError = undefined;
        try {
          localStorage.setItem(key, value);
        } catch (error) {
          lastStorageError = storageFailure(error);
          // storage full or blocked
        }
      },
      removeItem(key: string): void {
        lastStorageError = undefined;
        try {
          localStorage.removeItem(key);
        } catch (error) {
          lastStorageError = storageFailure(error);
          // blocked
        }
      },
      consumeLastError(): unknown {
        const error = lastStorageError;
        lastStorageError = undefined;
        return error;
      },
    },

    onBeforeExit(callback: () => void): () => void {
      window.addEventListener('beforeunload', callback);
      // iOS Safari / WKWebView 经常不触发 beforeunload；pagehide 才是更可靠的
      // 页面生命周期信号。重复触发是安全的，缓存写入采用覆盖语义。
      window.addEventListener('pagehide', callback);
      return () => {
        window.removeEventListener('beforeunload', callback);
        window.removeEventListener('pagehide', callback);
      };
    },

    requestIdle(callback: () => void, timeout?: number): void {
      if (typeof requestIdleCallback === 'function') {
        requestIdleCallback(callback, timeout != null ? { timeout } : undefined);
      } else {
        setTimeout(callback, 0);
      }
    },

    getCurrentPath(): string {
      try {
        return window.location.pathname;
      } catch {
        return '';
      }
    },

    errorCapture: {
      onGlobalError(
        handler: (info: GlobalErrorInfo) => void,
      ): () => void {
        const prev = window.onerror;
        const state = { previous: prev, active: true };
        const wrappedHandler: OnErrorEventHandler = (message, source, lineno, colno, error) => {
          if (state.active) runCapture('global', () => {
            if (transferred) {
              const event = currentWindowError();
              if (event && transferred.has(event)) {
                transferred = undefined;
                return;
              }
            }
            handler({ message, source, lineno, colno, error });
          });
          if (typeof prev === 'function') {
            return (prev as Function).call(window, message, source, lineno, colno, error);
          }
        };
        errorHandlers.set(wrappedHandler, state);
        window.onerror = wrappedHandler;
        return () => {
          state.active = false;
          let current = window.onerror;
          while (typeof current === 'function') {
            const node = errorHandlers.get(current);
            if (!node || node.active) break;
            current = node.previous;
          }
          if (current !== window.onerror) window.onerror = current;
        };
      },

      onUnhandledRejection(
        handler: (info: UnhandledRejectionInfo) => void,
      ): () => void {
        const listener = (event: PromiseRejectionEvent) => {
          runCapture('unhandledrejection', () => handler({ reason: event.reason, promise: event.promise }));
        };
        window.addEventListener('unhandledrejection', listener);
        return () => window.removeEventListener('unhandledrejection', listener);
      },

      onResourceError(handler: (event: Event) => void): () => void {
        const listener = (event: Event) => runCapture('resource', () => handler(event));
        window.addEventListener('error', listener, true);
        return () => window.removeEventListener('error', listener, true);
      },
    },

    earlyCapture: {
      isInstalled(): boolean {
        return typeof readEarlyFlush() === 'function';
      },

      hasEarlyErrors(): boolean {
        return (
          typeof window !== 'undefined' &&
          Array.isArray((window as any).__EARLY_ERRORS__) &&
          (window as any).__EARLY_ERRORS__.length > 0
        );
      },

      flush(callback: (errors: EarlyError[]) => void): void {
        const flushFn = readEarlyFlush();
        if (typeof flushFn !== 'function') return;
        const dispatch = currentWindowError();
        if (!dispatch) {
          flushFn(callback);
          return;
        }
        // Only the same dispatch at request, deferred transfer and global
        // observation qualifies. A delayed callback alone proves nothing.
        const pending = new WeakSet([dispatch]);
        let returned = false;
        flushFn((errors: EarlyError[]) => {
          const current = currentWindowError();
          if (returned && current && pending.has(current) && errors.length) transferred = pending;
          callback(errors);
        });
        returned = true;
      },
    },
  };
}
