/**
 * Browser adapter tests
 *
 * Uses jsdom environment (default) to test browser-specific APIs.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createBrowserAdapter } from '../../src/platform/browser';
import type { PlatformAdapter } from '../../src/platform/types';

describe('createBrowserAdapter', () => {
  let adapter: PlatformAdapter;

  beforeEach(() => {
    adapter = createBrowserAdapter();
  });

  it('应返回 browser 类型', () => {
    expect(adapter.type).toBe('browser');
    expect(adapter.vendor).toBeUndefined();
  });

  // ==================== storage ====================

  describe('storage', () => {
    it('getItem 应调用 localStorage.getItem', () => {
      localStorage.setItem('test-key', 'test-value');
      expect(adapter.storage.getItem('test-key')).toBe('test-value');
    });

    it('getItem 不存在时返回 null', () => {
      expect(adapter.storage.getItem('nonexistent')).toBeNull();
    });

    it('setItem 应调用 localStorage.setItem', () => {
      adapter.storage.setItem('k', 'v');
      expect(localStorage.getItem('k')).toBe('v');
    });

    it('removeItem 应调用 localStorage.removeItem', () => {
      localStorage.setItem('k', 'v');
      adapter.storage.removeItem('k');
      expect(localStorage.getItem('k')).toBeNull();
    });
  });

  // ==================== onBeforeExit ====================

  describe('onBeforeExit', () => {
    it('应同时注册 beforeunload 与 pagehide 事件', () => {
      const spy = vi.spyOn(window, 'addEventListener');
      const cb = vi.fn();
      adapter.onBeforeExit(cb);
      expect(spy).toHaveBeenCalledWith('beforeunload', cb);
      expect(spy).toHaveBeenCalledWith('pagehide', cb);
    });

    it('取消函数应移除两个页面退出事件', () => {
      const spy = vi.spyOn(window, 'removeEventListener');
      const cb = vi.fn();
      const unregister = adapter.onBeforeExit(cb);
      unregister();
      expect(spy).toHaveBeenCalledWith('beforeunload', cb);
      expect(spy).toHaveBeenCalledWith('pagehide', cb);
    });

    it('只触发 pagehide 时也应执行退出回调', () => {
      const cb = vi.fn();
      const unregister = adapter.onBeforeExit(cb);
      window.dispatchEvent(new Event('pagehide'));
      expect(cb).toHaveBeenCalledOnce();
      unregister();
    });
  });

  // ==================== requestIdle ====================

  describe('requestIdle', () => {
    it('应在空闲时执行回调', () => {
      vi.useFakeTimers();
      const cb = vi.fn();
      adapter.requestIdle(cb, 5000);
      // jsdom 可能没有 requestIdleCallback，回退到 setTimeout
      vi.advanceTimersByTime(6000);
      expect(cb).toHaveBeenCalledOnce();
      vi.useRealTimers();
    });
  });

  // ==================== getCurrentPath ====================

  describe('getCurrentPath', () => {
    it('应返回当前路径', () => {
      const path = adapter.getCurrentPath();
      expect(typeof path).toBe('string');
    });
  });

  // ==================== errorCapture ====================

  describe('errorCapture', () => {
    it('onGlobalError 应注册 window.onerror', () => {
      const handler = vi.fn();
      const unregister = adapter.errorCapture.onGlobalError(handler);
      expect(typeof unregister).toBe('function');
      unregister();
    });

    it('onGlobalError 触发时应调用 handler', () => {
      const handler = vi.fn();
      adapter.errorCapture.onGlobalError(handler);

      // 触发 window.onerror
      const testError = new Error('test error');
      if (window.onerror) {
        (window.onerror as Function)(
          'test error',
          'test.js',
          1,
          1,
          testError,
        );
      }

      expect(handler).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.any(String),
          error: testError,
        }),
      );
    });

    it('onGlobalError 取消应恢复原始 handler', () => {
      const original = window.onerror;
      const handler = vi.fn();
      const unregister = adapter.errorCapture.onGlobalError(handler);
      unregister();
      expect(window.onerror).toBe(original);
    });

    it('onUnhandledRejection 应注册和取消', () => {
      const addSpy = vi.spyOn(window, 'addEventListener');
      const removeSpy = vi.spyOn(window, 'removeEventListener');
      const handler = vi.fn();
      const unregister = adapter.errorCapture.onUnhandledRejection(handler);
      expect(addSpy).toHaveBeenCalledWith(
        'unhandledrejection',
        expect.any(Function),
      );
      unregister();
      expect(removeSpy).toHaveBeenCalledWith(
        'unhandledrejection',
        expect.any(Function),
      );
    });

    it('onResourceError 应注册 error 捕获', () => {
      const addSpy = vi.spyOn(window, 'addEventListener');
      const handler = vi.fn();
      const fn = adapter.errorCapture.onResourceError;
      expect(fn).toBeDefined();
      const unregister = fn!(handler);
      expect(addSpy).toHaveBeenCalledWith('error', expect.any(Function), true);
      const event = new Event('error');
      window.dispatchEvent(event);
      expect(handler).toHaveBeenCalledWith(event);
      unregister();
    });
  });

  // ==================== earlyCapture ====================

  describe('earlyCapture', () => {
    it('hasEarlyErrors 无全局变量时返回 false', () => {
      expect(adapter.earlyCapture.hasEarlyErrors()).toBe(false);
    });

    it('hasEarlyErrors 有 __EARLY_ERRORS__ 时返回 true', () => {
      (window as any).__EARLY_ERRORS__ = [{ message: 'test' }];
      (window as any).__flushEarlyErrors__ = vi.fn();

      const freshAdapter = createBrowserAdapter();
      expect(freshAdapter.earlyCapture.hasEarlyErrors()).toBe(true);

      delete (window as any).__EARLY_ERRORS__;
      delete (window as any).__flushEarlyErrors__;
    });

    it('does not claim an unrelated dispatch that happens to run a delayed callback', () => {
      const frame = document.createElement('iframe');
      document.body.appendChild(frame);
      const host = frame.contentWindow! as Window & typeof globalThis;
      let release: () => void = () => { throw Error('handoff missing'); };
      const received = vi.fn();
      vi.stubGlobal('window', host);
      try {
        const adapter = createBrowserAdapter();
        Object.defineProperty(host, '__flushEarlyErrors__', { value: (callback: Function) => {
          release = () => callback([{ type: 'error', message: 'prior' }]);
        } });
        host.addEventListener('error', () => release(), true);
        const remove = adapter.errorCapture.onGlobalError(received);
        adapter.earlyCapture.flush(vi.fn());
        host.dispatchEvent(new host.ErrorEvent('error', { message: 'current', error: Error('current') }));
        remove();
        expect(received).toHaveBeenCalledWith(expect.objectContaining({ message: 'current' }));
      } finally {
        vi.unstubAllGlobals();
        frame.remove();
      }
    });

    it('flush 应调用 __flushEarlyErrors__', () => {
      const mockFlush = vi.fn((cb: Function) => cb([]));
      (window as any).__flushEarlyErrors__ = mockFlush;

      const freshAdapter = createBrowserAdapter();
      const callback = vi.fn();
      freshAdapter.earlyCapture.flush(callback);
      expect(mockFlush).toHaveBeenCalled();

      delete (window as any).__flushEarlyErrors__;
    });

    // 升级回归（v2.2.0-beta.1 early-handoff bug Bug 1）：
    // 必须用 isInstalled() 判定脚本是否已注入，而不是用 hasEarlyErrors()（看 length>0）
    // ——后者在绝大多数无错误的健康加载上为 false，导致 EarlyErrorCapturePlugin 不被装载，
    // __LOGGER_INITIALIZED__ 永远不被翻牌，早期脚本与模块化插件双轨重复上报。
    it('isInstalled 在 __flushEarlyErrors__ 不存在时应返回 false', () => {
      delete (window as any).__flushEarlyErrors__;
      delete (window as any).__EARLY_ERRORS__;
      const freshAdapter = createBrowserAdapter();
      expect(freshAdapter.earlyCapture.isInstalled()).toBe(false);
    });

    it('isInstalled 在脚本已注入但无任何早期错误时也应返回 true', () => {
      (window as any).__flushEarlyErrors__ = vi.fn();
      (window as any).__EARLY_ERRORS__ = [];

      const freshAdapter = createBrowserAdapter();
      expect(freshAdapter.earlyCapture.isInstalled()).toBe(true);
      expect(freshAdapter.earlyCapture.hasEarlyErrors()).toBe(false);

      delete (window as any).__flushEarlyErrors__;
      delete (window as any).__EARLY_ERRORS__;
    });

    it('isInstalled 在脚本已注入且有早期错误时也应返回 true', () => {
      (window as any).__flushEarlyErrors__ = vi.fn();
      (window as any).__EARLY_ERRORS__ = [{ message: 'test' }];

      const freshAdapter = createBrowserAdapter();
      expect(freshAdapter.earlyCapture.isInstalled()).toBe(true);
      expect(freshAdapter.earlyCapture.hasEarlyErrors()).toBe(true);

      delete (window as any).__flushEarlyErrors__;
      delete (window as any).__EARLY_ERRORS__;
    });
  });
});
