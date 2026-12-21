/**
 * NetworkPlugin 集成测试
 *
 * 验证 NetworkPlugin 通过 instrumentation 层正确地：
 * - 拦截 fetch 请求
 * - 根据 logTypes 过滤
 * - 处理慢请求
 * - 提取业务响应码
 * - 安装/卸载生命周期正确
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NetworkPlugin } from '../src/plugins/NetworkPlugin';
import { AemeathLogger } from '../src/core/Logger';
import { _resetFetchInstrumentation } from '../src/instrumentation/fetch';
import { _resetXHRInstrumentation } from '../src/instrumentation/xhr';

describe('NetworkPlugin', () => {
  let logger: AemeathLogger;
  let originalFetch: typeof fetch;

  beforeEach(() => {
    _resetFetchInstrumentation();
    _resetXHRInstrumentation();
    originalFetch = window.fetch;
  });

  afterEach(() => {
    if (logger) {
      logger.destroy();
    }
    _resetFetchInstrumentation();
    _resetXHRInstrumentation();
    window.fetch = originalFetch;
    window.history.pushState({}, '', '/');
  });

  function createLogger(): AemeathLogger {
    logger = new AemeathLogger({ enableConsole: false });
    return logger;
  }

  async function waitForLog(logListener: ReturnType<typeof vi.fn>): Promise<void> {
    await vi.waitFor(() => expect(logListener).toHaveBeenCalled());
  }

  // ==================== 安装与卸载 ====================

  describe('安装与卸载', () => {
    it('应正确安装', () => {
      const l = createLogger();
      const plugin = new NetworkPlugin();
      l.use(plugin);
      expect(l.hasPlugin('network')).toBe(true);
    });

    it('卸载后不再有插件', () => {
      const l = createLogger();
      const plugin = new NetworkPlugin();
      l.use(plugin);
      l.uninstall('network');
      expect(l.hasPlugin('network')).toBe(false);
    });

    it('手动调用 uninstall 应恢复 fetch', () => {
      const beforeFetch = window.fetch;
      const l = createLogger();
      const plugin = new NetworkPlugin();
      l.use(plugin);
      expect(window.fetch).not.toBe(beforeFetch);

      plugin.uninstall();
      expect(window.fetch).toBe(beforeFetch);
    });

    it('interceptFetch=false 时不替换 fetch', () => {
      const beforeFetch = window.fetch;
      const l = createLogger();
      const plugin = new NetworkPlugin({ interceptFetch: false });
      l.use(plugin);
      expect(window.fetch).toBe(beforeFetch);
    });
  });

  // ==================== URL 过滤 ====================

  describe('URL 过滤', () => {
    it('应排除日志上报接口', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ code: 200 }), { status: 200 }),
      );
      window.fetch = mockFetch;

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin();
      l.use(plugin);

      await window.fetch('/api/logs', { method: 'POST' });
      expect(logListener).not.toHaveBeenCalled();
    });

    it('urlFilter 返回 false 的 URL 不应被记录', async () => {
      const mockFetch = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ code: 200 }), { status: 200 }),
      );
      window.fetch = mockFetch;

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin({
        urlFilter: (url) => !url.includes('/health'),
      });
      l.use(plugin);

      await window.fetch('/health');
      expect(logListener).not.toHaveBeenCalled();
    });
  });

  // ==================== Fetch 拦截 ====================

  describe('Fetch 拦截', () => {
    it('应记录成功的 fetch 请求', async () => {
      const mockResponse = new Response(
        JSON.stringify({ code: 200, data: 'ok' }),
        { status: 200, statusText: 'OK' },
      );
      const mockFetch = vi.fn().mockResolvedValue(mockResponse);
      window.fetch = mockFetch;

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin();
      l.use(plugin);

      await window.fetch('/api/data', { method: 'GET' });
      await waitForLog(logListener);

      expect(logListener).toHaveBeenCalled();
      const entry = logListener.mock.calls[0][0];
      expect(entry.level).toBe('info');
      expect(entry.message).toContain('/api/data');
      expect(entry.tags?.errorCategory).toBe('http');
      expect(entry.tags?.method).toBe('GET');
    });

    it('应记录失败的 fetch 请求（状态码 >= 400）', async () => {
      const mockResponse = new Response(
        JSON.stringify({ code: 500, message: 'Internal Error' }),
        { status: 500, statusText: 'Internal Server Error' },
      );
      const mockFetch = vi.fn().mockResolvedValue(mockResponse);
      window.fetch = mockFetch;

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin();
      l.use(plugin);

      await window.fetch('/api/data', { method: 'POST' });
      await waitForLog(logListener);

      expect(logListener).toHaveBeenCalled();
      const entry = logListener.mock.calls[0][0];
      expect(entry.level).toBe('error');
      expect(entry.context?.status).toBe(500);
    });

    it('应记录网络错误（fetch 抛异常）', async () => {
      const mockFetch = vi.fn().mockRejectedValue(new Error('Failed to fetch'));
      window.fetch = mockFetch;

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin();
      l.use(plugin);

      try {
        await window.fetch('/api/data');
      } catch {
        // expected
      }

      expect(logListener).toHaveBeenCalled();
      const entry = logListener.mock.calls[0][0];
      expect(entry.level).toBe('error');
      expect(entry.context?.error).toContain('Failed to fetch');
    });

    it('应捕获请求体', async () => {
      const mockResponse = new Response(
        JSON.stringify({ code: 200 }),
        { status: 200 },
      );
      const mockFetch = vi.fn().mockResolvedValue(mockResponse);
      window.fetch = mockFetch;

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin({ captureRequestBody: true });
      l.use(plugin);

      await window.fetch('/api/data', {
        method: 'POST',
        body: JSON.stringify({ name: 'test' }),
      });
      await waitForLog(logListener);

      const entry = logListener.mock.calls[0][0];
      expect(entry.context?.requestData).toBeDefined();
    });

    it('captureRequestBody=false 时不应捕获请求体', async () => {
      const mockResponse = new Response(
        JSON.stringify({ code: 200 }),
        { status: 200 },
      );
      const mockFetch = vi.fn().mockResolvedValue(mockResponse);
      window.fetch = mockFetch;

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin({ captureRequestBody: false });
      l.use(plugin);

      await window.fetch('/api/data', {
        method: 'POST',
        body: JSON.stringify({ name: 'test' }),
      });
      await waitForLog(logListener);

      const entry = logListener.mock.calls[0][0];
      expect(entry.context?.requestData).toBeUndefined();
    });

    it('二进制 HTTP 错误应保留元数据但不克隆响应体', async () => {
      const response = new Response(new Uint8Array([1, 2, 3]), {
        status: 500,
        headers: { 'content-type': 'audio/mpeg' },
      });
      const cloneSpy = vi.spyOn(response, 'clone');
      window.fetch = vi.fn().mockResolvedValue(response);

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);
      l.use(new NetworkPlugin({ logTypes: ['error'] }));

      await window.fetch('/media/error');
      await waitForLog(logListener);

      const entry = logListener.mock.calls[0][0];
      expect(cloneSpy).not.toHaveBeenCalled();
      expect(entry.context?.status).toBe(500);
      expect(entry.context?.responseData).toBeUndefined();
    });

    it('截断 Fetch 响应体时应记录 responseDataTruncated', async () => {
      window.fetch = vi.fn().mockResolvedValue(
        new Response('x'.repeat(100), {
          headers: { 'content-type': 'text/plain', 'content-length': '100' },
        }),
      );

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);
      l.use(new NetworkPlugin({ maxResponseBodySize: 10 }));

      await window.fetch('/api/large-text');
      await waitForLog(logListener);

      const entry = logListener.mock.calls[0][0];
      expect(entry.context?.responseData).toBe('x'.repeat(10));
      expect(entry.context?.responseDataTruncated).toBe(true);
    });

    it('无效的响应体大小配置应回退到默认有限上限', async () => {
      window.fetch = vi.fn().mockResolvedValue(
        new Response('x'.repeat(11_000), {
          headers: { 'content-type': 'text/plain', 'content-length': '11000' },
        }),
      );

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);
      l.use(new NetworkPlugin({ maxResponseBodySize: Number.POSITIVE_INFINITY }));

      await window.fetch('/api/invalid-size');
      await waitForLog(logListener);

      const entry = logListener.mock.calls[0][0];
      expect(entry.context?.responseData).toBe('x'.repeat(10_240));
      expect(entry.context?.responseDataTruncated).toBe(true);
    });

    it('应按请求开始时的路由归属记录后台响应体', async () => {
      window.history.pushState({}, '', '/network-included');
      let streamController!: ReadableStreamDefaultController<Uint8Array>;
      const response = new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
          },
        }),
        { headers: { 'content-type': 'application/json' } },
      );
      window.fetch = vi.fn().mockResolvedValue(response);

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);
      l.use(
        new NetworkPlugin({
          routeMatch: { includeRoutes: ['/network-included'] },
        }),
      );

      const businessResponse = await window.fetch('/api/route-snapshot');
      window.history.pushState({}, '', '/network-excluded');
      streamController.enqueue(new TextEncoder().encode('{"ok":true}'));
      streamController.close();
      await businessResponse.text();
      await waitForLog(logListener);

      expect(logListener).toHaveBeenCalledOnce();
      expect(logListener.mock.calls[0][0].context?.url).toBe('/api/route-snapshot');
    });
  });

  // ==================== logTypes 过滤 ====================

  describe('logTypes 过滤', () => {
    it("logTypes=['error'] 时只记录错误请求", async () => {
      let callCount = 0;
      const mockFetch = vi.fn().mockImplementation(async (url: string) => {
        callCount++;
        if (url.includes('/api/ok')) {
          return new Response(JSON.stringify({ code: 200 }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 500 }), { status: 500 });
      });
      window.fetch = mockFetch;

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin({ logTypes: ['error'] });
      l.use(plugin);

      await window.fetch('/api/ok');
      expect(logListener).not.toHaveBeenCalled();

      await window.fetch('/api/error');
      await waitForLog(logListener);
      expect(logListener).toHaveBeenCalled();
      expect(logListener.mock.calls[0][0].level).toBe('error');
    });
  });

  // ==================== 慢请求 ====================

  describe('慢请求', () => {
    it('超过 slowThreshold 应记录为慢请求', async () => {
      vi.useFakeTimers();

      const mockFetch = vi.fn().mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return new Response(JSON.stringify({ code: 200 }), { status: 200 });
      });
      window.fetch = mockFetch;

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin({
        slowThreshold: 100,
        logTypes: ['slow'],
      });
      l.use(plugin);

      const fetchPromise = window.fetch('/api/slow-data');
      await vi.advanceTimersByTimeAsync(200);
      await fetchPromise;

      expect(logListener).toHaveBeenCalled();
      const entry = logListener.mock.calls[0][0];
      expect(entry.level).toBe('warn');
      expect(entry.tags?.slow).toBe(true);

      vi.useRealTimers();
    });

    it('慢请求排除模式应忽略匹配的 URL', async () => {
      vi.useFakeTimers();

      const mockFetch = vi.fn().mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 200));
        return new Response('audio data', { status: 200 });
      });
      window.fetch = mockFetch;

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin({
        slowThreshold: 100,
        logTypes: ['slow'],
        slowRequestExcludePatterns: ['.mp3'],
      });
      l.use(plugin);

      const fetchPromise = window.fetch('/audio/song.mp3');
      await vi.advanceTimersByTimeAsync(200);
      await fetchPromise;

      expect(logListener).not.toHaveBeenCalled();

      vi.useRealTimers();
    });
  });

  // ==================== 业务码提取 ====================

  describe('业务码提取', () => {
    it('应从响应中提取 code 和 message', async () => {
      const mockResponse = new Response(
        JSON.stringify({ code: 10001, message: '参数错误' }),
        { status: 200 },
      );
      const mockFetch = vi.fn().mockResolvedValue(mockResponse);
      window.fetch = mockFetch;

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin();
      l.use(plugin);

      await window.fetch('/api/data');
      await waitForLog(logListener);

      const entry = logListener.mock.calls[0][0];
      expect(entry.context?.responseCode).toBe(10001);
      expect(entry.context?.responseMessage).toBe('参数错误');
    });
  });

  // ==================== abort 识别与 ignoreErrorTypes ====================

  describe('abort 识别与 ignoreErrorTypes', () => {
    it('fetch AbortError 默认不应被记录（captureAborted 默认 false）', async () => {
      window.fetch = vi.fn().mockRejectedValue(
        new DOMException('The user aborted a request.', 'AbortError'),
      );

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin();
      l.use(plugin);

      await expect(window.fetch('/api/cancelled')).rejects.toThrow();

      expect(logListener).not.toHaveBeenCalled();
    });

    it('captureAborted=true 时 fetch AbortError 应记录为 network.aborted', async () => {
      window.fetch = vi.fn().mockRejectedValue(
        new DOMException('The user aborted a request.', 'AbortError'),
      );

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin({ captureAborted: true });
      l.use(plugin);

      await expect(window.fetch('/api/cancelled')).rejects.toThrow();

      expect(logListener).toHaveBeenCalledTimes(1);
      const entry = logListener.mock.calls[0][0];
      expect(entry.tags?.networkErrorType).toBe('network.aborted');
      expect(entry.context?.errorType).toBe('network.aborted');
    });

    it('ignoreErrorTypes 应过滤指定类型', async () => {
      window.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin({ ignoreErrorTypes: ['network.unknown'] });
      l.use(plugin);

      await expect(window.fetch('/api/fail')).rejects.toThrow();

      expect(logListener).not.toHaveBeenCalled();
    });

    it('真实网络错误（network.unknown）不应被默认 abort 过滤吞掉', async () => {
      window.fetch = vi.fn().mockRejectedValue(
        new TypeError('connection to /api/abort-flow failed'),
      );

      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin();
      l.use(plugin);

      await expect(window.fetch('/api/abort-flow')).rejects.toThrow();

      expect(logListener).toHaveBeenCalledTimes(1);
      expect(logListener.mock.calls[0][0].tags?.networkErrorType).toBe('network.unknown');
    });

    it('XHR abort 事件默认不应被记录', () => {
      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin({ interceptXHR: true });
      l.use(plugin);

      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/api/cancelled');
      xhr.send(null);
      Object.defineProperty(xhr, 'readyState', { value: 4, writable: true, configurable: true });
      Object.defineProperty(xhr, 'status', { value: 0, writable: true, configurable: true });
      xhr.dispatchEvent(new Event('abort'));
      xhr.dispatchEvent(new Event('loadend'));

      expect(logListener).not.toHaveBeenCalled();
    });

    it('captureAborted=true 时 XHR abort 应记录为 network.aborted', () => {
      const l = createLogger();
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin({ interceptXHR: true, captureAborted: true });
      l.use(plugin);

      const xhr = new XMLHttpRequest();
      xhr.open('GET', '/api/cancelled');
      xhr.send(null);
      Object.defineProperty(xhr, 'readyState', { value: 4, writable: true, configurable: true });
      Object.defineProperty(xhr, 'status', { value: 0, writable: true, configurable: true });
      xhr.dispatchEvent(new Event('abort'));
      xhr.dispatchEvent(new Event('loadend'));

      expect(logListener).toHaveBeenCalledTimes(1);
      const entry = logListener.mock.calls[0][0];
      expect(entry.tags?.networkErrorType).toBe('network.aborted');
      expect(entry.context?.error).toBe('Network Error: Request aborted');
    });
  });

  // ==================== 路由匹配过滤 ====================

  describe('路由匹配过滤', () => {
    it('全局 routeMatch 排除的路由不应产生网络日志', async () => {
      const mockResponse = new Response('ok', { status: 200 });
      window.fetch = vi.fn().mockResolvedValue(mockResponse);

      // jsdom 默认 pathname = '/'
      const l = new AemeathLogger({
        enableConsole: false,
        routeMatch: { excludeRoutes: ['/'] },
      });
      logger = l;
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin();
      l.use(plugin);

      await window.fetch('/api/data');
      expect(logListener).not.toHaveBeenCalled();
    });

    it('全局 routeMatch 允许的路由应正常产生网络日志', async () => {
      const mockResponse = new Response('ok', { status: 200 });
      window.fetch = vi.fn().mockResolvedValue(mockResponse);

      const l = new AemeathLogger({
        enableConsole: false,
        routeMatch: { includeRoutes: ['/'] },
      });
      logger = l;
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin();
      l.use(plugin);

      await window.fetch('/api/data');
      await waitForLog(logListener);
      expect(logListener).toHaveBeenCalled();
    });

    it('插件级 routeMatch 应在全局基础上进一步过滤', async () => {
      const mockResponse = new Response('ok', { status: 200 });
      window.fetch = vi.fn().mockResolvedValue(mockResponse);

      // 全局允许 '/'，但插件级排除 '/'
      const l = new AemeathLogger({
        enableConsole: false,
        routeMatch: { includeRoutes: ['/'] },
      });
      logger = l;
      const logListener = vi.fn();
      l.on('log', logListener);

      const plugin = new NetworkPlugin({ routeMatch: { excludeRoutes: ['/'] } });
      l.use(plugin);

      await window.fetch('/api/data');
      expect(logListener).not.toHaveBeenCalled();
    });
  });
});

describe('network observation failure boundaries', () => {
  it('does not send previous requests to a replacement logger on direct reinstall', async () => {
    const saved = window.fetch;
    let finish!: () => void;
    const host = vi.fn(() => new Promise<Response>(ok => {
      finish = () => ok(new Response('ok'));
    }));
    const first = new AemeathLogger({ enableConsole: false });
    const next = new AemeathLogger({ enableConsole: false });
    const observed = vi.spyOn(next, 'info');
    const plugin = new NetworkPlugin({ interceptXHR: false, captureResponseBody: false });
    window.fetch = host;
    try {
      plugin.install(first);
      expect(window.fetch).not.toBe(host);
      const pending = window.fetch('/old');
      plugin.install(next);
      plugin.install(next);
      finish();
      expect(await (await pending).text()).toBe('ok');
      expect(observed).not.toHaveBeenCalled();
      const current = window.fetch('/new');
      finish();
      await current;
      expect(observed).toHaveBeenCalledOnce();
      plugin.uninstall();
      expect(window.fetch).toBe(host);
    } finally {
      plugin.uninstall();
      first.destroy();
      next.destroy();
      window.fetch = saved;
    }
  });

  it('skips monitoring when a URL policy fails, while forwarding the business request once', async () => {
    const saved = window.fetch;
    const host = vi.fn(async () => new Response('ok'));
    const filter = vi.fn(() => { throw new Error('policy unavailable'); });
    const logger = new AemeathLogger({ enableConsole: false });
    const observed = vi.spyOn(logger, 'info');
    const plugin = new NetworkPlugin({ interceptXHR: false, captureResponseBody: false, urlFilter: filter });
    window.fetch = host;
    try {
      plugin.install(logger);
      expect(window.fetch).not.toBe(host);
      const response = await window.fetch('/filtered', { method: 'POST', body: 'sample' });
      expect(await response.text()).toBe('ok');
      expect(host).toHaveBeenCalledOnce();
      expect(filter).toHaveBeenCalledOnce();
      expect(observed).not.toHaveBeenCalled();
    } finally {
      plugin.uninstall();
      logger.destroy();
      window.fetch = saved;
    }
  });

  it.each(['readystatechange', 'loadend', 'error', 'abort', 'timeout'])(
    'isolates a failed diagnostic read during XHR %s and detaches all listeners',
    type => {
      const proto = XMLHttpRequest.prototype;
      const saved = [proto.open, proto.send] as const;
      const listeners = new Map<string, () => void>();
      const add = vi.fn((name: string, fn: () => void) => listeners.set(name, fn));
      const remove = vi.fn((name: string, fn: () => void) => {
        if (listeners.get(name) === fn) listeners.delete(name);
      });
      const result = {};
      const host = vi.fn(() => {
        listeners.get(type)?.();
        return result;
      });
      const logger = new AemeathLogger({ enableConsole: false });
      const plugin = new NetworkPlugin({ interceptFetch: false });
      proto.open = vi.fn();
      proto.send = host;
      const read = vi.fn(() => { throw new Error('unavailable status'); });
      try {
        plugin.install(logger);
        expect(proto.send).not.toBe(host);
        const xhr = Object.defineProperties(new XMLHttpRequest(), {
          addEventListener: { value: add }, removeEventListener: { value: remove },
          readyState: { get: read }, status: { get: read },
        });
        xhr.open('GET', '/xhr');
        expect(xhr.send()).toBe(result);
        expect(read).toHaveBeenCalledOnce();
        expect(host).toHaveBeenCalledOnce();
        expect(add).toHaveBeenCalledTimes(5);
        expect(listeners.size).toBe(0);
      } finally {
        plugin.uninstall();
        logger.destroy();
        [proto.open, proto.send] = saved;
      }
    },
  );
});

describe('network policy and request ownership', () => {
  it.each(['url', 'response'])('does not interpret an asynchronous %s filter as permission', async kind => {
    const saved = window.fetch;
    const response = new Response('sample');
    const clone = vi.spyOn(response, 'clone');
    const host = vi.fn(async () => response);
    const filter = vi.fn(() => Promise.resolve(false) as unknown as boolean);
    const logger = new AemeathLogger({ enableConsole: false });
    const observed = vi.spyOn(logger, 'info');
    const plugin = new NetworkPlugin({
      interceptXHR: false,
      ...(kind === 'url' ? { urlFilter: filter } : { shouldCaptureResponseBody: filter }),
    });
    window.fetch = host;
    try {
      plugin.install(logger);
      expect(window.fetch).not.toBe(host);
      expect(await (await window.fetch('/sample')).text()).toBe('sample');
      expect(host).toHaveBeenCalledOnce();
      expect(filter).toHaveBeenCalledOnce();
      expect(clone).not.toHaveBeenCalled();
      expect(observed).toHaveBeenCalledTimes(kind === 'url' ? 0 : 1);
    } finally {
      plugin.uninstall();
      logger.destroy();
      window.fetch = saved;
    }
  });

  it('leaves request conversion to the host and keeps its object out of logs', async () => {
    const saved = window.fetch;
    const body = new URLSearchParams({ a: 'first' });
    const convert = vi.spyOn(body, 'toString');
    const host = vi.fn(async (_input: unknown, init?: RequestInit) => new Response(String(init?.body)));
    const logger = new AemeathLogger({ enableConsole: false });
    const observed = vi.spyOn(logger, 'info');
    const plugin = new NetworkPlugin({ interceptXHR: false, captureResponseBody: false });
    window.fetch = host;
    try {
      const request = { method: 'POST', body };
      const native = await (await window.fetch('/body', request)).text();
      convert.mockClear();
      plugin.install(logger);
      expect(window.fetch).not.toBe(host);
      expect(await (await window.fetch('/body', request)).text()).toBe(native);
      expect(host).toHaveBeenCalledTimes(2);
      expect(convert).toHaveBeenCalledOnce();
      expect(observed).toHaveBeenCalledOnce();
      const details = observed.mock.calls[0]![1] as { context: { requestData?: unknown } };
      expect(details.context.requestData).not.toBe(body);
    } finally {
      plugin.uninstall();
      logger.destroy();
      window.fetch = saved;
    }
  });
});

it('does not call shadowed binary size getters during observation', async () => {
  const saved = window.fetch;
  const read = vi.fn(() => 123);
  const logger = new AemeathLogger({ enableConsole: false });
  const observed = vi.spyOn(logger, 'info');
  const plugin = new NetworkPlugin({ interceptXHR: false, captureResponseBody: false });
  const host = vi.fn(async () => new Response('ok'));
  window.fetch = host;
  try {
    plugin.install(logger);
    for (const [body, key] of [[new Blob(['a']), 'size'], [new ArrayBuffer(2), 'byteLength']] as const) {
      Object.defineProperty(body, key, { get: read });
      expect(await (await window.fetch('/data', { method: 'POST', body })).text()).toBe('ok');
    }
    expect(host).toHaveBeenCalledTimes(2);
    expect(observed).toHaveBeenCalledTimes(2);
    expect(read).not.toHaveBeenCalled();
  } finally {
    plugin.uninstall();
    logger.destroy();
    window.fetch = saved;
  }
});

describe('pending XHR teardown', () => {
  it.each(['available', 'missing'])('preserves business listeners on uninstall with WeakRef %s', mode => {
    const proto = XMLHttpRequest.prototype;
    const saved = [proto.open, proto.send] as const;
    const logger = new AemeathLogger({ enableConsole: false });
    const plugin = new NetworkPlugin({ interceptFetch: false });
    const observed = vi.spyOn(logger, 'info');
    const original = vi.fn();
    proto.open = vi.fn();
    proto.send = original;
    try {
      const xhr = new XMLHttpRequest();
      const business = vi.fn();
      xhr.addEventListener('loadend', business);
      const add = vi.spyOn(xhr, 'addEventListener');
      const remove = vi.spyOn(xhr, 'removeEventListener');
      if (mode === 'missing') vi.stubGlobal('WeakRef', undefined);
      plugin.install(logger);
      expect(proto.send).not.toBe(original);
      xhr.open('GET', '/slow');
      xhr.send();
      expect(original).toHaveBeenCalledOnce();
      expect(add).toHaveBeenCalledTimes(5);
      plugin.uninstall();
      expect(proto.send).toBe(original);
      if (mode === 'available') expect(remove).toHaveBeenCalledTimes(5);
      xhr.dispatchEvent(new Event('loadend'));
      expect(business).toHaveBeenCalledOnce();
      expect(observed).not.toHaveBeenCalled();
      expect(remove).toHaveBeenCalledTimes(5);
      for (const [type, listener] of add.mock.calls) {
        expect(remove).toHaveBeenCalledWith(type, listener);
      }
    } finally {
      if (mode === 'missing') vi.unstubAllGlobals();
      plugin.uninstall();
      logger.destroy();
      [proto.open, proto.send] = saved;
    }
  });
});

describe('URL conversion in network hooks', () => {
  it.each(['toString', Symbol.toPrimitive])('leaves custom %s to the host and skips capture', async key => {
    const proto = XMLHttpRequest.prototype;
    const saved = [window.fetch, proto.open, proto.send] as const;
    const converted = vi.fn(() => 'https://example.invalid/excluded');
    const input = Object.defineProperty(new URL('https://example.invalid/public'), key, { value: converted });
    const hostFetch = window.fetch = async value => new Response(String(value));
    const hostOpen = proto.open = function (_method: string, url: string | URL) { void String(url); };
    const hostSend = proto.send = vi.fn();
    const filter = vi.fn((url: string) => !url.endsWith('/excluded'));
    const logger = new AemeathLogger({ enableConsole: false });
    const plugin = new NetworkPlugin({ urlFilter: filter, captureResponseBody: false });
    try {
      plugin.install(logger);
      expect(window.fetch).not.toBe(hostFetch);
      expect(proto.open).not.toBe(hostOpen);
      expect(proto.send).not.toBe(hostSend);
      expect(await (await window.fetch(input)).text()).toBe('https://example.invalid/excluded');
      const xhr = new XMLHttpRequest();
      xhr.open('GET', input);
      xhr.send();
      expect(hostSend).toHaveBeenCalledOnce();
      expect(converted).toHaveBeenCalledTimes(2);
      expect(filter).not.toHaveBeenCalled();
      await window.fetch(new URL('https://example.invalid/control'));
      expect(filter).toHaveBeenCalledWith('https://example.invalid/control');
    } finally {
      plugin.uninstall();
      logger.destroy();
      [window.fetch, proto.open, proto.send] = saved;
    }
  });
});

describe('stacked host operations', () => {
  it.each(['cancel', 'symbol', 'accessor', 'custom', 'subclass'])('preserves the host fetch promise with %s', async kind => {
    const saved = window.fetch;
    const logger = new AemeathLogger({ enableConsole: false });
    const info = vi.spyOn(logger, 'info');
    const plugin = new NetworkPlugin({ interceptXHR: false, captureResponseBody: false });
    const conversion = vi.fn(() => { throw new Error('the host did not call then'); });
    const abort = vi.fn(function (this: unknown) { return this; });
    class Task extends Promise<Response> {
      cancel() { return this; }
    }
    const expected = new Response('ok');
    const value = kind === 'subclass' ? Task.resolve(expected) : Promise.resolve(expected);
    const cancel = Symbol('cancel');
    if (kind === 'symbol') Object.defineProperty(value, cancel, { value: abort });
    if (kind === 'cancel') Object.defineProperty(value, 'abort', { value: abort });
    if (kind === 'accessor') Object.defineProperty(value, 'then', { get: conversion });
    if (kind === 'custom') Object.defineProperty(value, 'then', { value: conversion });
    // A mock that tracks promise settlement would itself consume then.
    let calls = 0;
    const host = (input: RequestInfo | URL) => {
      calls++;
      return input === '/control' ? Promise.resolve(new Response('control')) : value;
    };
    window.fetch = host;
    try {
      expect(await window.fetch('/task')).toBe(expected);
      plugin.install(logger);
      expect(window.fetch).not.toBe(host);
      const result = window.fetch('/task');
      expect(result).toBe(value);
      if (kind === 'cancel') expect((result as typeof result & { abort(): unknown }).abort()).toBe(value);
      if (kind === 'symbol') expect((result as typeof result & { [cancel](): unknown })[cancel]()).toBe(value);
      if (kind === 'subclass') expect((result as Task).cancel()).toBe(value);
      expect(await result).toBe(expected);
      expect(conversion).not.toHaveBeenCalled();
      expect(await (await window.fetch('/control')).text()).toBe('control');
      expect(info).toHaveBeenCalledOnce();
      expect(calls).toBe(3);
    } finally {
      plugin.uninstall();
      logger.destroy();
      window.fetch = saved;
    }
  });

  it.each([true, false])('forwards XHR once if the diagnostic clock throws, success = %s', success => {
    const proto = XMLHttpRequest.prototype;
    const saved = [proto.open, proto.send] as const;
    const logger = new AemeathLogger({ enableConsole: false });
    const plugin = new NetworkPlugin({ interceptFetch: false });
    const sentinel = {};
    const failure = new Error('host send');
    const host = vi.fn(() => {
      if (!success) throw failure;
      return sentinel;
    });
    proto.open = vi.fn();
    proto.send = host;
    try {
      plugin.install(logger);
      expect(proto.send).not.toBe(host);
      const xhr = new XMLHttpRequest();
      xhr.open('POST', '/test');
      const clock = Date.now;
      let actual: unknown;
      try {
        Date.now = () => { throw new Error('clock unavailable'); };
        actual = xhr.send('body');
      } catch (error) {
        actual = error;
      } finally {
        Date.now = clock;
      }
      expect(actual).toBe(success ? sentinel : failure);
      expect(host).toHaveBeenCalledOnce();
      expect(host).toHaveBeenCalledWith('body');
      expect(host.mock.contexts[0]).toBe(xhr);
    } finally {
      plugin.uninstall();
      logger.destroy();
      [proto.open, proto.send] = saved;
    }
  });
});
