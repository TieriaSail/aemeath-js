/**
 * Platform abstraction layer — type definitions
 *
 * All platform-specific behavior is behind the PlatformAdapter interface.
 * Plugins only depend on this interface, never on browser/miniapp APIs directly.
 */

export type PlatformType = 'browser' | 'miniapp' | 'unknown';

export type MiniAppVendor =
  | 'wechat'
  | 'alipay'
  | 'tiktok'
  | 'baidu'
  | 'unknown';

export interface EarlyError {
  /** Normalized snapshot; optional for older injected scripts. */
  error?: import('../types').ErrorInfo;
  type: 'error' | 'resource' | 'unhandledrejection' | 'compatibility';
  message: string;
  stack: string | null;
  filename?: string;
  lineno?: number;
  colno?: number;
  source?: string;
  timestamp: number;
  device: {
    ua: string;
    lang: string;
    screen: string;
    url: string;
    time: number;
  };
}

// Retain the host event type in a browser without requiring DOM declarations
// from a mini program that only uses the platform adapter or diagnostics.
type HostEvent = typeof globalThis extends { Event: { prototype: infer E } } ? E : object;

/**
 * Handler called when a global error is captured.
 * The adapter preserves the host window.onerror return value independently.
 */
export interface GlobalErrorInfo {
  message: string | HostEvent;
  source?: string;
  lineno?: number;
  colno?: number;
  error?: unknown;
}

/**
 * Handler called when an unhandled promise rejection is captured.
 */
export interface UnhandledRejectionInfo {
  reason: unknown;
  /** Runtime identity only; never serialized. */
  promise?: object;
}

/**
 * Unified platform adapter interface.
 *
 * Each platform (browser, miniapp, noop) implements this interface.
 * Plugins consume it without knowing which platform they're running on.
 *
 * Network interception is NOT part of this interface — it lives in the
 * independent `src/instrumentation/` layer, which owns all monkey-patch logic.
 */
export interface PlatformAdapter {
  readonly type: PlatformType;
  readonly vendor?: MiniAppVendor;

  /** Key-value storage (UploadPlugin, SafeGuardPlugin) */
  storage: {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
    removeItem(key: string): void;
    /**
     * 适配器为保持公共 no-throw 契约而吞掉原生异常时，可靠存储层用它取回异常。
     * 每次 storage 操作都会覆盖上一次状态；读取后清空。
     */
    consumeLastError?(): unknown;
  };

  /** Lifecycle hook — called before the app exits (UploadPlugin, SafeGuardPlugin) */
  onBeforeExit(callback: () => void): () => void;

  /** Idle scheduling (SafeGuardPlugin) */
  requestIdle(callback: () => void, timeout?: number): void;

  /** Current route path (RouteMatcher) */
  getCurrentPath(): string;

  /** Error capture (ErrorCapturePlugin) */
  errorCapture: {
    onGlobalError(
      handler: (info: GlobalErrorInfo) => void,
    ): () => void;
    onUnhandledRejection(
      handler: (info: UnhandledRejectionInfo) => void,
    ): () => void;
    onResourceError?(handler: (event: HostEvent) => void): () => void;
  };

  /** Early error capture (EarlyErrorCapturePlugin) */
  earlyCapture: {
    /**
     * 早期错误捕获脚本是否已被注入到当前页面。
     *
     * 用作 `EarlyErrorCapturePlugin` 是否需要装载的判定依据：只要脚本注入了
     * （即 `__flushEarlyErrors__` 已挂载），就必须装插件并 flush 一次，
     * 把 `__LOGGER_INITIALIZED__` 翻为 `true`、清掉 fallback 定时器，
     * 否则会出现"健康加载也走 fallback、错误被双轨上报"的回归。
     *
     * **不要**用 `hasEarlyErrors()`（看 length > 0）来代替这个判定——
     * 那样在大多数无错误的健康路径上插件根本不会被装载。
     */
    isInstalled(): boolean;
    hasEarlyErrors(): boolean;
    flush(callback: (errors: EarlyError[]) => void): void;
  };

  /**
   * The underlying native API object for the platform, if applicable.
   * For miniapps this is the (possibly wrapped) API object used internally by
   * the adapter. Exposed so that the instrumentation layer patches the exact
   * same object the adapter uses, avoiding Alipay wrapper divergence.
   */
  readonly nativeAPI?: { request?: (options: Record<string, unknown>) => unknown };
}
