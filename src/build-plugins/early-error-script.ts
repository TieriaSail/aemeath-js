import { errorEvidenceSource } from './error-evidence.generated';
/**
 * 早期错误捕获脚本 - 共享模块
 *
 * 所有构建插件（Vite、Webpack、Rsbuild）共用同一份脚本。
 * 支持两种模式：
 * - 无参数：生成基础捕获脚本（仅捕获、缓冲、flush）
 * - 传入 options：生成带 fallback 上报、设备信息、兼容检查等完整功能的脚本
 *
 * @internal
 */

/**
 * Fallback 相关的脚本配置。
 *
 * 当 Logger 在指定时间内未初始化时，脚本可独立将捕获到的早期错误
 * 发送到指定的 fallback 端点。
 */
export interface EarlyErrorScriptOptions {
  /** 最大缓冲错误数（防止内存溢出），默认 50 */
  maxErrors?: number;

  /** Fallback 上报的目标 URL，不传则不启用 fallback */
  fallbackEndpoint?: string;

  /** Logger 未初始化时的超时等待（ms），默认 30000 */
  fallbackTimeout?: number;

  /** chunk 加载失败时是否自动刷新，默认 true */
  autoRefreshOnChunkError?: boolean;

  /** 是否检查浏览器兼容性（Promise/fetch/Map 等），默认 true */
  checkCompatibility?: boolean;

  /**
   * 发送方式偏好
   *
   * - 'auto'：sendBeacon 优先，失败降级到 XHR（默认）
   * - 'xhr'：只用 XHR（需要自定义 header 或确保 Content-Type 时使用）
   * - 'beacon'：只用 sendBeacon（页面卸载场景更可靠，但不支持自定义 header）
   */
  fallbackTransport?: 'auto' | 'xhr' | 'beacon';

  /**
   * 自定义请求头（仅 XHR 模式生效，sendBeacon 不支持自定义 header）
   *
   * Content-Type 默认为 application/json，可覆盖。
   *
   * WARNING: 值会被 JSON.stringify 序列化到内联脚本，必须是字面量。
   */
  fallbackHeaders?: Record<string, string>;

  /**
   * 自定义 payload 格式化函数
   *
   * 接收早期错误数组和设备元信息，返回要发送的数据：
   * - 返回单个对象 → 一次请求发送（适合批量接口）
   * - 返回数组 → 每个元素分别发一次请求（适合单条接口）
   * - 不提供 → 使用默认格式
   *
   * WARNING: 此函数会被 .toString() 序列化注入到 HTML 内联脚本，
   * 不能引用外部变量、闭包或 ES Module。函数体必须是纯 ES5 语法。
   */
  formatPayload?: (errors: unknown[], meta: unknown) => unknown;
}

/**
 * 获取早期错误捕获脚本内容
 *
 * 该脚本用于在应用框架（React/Vue）挂载前捕获错误：
 * - 全局 JS 错误（包括 SyntaxError）
 * - Promise rejection
 * - 资源加载失败（script/link/img）
 *
 * 特性：
 * - 纯 ES5 语法，兼容所有浏览器
 * - Logger 初始化后自动停止捕获
 * - 通过 __flushEarlyErrors__ 回调移交错误
 * - 可选的 fallback 上报能力（传入 options 启用）
 *
 * @param options - 可选的脚本配置，不传则生成基础版脚本
 */
export function getEarlyErrorCaptureScript(options?: EarlyErrorScriptOptions): string {
  const maxErrors = options?.maxErrors ?? 50;
  const fallbackEndpoint = options?.fallbackEndpoint ?? '';
  const fallbackTimeout = options?.fallbackTimeout ?? 30000;
  const autoRefresh = options?.autoRefreshOnChunkError !== false;
  const checkCompat = options?.checkCompatibility !== false;
  const transport = options?.fallbackTransport ?? 'auto';
  const headers = options?.fallbackHeaders;
  const formatPayload = options?.formatPayload;

  // When headers are provided but transport is 'auto', prefer xhr
  const effectiveTransport = (headers && transport === 'auto') ? 'xhr' : transport;

  return `(function() {
  'use strict';
  try {

  // 幂等 guard（v2.4.0+ Bug F 防御）：
  // micro-frontend 场景下，主应用 + 多个子应用都可能在 build 时注入本脚本。
  // 如果不防御，第二次注入会：
  //   1. 重置 __EARLY_ERRORS__ = [] → 丢失第一份脚本已收集的所有错误
  //   2. 覆盖 __flushEarlyErrors__ → 主 Logger 只能拿到最后一份脚本的 buffer
  //   3. 启动第二个 fallback timer → 第一个 timer 仍然到点开火 → 双轨上报回归
  // 因此：检测到已加载过就直接退出，保留全部既有状态。
  if (window.__EARLY_ERROR_CAPTURE_LOADED__) {
    return;
  }
  // A previous owner may remain after a host clears only the public flags.
  if (typeof window.__stopEarlyErrorCapture__ === 'function') {
    try { window.__stopEarlyErrorCapture__(); } catch (ignored) {}
  }
  window.__EARLY_ERROR_CAPTURE_LOADED__ = true;

  window.__EARLY_ERRORS__ = window.__EARLY_ERRORS__ || [];
  if (typeof window.__LOGGER_INITIALIZED__ !== 'boolean') {
    window.__LOGGER_INITIALIZED__ = false;
  }
  var __FALLBACK_TIMER__ = null;
  var __CHUNK_RELOAD_TIMER__ = null;

  var MAX_ERRORS = ${maxErrors};
  var captureActive = false;
  var pendingFlushes = [];
  var captureStopped = false;

  var stopCapture = function(keepReload) {
    captureStopped = true;
    pendingFlushes = [];
    if (__FALLBACK_TIMER__ !== null) {
      clearTimeout(__FALLBACK_TIMER__);
      __FALLBACK_TIMER__ = null;
    }
    if (!keepReload && __CHUNK_RELOAD_TIMER__ !== null) {
      clearTimeout(__CHUNK_RELOAD_TIMER__);
      __CHUNK_RELOAD_TIMER__ = null;
    }
    try { window.removeEventListener('error', onEarlyError, true); } catch (ignored) {}
    try { window.removeEventListener('unhandledrejection', onEarlyRejection); } catch (ignored) {}
  };
  window.__stopEarlyErrorCapture__ = stopCapture;

  function finishCapture() {
    captureActive = false;
    if (captureStopped) return;
    var callbacks = pendingFlushes;
    pendingFlushes = [];
    for (var i = 0; i < callbacks.length; i++) {
      if (window.__stopEarlyErrorCapture__ !== stopCapture) break;
      try { flushEarlyErrors(callbacks[i]); }
      catch (ignored) { captureFailed(); }
    }
  }

  var deviceInfo = {
    ua: navigator.userAgent,
    lang: navigator.language,
    screen: screen.width + 'x' + screen.height,
    url: location.href,
    time: Date.now()
  };

  var normalizeEvidence = ${errorEvidenceSource};

  function captureFailed() {
    try {
      window.__AEMEATH_EARLY_CAPTURE_FAILURES__ = Math.min(2147483647,
        (window.__AEMEATH_EARLY_CAPTURE_FAILURES__ || 0) + 1);
    } catch (ignored) {}
  }

  function addError(error) {
    if (captureStopped || window.__LOGGER_INITIALIZED__) return;
    if (window.__EARLY_ERRORS__.length >= MAX_ERRORS) return;

    var observationKey;
    try {
      var bridge = Object.getOwnPropertyDescriptor(window, '__AEMEATH_EARLY_OBSERVATION__');
      if (bridge && bridge.value) {
        observationKey = {};
        bridge.value.capture(observationKey);
      }
    } catch (ignored) { observationKey = null; }
    var normalized = normalizeEvidence(error.reason, {
      channel: error.type === 'error' ? 'global' : error.type,
      phase: 'early', message: error.message,
      source: error.filename || error.source, line: error.lineno, column: error.colno
    });
    // Getters may change lifecycle state or the public buffer while reading.
    if (captureStopped || window.__LOGGER_INITIALIZED__) return;
    if (window.__EARLY_ERRORS__.length >= MAX_ERRORS) return;
    var captured = {
      type: error.type,
      message: normalized.value,
      stack: normalized.stack || null,
      error: normalized,
      filename: error.filename,
      lineno: error.lineno,
      colno: error.colno,
      source: error.source,
      // Legacy standalone/IIFE consumers read these resource fields from context.
      tagName: error.tagName,
      src: error.src,
      timestamp: Date.now(),
      device: deviceInfo
    };
    if (observationKey) {
      try { Object.defineProperty(captured, '__aemeathObservationKey', { value: observationKey }); }
      catch (ignored) {}
    }
    if (!captureStopped && !window.__LOGGER_INITIALIZED__ && window.__EARLY_ERRORS__.length < MAX_ERRORS) {
      window.__EARLY_ERRORS__.push(captured);
    }
  }

  function onEarlyError(event) {
    if (captureStopped || captureActive || window.__LOGGER_INITIALIZED__) return;
    captureActive = true;
    try {
    if (captureStopped || window.__LOGGER_INITIALIZED__) return;
    var target = event.target || event.srcElement;

    if (target && target !== window && target.tagName) {
      addError({
        type: 'resource',
        message: 'Resource load failed',
        tagName: target.tagName,
        src: target.src || target.href || '',
        source: target.src || target.href,
        filename: target.src || target.href,
        stack: null
      });
${autoRefresh ? `
      if (target.tagName === 'SCRIPT' && (target.src || '').indexOf('chunk') !== -1) {
        try {
          var hasRefreshed = sessionStorage.getItem('__chunk_refreshed__');
          if (!hasRefreshed) {
            sessionStorage.setItem('__chunk_refreshed__', '1');
            // Bug G 防御：reload 前优先 fallback 上报一次。否则 reload 后整个
            // window.__EARLY_ERRORS__ 被销毁，30s fallback timer 来不及开火，
            // chunk error 永远丢失（即使配了 fallbackEndpoint）。
            // doFallback 走 sendBeacon 路径不阻塞 reload；走 xhr 路径浏览器
            // 也会等待请求至少注册到 network stack 后才执行 reload。
            try { if (typeof doFallback === 'function') doFallback(); } catch (e) {}
            if (window.__stopEarlyErrorCapture__ === stopCapture) {
              __CHUNK_RELOAD_TIMER__ = setTimeout(function() {
                __CHUNK_RELOAD_TIMER__ = null;
                if (window.__stopEarlyErrorCapture__ === stopCapture) location.reload();
              }, 100);
            }
          }
        } catch (e) {}
      }` : ''}
    } else {
      addError({
        type: 'error',
        message: event.message || 'Unknown error',
        filename: event.filename || '',
        lineno: event.lineno || 0,
        colno: event.colno || 0,
        reason: event.error
      });
    }
    } catch (captureFailure) { captureFailed(); }
    finally { finishCapture(); }
  }
  window.addEventListener('error', onEarlyError, true);

  function onEarlyRejection(event) {
    if (captureStopped || captureActive || window.__LOGGER_INITIALIZED__) return;
    captureActive = true;
    try {
    if (captureStopped || window.__LOGGER_INITIALIZED__) return;
    addError({ type: 'unhandledrejection', reason: event.reason });
    } catch (captureFailure) { captureFailed(); }
    finally { finishCapture(); }
  }
  window.addEventListener('unhandledrejection', onEarlyRejection);
${checkCompat ? `
  (function() {
    try {
      var issues = [];
      if (!window.Promise) issues.push('Promise');
      if (!window.fetch) issues.push('fetch');
      if (!Array.prototype.includes) issues.push('Array.includes');
      if (!Object.assign) issues.push('Object.assign');
      if (!window.Map) issues.push('Map');
      if (!window.Set) issues.push('Set');

      if (issues.length > 0) {
        addError({
          type: 'compatibility',
          message: 'Browser compatibility issues: ' + issues.join(', '),
          stack: null
        });
      }
    } catch (e) {}
  })();` : ''}

  // The public buffer can contain accessors. Detach it before reading slots
  // so a nested flush cannot take the same records or clear a new owner's batch.
  var takingErrors = false;
  function takeEarlyErrors(keepReload) {
    var errors = [];
    if (takingErrors) return errors;
    takingErrors = true;
    try {
      window.__LOGGER_INITIALIZED__ = true;
      stopCapture(keepReload);
      if (window.__stopEarlyErrorCapture__ !== stopCapture) return errors;
      var buffer = window.__EARLY_ERRORS__;
      if (window.__stopEarlyErrorCapture__ !== stopCapture) return errors;
      window.__EARLY_ERRORS__ = [];
      if (!Array.isArray(buffer)) return errors;
      // Enumerate actual slots, including non-enumerable getters, rather than
      // iterating an arbitrary sparse length on the page's startup path.
      var keys = Object.getOwnPropertyNames(buffer);
      for (var i = 0; i < keys.length; i++) {
        var key = keys[i];
        if (String(key >>> 0) !== key || key === '4294967295') continue;
        try { errors.push(buffer[key]); } catch (ignored) { captureFailed(); }
      }
    } catch (ignored) { captureFailed(); }
    finally { takingErrors = false; }
    return errors;
  }

  var flushEarlyErrors = function(callback) {
    if (window.__stopEarlyErrorCapture__ !== stopCapture) return;
    if (typeof callback !== 'function') return;
    // A getter can initialize Logger synchronously. Finish the observation
    // before transferring ownership so it is included exactly once.
    if (captureActive) { pendingFlushes.push(callback); return; }
    var errors = takeEarlyErrors(false);
    if (window.__stopEarlyErrorCapture__ !== stopCapture) return;
    try {
      callback(errors);
    } catch (e) {
      try { console.error('[EarlyErrorCapture] Error in flush callback:', e); } catch (ignored) {}
    }
  };
  window.__flushEarlyErrors__ = flushEarlyErrors;
${fallbackEndpoint ? generateFallbackBlock(fallbackEndpoint, fallbackTimeout, effectiveTransport, headers, formatPayload) : ''}
  // __EARLY_ERROR_CAPTURE_LOADED__ 已在脚本顶部 set，无需在末尾重复。
  // 如果走到这里，说明 listeners 都已注册成功，整个脚本初始化通过。

  } catch (__earlyErr__) {
    try {
      if (window.__stopEarlyErrorCapture__ === stopCapture) {
        stopCapture();
        delete window.__stopEarlyErrorCapture__;
        delete window.__EARLY_ERROR_CAPTURE_LOADED__;
        if (window.__flushEarlyErrors__ === flushEarlyErrors) delete window.__flushEarlyErrors__;
      }
    } catch (ignored) {}
    try { console.error('[EarlyErrorCapture] Script init error:', __earlyErr__); } catch (e) {}
  }
})();`.trim();
}

function generateFallbackBlock(
  endpoint: string,
  timeout: number,
  transport: 'auto' | 'xhr' | 'beacon',
  headers?: Record<string, string>,
  formatPayload?: (errors: unknown[], meta: unknown) => unknown,
): string {
  const headersJson = headers ? JSON.stringify(headers) : 'null';

  return `

  var FALLBACK_ENDPOINT = ${JSON.stringify(endpoint)};
  var FALLBACK_TIMEOUT = ${timeout};
  var FALLBACK_TRANSPORT = ${JSON.stringify(transport)};
  var FALLBACK_HEADERS = ${headersJson};
  var formatPayload = ${formatPayload ? formatPayload.toString() : 'null'};

  // sendPayload 接收 maxLostCount 仅用于失败时的告警上界；不再尝试"重新入栈重传"。
  // 旧实现把 errors 写回 __EARLY_ERRORS__ 但 __LOGGER_INITIALIZED__ 已为 true，
  // 没人会再消费 → 等于静默丢失。同时旧实现里 xhr.onerror 引用了 sendPayload 作用域
  // 之外的 errors 变量，触发时直接 ReferenceError，让 fallback 通道彻底崩盘。
  //
  // maxLostCount 是「这次 fallback 周期内 doFallback 处理的 errors 总数上界」，
  // 即使 formatPayload 返回多条 batch 共享同一份 errors，每条 send 失败都用相同的
  // 上界报告。这样既不会少报（误导用户），也明确写明 "up to N" 是上界保守估计。
  function sendPayload(data, maxLostCount) {
    var safeCount = typeof maxLostCount === 'number' && maxLostCount > 0 ? maxLostCount : 0;
    var payloadStr;
    try {
      payloadStr = JSON.stringify(data);
      if (typeof payloadStr !== 'string') throw new Error('Empty JSON payload');
    } catch (e) {
      try { console.warn('[EarlyErrorCapture] Fallback payload cannot be serialized; up to ' + safeCount + ' early errors may be lost.'); } catch (ignored) {}
      return false;
    }

    // R13.4：FALLBACK_TRANSPORT === 'beacon' 强制模式也必须先 detect。
    // 旧实现仅在 'auto' 模式下 detect，'beacon' 强制下直接调用，在不支持 sendBeacon
    // 的环境（极老 Safari / iOS PWA 隐私模式 / 某些被 polyfill 抹除的环境）
    // 会抛 TypeError。虽外层 try/catch 兜住不会崩盘，但 graceful detection
    // 更专业，且可在不支持时立即 fall through 到 xhr（auto 模式）或友好告警。
    var hasBeacon = typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function';
    if (hasBeacon && (FALLBACK_TRANSPORT === 'beacon' || FALLBACK_TRANSPORT === 'auto')) {
      try {
        var blob = new Blob([payloadStr], { type: 'application/json' });
        var sent = navigator.sendBeacon(FALLBACK_ENDPOINT, blob);
        if (sent) return true;
      } catch (e) {}
      if (FALLBACK_TRANSPORT === 'beacon') {
        try { console.warn('[EarlyErrorCapture] Fallback beacon failed; up to ' + safeCount + ' early errors may be lost.'); } catch (e) {}
        return false;
      }
    } else if (FALLBACK_TRANSPORT === 'beacon') {
      // beacon 强制但环境不支持：明确告警，return false（不会 fall through 到 xhr）
      try { console.warn('[EarlyErrorCapture] Fallback beacon unavailable in this environment; up to ' + safeCount + ' early errors may be lost.'); } catch (e) {}
      return false;
    }

    if (FALLBACK_TRANSPORT === 'xhr' || FALLBACK_TRANSPORT === 'auto') {
      try {
        var xhr = new XMLHttpRequest();
        xhr.open('POST', FALLBACK_ENDPOINT, true);
        var hasContentType = false;
        if (FALLBACK_HEADERS) {
          for (var key in FALLBACK_HEADERS) {
            if (Object.prototype.hasOwnProperty.call(FALLBACK_HEADERS, key)) {
              if (key.toLowerCase() === 'content-type') hasContentType = true;
              xhr.setRequestHeader(key, FALLBACK_HEADERS[key]);
            }
          }
        }
        if (!hasContentType) xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.onerror = function() {
          // 不再把 errors 重新写回 __EARLY_ERRORS__：__LOGGER_INITIALIZED__ 已为 true，
          // 早期脚本的 listener 全部 early-return，写回去也没人取，只是制造"重传幻觉"。
          // fallback 通道明确为 best-effort 一次性 send。
          try { console.warn('[EarlyErrorCapture] Fallback XHR failed; up to ' + safeCount + ' early errors may be lost.'); } catch (e) {}
        };
        xhr.send(payloadStr);
        return true;
      } catch (e) {}
    }

    try { console.warn('[EarlyErrorCapture] Fallback transport unavailable; up to ' + safeCount + ' early errors may be lost.'); } catch (e) {}
    return false;
  }

  function doFallback() {
    // Also invoked directly before a chunk reload; cancel the pending timeout.
    if (__FALLBACK_TIMER__ !== null) clearTimeout(__FALLBACK_TIMER__);
    __FALLBACK_TIMER__ = null;

    try {
      if (captureStopped || window.__LOGGER_INITIALIZED__ || !window.__EARLY_ERRORS__.length) return;
    } catch (ignored) { captureFailed(); return; }

    var errors = takeEarlyErrors(true);
    if (!errors.length || window.__stopEarlyErrorCapture__ !== stopCapture) return;
    try { console.warn('[EarlyErrorCapture] Logger not initialized after ' + FALLBACK_TIMEOUT + 'ms, using fallback endpoint'); } catch (ignored) {}

    var maxLost = errors.length;

    try {
      var result;
      if (typeof formatPayload === 'function') {
        try {
          result = formatPayload(errors, deviceInfo);
        } catch (e) {
          try { console.error('[EarlyErrorCapture] formatPayload error, using default format:', e); } catch (ignored) {}
          result = null;
        }
      }

      if (result == null) {
        result = { errors: errors, device: deviceInfo, type: 'early-error-fallback', timestamp: Date.now() };
      }

      if (Array.isArray(result)) {
        // formatPayload 返回数组时无论 1:1 还是 batch 聚合写法，每条 send 失败都报告
        // 整个 fallback 周期的 errors 总数作为上界。这样 batch 聚合写法（典型：
        // [{ batch: errors }]）不会少报丢失数量。
        for (var i = 0; i < result.length; i++) {
          sendPayload(result[i], maxLost);
        }
      } else {
        sendPayload(result, maxLost);
      }
    } catch (e) {
      // 同 sendPayload xhr.onerror 的修复：不再 reassign __EARLY_ERRORS__
      try { console.error('[EarlyErrorCapture] Fallback send error:', e); } catch (ee) {}
    }
  }

  __FALLBACK_TIMER__ = setTimeout(doFallback, FALLBACK_TIMEOUT);`;
}
