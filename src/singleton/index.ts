/**
 * AemeathJs 单例模式
 *
 * 设计理念：
 * - 后台只存储数据（不做复杂处理）
 * - 上传完全自定义（用户控制）
 * - 前端负责记录和解析（Source Map 解析在前端）
 */

import { AemeathLogger } from '../core/Logger';
import { ErrorCapturePlugin } from '../plugins/ErrorCapturePlugin';
import type { ErrorCapturePluginOptions } from '../plugins/ErrorCapturePlugin';
import { BrowserApiErrorsPlugin, type BrowserApiErrorsPluginOptions } from '../plugins/BrowserApiErrorsPlugin';
import { EarlyErrorCapturePlugin } from '../plugins/EarlyErrorCapturePlugin';
import {
  UploadPlugin,
  type UploadResult,
  type UploadCallback,
  type UploadDropCallback,
  type UploadBindingOptions,
} from '../plugins/UploadPlugin';
import { installPayloadCodec, readPayloadCodec } from '../plugins/installPayloadCodec';
import type { PayloadCodecPluginOptions } from '../plugins/PayloadCodecPlugin';
import { PayloadSanitizePlugin } from '../plugins/PayloadSanitizePlugin';
import type { PayloadSanitizeOptions } from '../utils/payloadSanitize';
import {
  OfflinePersistencePlugin,
  type OfflinePersistencePluginOptions,
} from '../plugins/OfflinePersistencePlugin';
import { disableLocalPersistence } from '../plugins/offline/LocalPersistence';
import { usesBeforeSend } from '../plugins/offline/QueuePersistence';
import { purgeBrowserOfflinePersistenceStorage as purgeOfflinePersistenceStorage } from '../plugins/offline/BrowserOfflinePersistencePurge';
import { DeduplicationPlugin, type DeduplicationOptions } from '../plugins/DeduplicationPlugin';
import { readDeduplication } from '../plugins/deduplication/policy';
import { SafeGuardPlugin, type SafeGuardMode } from '../plugins/SafeGuardPlugin';
import {
  NetworkPlugin,
  type NetworkLogType,
  type NetworkErrorType,
} from '../plugins/NetworkPlugin';
import type { ResponseBodyCaptureContext } from '../instrumentation/types';
import { BeforeSendPlugin } from '../plugins/BeforeSendPlugin';
import type { BeforeSendHook, LogEntry } from '../types';
import type { PlatformAdapter } from '../platform/types';
import { detectPlatform } from '../platform/detect';
import type { RouteMatchConfig } from '../utils/routeMatcher';

export type { RouteMatchConfig, DeduplicationOptions };

export type ErrorCaptureConfig =
  | boolean
  | ({ enabled?: boolean } & ErrorCapturePluginOptions);

/**
 * 全局 AemeathJs 实例
 */
let globalAemeath: AemeathLogger | null = null;
/** 记住显式退出，避免稍后通过 setUpload / 增量 init 又把持久化装回来 */
let offlinePersistenceEnabled = true;
/** 关闭持久化时保留最近一次有效参数，后续传 true 可原配置恢复。 */
let offlinePersistenceOptions: OfflinePersistencePluginOptions = {};
// Retain an explicit cache policy until setUpload() or incremental init installs Upload.
let uploadCacheOptions: AemeathInitOptions['cache'];

/**
 * AemeathJs 初始化配置
 *
 * @example
 * ```javascript
 * // 基础配置
 * initAemeath({
 *   upload: async (log) => {
 *     const res = await fetch('/api/logs', {
 *       method: 'POST',
 *       body: JSON.stringify(log)
 *     });
 *     return classifyHttpUploadResponse(res.status, res.headers.get('Retry-After'));
 *   }
 * });
 *
 * // 带路由过滤
 * initAemeath({
 *   upload: async (log) => { return { success: true }; },
 *   routeMatch: {
 *     includeRoutes: ['/home', '/product', /^\/user\/.+/],
 *     excludeRoutes: ['/debug']
 *   }
 * });
 * ```
 */
export interface AemeathInitOptions<Limit extends number | false = number> {
  /** Defaults to content merging. Set strategy to logId to preserve independent deliveries. */
  deduplication?: DeduplicationOptions;

  /**
   * 平台适配器
   *
   * 自动检测时无需设置，手动指定时可传入自定义适配器
   * - 浏览器环境自动使用 browserAdapter
   * - 小程序环境自动使用对应厂商适配器
   * - 也可传入 createMiniAppAdapter() 或自定义适配器
   */
  platform?: PlatformAdapter;

  /**
   * 错误捕获配置
   *
   * - `true` / `undefined`：启用（默认）
   * - `false`：禁用
   * - `{ enabled?, ... }`：启用并配置 ErrorCapturePlugin
   *
   * @default true
   */
  errorCapture?: ErrorCaptureConfig;

  /**
   * 浏览器 API 回调增强捕获
   *
   * 通过 monkey-patch 浏览器 API（addEventListener / setTimeout / setInterval /
   * requestAnimationFrame / XMLHttpRequest.send），为回调函数注入 try-catch，
   * 解决 WebView 等跨域环境下 "Script error." 无法获取完整错误信息的问题。
   *
   * - `true` / `undefined`：启用（默认）
   * - `false`：禁用
   * - `object`：启用并自定义选项
   *
   * @default true
   */
  browserApiErrors?: boolean | BrowserApiErrorsPluginOptions;

  /**
   * 全局路由匹配配置
   *
   * 控制在哪些路由下启用所有监控能力（错误捕获、网络监控、性能监控等）。
   * excludeRoutes 优先级高于 includeRoutes。
   *
   * @example
   * ```javascript
   * routeMatch: {
   *   includeRoutes: ['/home', '/about', /^\/product\/.+/],
   *   excludeRoutes: ['/debug']
   * }
   * ```
   */
  routeMatch?: RouteMatchConfig;

  /**
   * 自定义上传函数
   *
   * 完全由你控制如何上传日志到服务器
   *
   * @example
   * ```javascript
   * upload: async (log) => {
   *   try {
   *     const token = getAuthToken();
   *     const response = await fetch('/api/logs', {
   *       method: 'POST',
   *       headers: {
   *         'Authorization': `Bearer ${token}`,
   *         'Content-Type': 'application/json'
   *       },
   *       body: JSON.stringify(log)
   *     });
   *
   *     const data = await response.json();
   *
   *     if (data.code === 200) {
   *       return { success: true };
   *     }
   *     // 服务端回了话 = 链路是通的，这是服务端的问题，消耗重试预算
   *     return { success: false, shouldRetry: true, retryReason: 'server', error: data.message };
   *   } catch (error) {
   *     // fetch 抛异常 = 请求根本没出去。标成 'network' 后不消耗重试预算，
   *     // 队列会暂停等网络恢复，而不是几秒内把日志打光
   *     return { success: false, shouldRetry: true, retryReason: 'network', error: error.message };
   *   }
   * }
   * ```
   *
   * `retryReason` 不填也能跑（默认按服务端失败处理），但填了才能让 SDK
   * 分清"后端挂了"和"用户断网"——这两者需要的处置完全相反。
   */
  upload?: (log: LogEntry) => Promise<UploadResult>;

  /** 投递目标稳定作用域；多租户必须为每个租户使用独立存储 key */
  deliveryScope?: string;

  /**
   * 可选：自定义优先级
   *
   * 返回数字越大，优先级越高
   *
   * @example
   * ```javascript
   * getPriority: (log) => {
   *   if (log.level === 'error') return 10;
   *   if (log.level === 'warn') return 5;
   *   return 1;
   * }
   * ```
   */
  getPriority?: (log: LogEntry) => number;

  /**
   * 队列配置
   *
   * @default { maxSize: 100, uploadInterval: 30000, concurrency: 1, maxRetries: 3 }
   */
  queue?: {
    /** 最大队列大小 @default 100 */
    maxSize?: number;
    /** 上传间隔（毫秒）@default 30000 */
    uploadInterval?: number;
    /** 并发数 @default 1 */
    concurrency?: number;
    /** 最大重试次数 @default 3 */
    maxRetries?: number;
    /**
     * 网络不可用时的策略
     *
     * - `'pause'`（默认）：判定离线时暂停队列，不消耗重试预算、不丢日志
     * - `'legacy'`：v2.4 及更早的行为，仅用于回归对比
     *
     * @default 'pause'
     */
    offlinePolicy?: 'pause' | 'legacy';
    /** 重试退避 @default true（base 1s / max 30s） */
    retryBackoff?: boolean | { baseMs?: number; maxMs?: number };
    /** 连续失败多少次判定为疑似离线 @default 3 */
    suspectedOfflineThreshold?: number;
  };

  /**
   * 本地缓存配置
   *
   * ⚠️ 只解决页面重载导致的队列丢失，**不提供断网续传**（那是 `offlinePersistence`）。
   */
  cache?: {
    /** 是否启用 @default true */
    enabled?: boolean;
    /** 缓存 key @default '__logger_upload_queue__' */
    key?: string;
    /** 有效期（毫秒），从写入缓存时刻算起 @default 172800000 */
    ttl?: number;
  };

  /**
   * 日志被丢弃时的回调
   *
   * 不挂这个回调（也不监听 `upload:drop` 事件）时，生产环境下的丢弃是完全静默的。
   *
   * @example
   * ```javascript
   * onDrop: (log, info) => {
   *   console.warn('log dropped', info.reason, log.logId);
   * }
   * ```
   */
  onDrop?: UploadDropCallback;

  /**
   * 载荷清洗（默认启用）
   *
   * - Data URL / Blob / ArrayBuffer → 简短占位符
   * - 单字段超过上限 → 整条丢弃并 `console.error`
   * - 整包超过上限 → 按字段拆成多条上报，内容不丢
   *
   * `{ maxBytes: false }` 只关闭体积限制。传入 `false` 则关闭整个插件。
   * 关闭后超大日志会原样进入上传队列与本地缓存，可能导致上报失败、
   * 数据库字段截断、存储配额打满 —— 关闭时会输出一次控制台警告。
   *
   * @default true
   */
  payloadSanitize?: boolean | PayloadSanitizeOptions<Limit>;
  /** Opt in to one sealed context per selected log. Requires a matching receiver. */
  payloadCodec?: PayloadCodecPluginOptions | false;

  /**
   * 断网续传（配置 upload 时默认开启）
   *
   * 默认 before-send，在线发送前和断网期间都尝试落盘（IndexedDB，不可用时降级到 localStorage），
   * 网络恢复后自动补传；补传只进上传队列，不会重放业务侧的日志监听。
   *
   * 这是**尽力而为**的持久化：配额打满会淘汰最旧的记录，
   * 进程被杀时最后几笔未落盘的异步写入仍可能丢失。
   *
   * 如不希望日志写入持久存储，可显式传入 `false`。
   *
   * @default true
   * @example
   * ```javascript
   * initAemeath({ upload, offlinePersistence: false }); // opt out of local persistence
   * ```
   */
  offlinePersistence?: boolean | OfflinePersistencePluginOptions;

  /**
   * 是否启用控制台输出
   *
   * @default true
   */
  enableConsole?: boolean;

  /**
   * 环境标识
   *
   * @example 'development' | 'staging' | 'production'
   */
  environment?: string;

  /**
   * 版本号
   *
   * @example '1.0.0'
   */
  release?: string;

  /**
   * 全局上下文信息
   *
   * 这些信息会自动附加到每条日志中
   *
   * 适用于：userId、deviceId、appVersion、ip、platform 等标识信息
   *
   * @example
   * ```javascript
   * {
   *   userId: '12345',
   *   deviceId: 'abc-def-123',
   *   appVersion: '1.0.0',
   *   platform: 'iOS',
   *   ip: '192.168.1.1'
   * }
   * ```
   */
  context?: Record<string, unknown>;

  /**
   * 安全保护配置
   *
   * 提供三种保护模式：
   * - 'standard'（默认）：被拦截的日志直接丢弃，最轻量
   * - 'cautious'：暂存到内存回收站，浏览器空闲时低优先级回放
   * - 'strict'：与 cautious 相同，但回收站持久化到 localStorage
   *
   * @example
   * ```javascript
   * safeGuard: { enabled: true, mode: 'cautious' }
   * ```
   */
  safeGuard?: {
    /** 是否启用安全保护 @default true */
    enabled?: boolean;
    /** 保护模式 @default 'standard' */
    mode?: SafeGuardMode;
    /** 最大错误数（触发熔断）@default 100 */
    maxErrors?: number;
    /** 熔断冷却时间 ms @default 30000 */
    cooldownPeriod?: number;
    /** 每秒最大日志数 @default 100 */
    rateLimit?: number;
    /** 重复日志合并窗口 ms @default 2000 */
    mergeWindow?: number;
    /** 是否启用递归保护 @default true */
    enableRecursionGuard?: boolean;
  };

  /**
   * 错误过滤器
   *
   * 返回 false 可以阻止该错误被捕获和上报
   *
   * @example
   * ```javascript
   * errorFilter: (error) => {
   *   if (error.message?.includes('401') || (error as any).status === 401) {
   *     return false;
   *   }
   *   return true;
   * }
   * ```
   *
   * @deprecated 推荐使用 `errorCapture.errorFilter`；此字段继续作为兼容兜底。
   */
  errorFilter?: (error: Error) => boolean;

  /**
   * 网络请求监控配置
   *
   * 自动捕获所有 fetch 和 XMLHttpRequest 请求
   *
   * @example
   * ```javascript
   * network: {
   *   enabled: true,
   *   logTypes: ['error', 'slow'],
   *   captureRequestBody: true,
   *   captureResponseBody: true,
   *   slowThreshold: 3000,
   * }
   * ```
   */
  network?: {
    /** 是否启用网络监控 @default true */
    enabled?: boolean;
    /**
     * 插件级路由匹配配置
     * 在全局 routeMatch 基础上进一步限定网络监控的路由范围
     */
    routeMatch?: RouteMatchConfig;
    /**
     * 要记录的请求类型
     * - 'success': 成功的请求
     * - 'error': 失败的请求（状态码 >= 400 或网络错误）
     * - 'slow': 慢请求（超过 slowThreshold）
     * @default ['success', 'error', 'slow']
     */
    logTypes?: NetworkLogType[];
    /** 是否记录请求体 @default true */
    captureRequestBody?: boolean;
    /** 是否记录响应体 @default true */
    captureResponseBody?: boolean;
    /**
     * 按响应元数据决定是否捕获 Fetch 响应体。
     * 默认只捕获明确的文本/JSON/XML 类型；二进制、附件、SSE 和无 Content-Type 响应会跳过 body。
     */
    shouldCaptureResponseBody?: (context: ResponseBodyCaptureContext) => boolean;
    /** Fetch 响应体最大保留和解码字节数 @default 10240 */
    maxResponseBodySize?: number;
    /** Fetch 响应体后台捕获最长等待时间（毫秒）@default 2000 */
    responseBodyCaptureTimeout?: number;
    /** 慢请求阈值（毫秒）@default 3000 */
    slowThreshold?: number;
  /**
   * 额外排除的 URL 模式（日志上报接口已自动排除）
   *
   * 注意：SDK 自身的上报请求（`UploadPlugin` 调用 `onUpload` 期间发起的
   * fetch / XHR / wx.request）会**自动跳过**网络监控，不依赖本列表。
   * 这里留给你排除第三方埋点、自己的其它采集端点等。
   */
  excludeUrls?: string[];
    /**
     * 慢请求排除模式 - 匹配的 URL 不会触发慢请求告警
     *
     * 传入自定义数组会**完全替换**默认排除列表
     *
     * @example
     * slowRequestExcludePatterns: ['.mp3', '.wav', '.ogg', '.m4a']
     */
    slowRequestExcludePatterns?: string[];
    /**
     * 监控所有资源的慢请求（包括大文件）
     *
     * 设为 true 时会忽略 slowRequestExcludePatterns，监控所有请求
     *
     * @default false
     */
    monitorAllSlowRequests?: boolean;
    /**
     * 不捕获这些 errorType 的网络错误（捕获层直接跳过）
     *
     * @example
     * ignoreErrorTypes: ['network.offline']
     */
    ignoreErrorTypes?: NetworkErrorType[];
    /**
     * 是否捕获主动取消（AbortController.abort() / xhr.abort()）的请求
     *
     * 路由切换、搜索防抖、缓存命中中止等场景产生的主动取消属于预期行为，
     * 默认不捕获。需要观测时显式设为 true。
     *
     * @default false
     */
    captureAborted?: boolean;
  };

  /**
   * 全链路日志最终拦截钩子（隐私脱敏 / 业务过滤 / 字段补充）
   *
   * 在所有插件 `afterLog` 之后、listener（含 UploadPlugin）之前调用。
   *
   * 用户可以：
   * - **修改字段**：返回新的 `LogEntry`（如脱敏 message / 删除敏感 context）
   * - **完全丢弃**：返回 `null`（该条日志不会被任何 listener 接收，**也不会上报**）
   * - **原样放行**：返回 `entry` 本身、`undefined` 或不返回
   *
   * **fail-safe**：钩子内部异常会被静默吞掉，原 entry 会按未修改状态继续传递。
   *
   * 详细文档参见 docs/{zh,en}/9-before-send.md
   *
   * @example 隐私脱敏
   * ```ts
   * initAemeath({
   *   beforeSend: (entry) => {
   *     if (entry.context?.user) {
   *       return {
   *         ...entry,
   *         context: { ...entry.context, user: { id: entry.context.user.id } },
   *       };
   *     }
   *     return entry;
   *   },
   * });
   * ```
   *
   * @example 丢弃噪音日志
   * ```ts
   * initAemeath({
   *   beforeSend: (entry) =>
   *     entry.tags?.errorCategory === 'noise' ? null : entry,
   * });
   * ```
   */
  beforeSend?: BeforeSendHook;

  /**
   * @deprecated 使用 context 代替
   */
  tags?: Record<string, unknown>;
}

// ==================== 核心 API ====================

/**
 * 初始化 AemeathJs（单例）
 *
 * 只需要调用一次，通常在应用入口
 *
 * @example
 * ```javascript
 * import { initAemeath, getAemeath } from 'aemeath-js';
 *
 * initAemeath({
 *   upload: async (log) => {
 *     const res = await fetch('/api/logs', {
 *       method: 'POST',
 *       body: JSON.stringify(log)
 *     });
 *     return classifyHttpUploadResponse(res.status, res.headers.get('Retry-After'));
 *   }
 * });
 *
 * const logger = getAemeath();
 * logger.info('Hello World');
 * ```
 */
export function initAemeath(options?: AemeathInitOptions<number | false>): AemeathLogger;
export function initAemeath(options?: AemeathInitOptions): AemeathLogger;
export function initAemeath(options: AemeathInitOptions<number | false> = {}): AemeathLogger {
  // A fallback logger can still be configured. Never change the wire format
  // or identity policy underneath an uploader already accepting records.
  const canConfigureDelivery = !globalAemeath?.hasPlugin('upload');
  const payloadCodec = canConfigureDelivery ? readPayloadCodec(options) : undefined;
  const deduplication = canConfigureDelivery ? readDeduplication(options) : undefined;
  const requestedOfflinePersistence = options.offlinePersistence;
  // Keep proposed settings local until initialization succeeds.
  const cache = canConfigureDelivery && options?.cache ? { ...options.cache } : uploadCacheOptions;
  if (globalAemeath) {
    const current = globalAemeath;
    // 兼容场景：用户在 initAemeath 之前先调了 getAemeath()（兜底创建了实例）。
    // 整个 options 不会再被应用（避免重复 use 同名插件 / 改变已被使用的全局状态），
    // 但下面的「可挽救」选项会被增量应用：
    //   - beforeSend：直接 setHook 到现有 BeforeSendPlugin
    //   - upload：兜底实例不会装 UploadPlugin，这里**增量补装**，否则 getAemeath()
    //     兜底路径的早期错误会一直只在 console 可见、无法上传到服务端。
    //     （这也让 EarlyErrorCapturePlugin 提示用户的指引「call initAemeath
    //     ({ upload }) afterwards」真正生效。）
    const honored: string[] = [];
    if (canConfigureDelivery && options?.cache && !options.upload) honored.push('cache');
    if (deduplication && !globalAemeath.hasPlugin('deduplication')) {
      globalAemeath.use(new DeduplicationPlugin(deduplication));
      honored.push('deduplication');
    }
    const installingCodec = payloadCodec && !globalAemeath.hasPlugin('payload-codec');
    if (!installingCodec && options.beforeSend !== undefined) {
      const existing = globalAemeath.getPluginInstance('before-send') as BeforeSendPlugin | undefined;
      if (existing && typeof existing.setHook === 'function') {
        existing.setHook(options.beforeSend);
        honored.push('beforeSend');
      }
    }
    if (installingCodec) {
      if (installPayloadCodec(globalAemeath, options, payloadCodec)) honored.push('beforeSend');
      honored.push('payloadCodec', 'payloadSanitize');
    } else if (!globalAemeath.hasPlugin('payload-codec') && options?.payloadSanitize === false) {
      // getAemeath() 兜底路径会默认装上它，所以"关掉"必须能撤销已装的实例，
      // 否则这个开关对先调过 getAemeath() 的用户永远失效
      if (globalAemeath.uninstall('payload-sanitize')) honored.push('payloadSanitize');
    } else if (options.payloadSanitize && !globalAemeath.hasPlugin('payload-sanitize') && !globalAemeath.hasPlugin('payload-codec')) {
      globalAemeath.use(
        new PayloadSanitizePlugin(
          typeof options.payloadSanitize === 'object' ? options.payloadSanitize : {},
        ),
      );
      honored.push('payloadSanitize');
    }
    if (options.upload && !globalAemeath.hasPlugin('upload')) {
      const localPersistence = requestedOfflinePersistence === undefined
        ? offlinePersistenceEnabled
        : requestedOfflinePersistence !== false;
      globalAemeath.use(
        new UploadPlugin({
          onUpload: options.upload,
          deliveryScope: options.deliveryScope,
          getPriority: options.getPriority,
          queue: options.queue,
          cache,
          localPersistence,
          deferCacheReplay: localPersistence && usesBeforeSend(typeof requestedOfflinePersistence === 'object'
            ? requestedOfflinePersistence : offlinePersistenceOptions),
          onDrop: options.onDrop,
        }),
      );
      // 这几项是随 UploadPlugin 一起生效的，不记进来就会在下面被反过来报成"已忽略"
      honored.push('upload', 'deliveryScope', 'getPriority', 'queue', 'cache', 'onDrop');
    }
    // 持久化随 UploadPlugin 默认开启；显式 false 必须也能撤销已经装上的实例。
    if (requestedOfflinePersistence === false) {
      offlinePersistenceEnabled = false;
      // An uninstall listener can reset the singleton and configure a different store.
      const target = offlinePersistenceOptions;
      disableLocalPersistence(current, cache?.key, () =>
        purgeOfflinePersistenceStorage(current.platform, target),
      );
      honored.push('offlinePersistence');
    } else {
      const alreadyInstalled = globalAemeath.hasPlugin('offline-persistence');
      if (requestedOfflinePersistence !== undefined) {
        if (alreadyInstalled) {
          // 已运行的持久层不做热切库：中途改 dbName/key 会把旧库日志遗弃。
          // `true` 只是对已开启状态的幂等确认；对象配置留给 ignored 告警明示。
          if (requestedOfflinePersistence === true) {
            honored.push('offlinePersistence');
          }
        } else {
          // 先应用本次显式配置，再判断是否安装。否则之前的 false 会挡住
          // 同一次调用里的 true，必须再调一次 init 才能真正重新开启。
          offlinePersistenceEnabled = true;
          if (typeof requestedOfflinePersistence === 'object') {
            offlinePersistenceOptions = { ...requestedOfflinePersistence };
          }
          honored.push('offlinePersistence');
        }
      }
      if (
        offlinePersistenceEnabled &&
        globalAemeath.hasPlugin('upload') &&
        !globalAemeath.hasPlugin('offline-persistence')
      ) {
        globalAemeath.use(
          new OfflinePersistencePlugin(offlinePersistenceOptions),
        );
      }
      if (requestedOfflinePersistence !== undefined) {
        const upload = globalAemeath.getPluginInstance('upload') as UploadPlugin | undefined;
        upload?.setCachePersistenceEnabled(true);
      }
    }
    if (typeof console !== 'undefined' && console.warn) {
      const ignored = Object.keys(options).filter((k) => !honored.includes(k));
      if (ignored.length > 0) {
        const honoredText = honored.length > 0
          ? ` Only the following were honored: ${honored.join(', ')}.`
          : '';
        console.warn(
          '[Aemeath] initAemeath() called after the global instance already exists '
            + '(probably because getAemeath() was used first). The following options '
            + `were ignored: ${ignored.join(', ')}.${honoredText}`,
        );
      }
    }
    if (canConfigureDelivery && globalAemeath === current) uploadCacheOptions = cache;
    return globalAemeath ?? current;
  }

  const initialOfflineOptions = typeof requestedOfflinePersistence === 'object'
    ? { ...requestedOfflinePersistence } : {};

  const context: Record<string, unknown> = {
    ...options.tags,
    ...options.context,
  };

  const platform = options.platform ?? detectPlatform();

  const logger = new AemeathLogger({
    enableConsole: options.enableConsole ?? true,
    context,
    environment: options.environment,
    release: options.release,
    platform,
    routeMatch: options.routeMatch,
  });

  if (payloadCodec) installPayloadCodec(logger, options, payloadCodec);

  // 0. Browser API callback wrapping (must be installed BEFORE ErrorCapturePlugin
  //    so that wrapped callbacks report via try-catch first, and the global
  //    handler can skip duplicates via shouldIgnoreOnError())
  const baeOpt = options.browserApiErrors;
  const baeEnabled = baeOpt === undefined || baeOpt === true || (typeof baeOpt === 'object');
  if (baeEnabled) {
    const baeConfig: BrowserApiErrorsPluginOptions =
      typeof baeOpt === 'object' ? baeOpt : {};
    logger.use(new BrowserApiErrorsPlugin(baeConfig));
  }

  // 1. 错误捕获（默认启用）
  const ecOpt = options.errorCapture;
  const ecEnabled = ecOpt === undefined || ecOpt === true || (typeof ecOpt === 'object' && ecOpt.enabled !== false);
  if (ecEnabled) {
    const { enabled: _enabled, ...pluginOptions } =
      typeof ecOpt === 'object' ? ecOpt : {};
    logger.use(
      new ErrorCapturePlugin({
        ...pluginOptions,
        errorFilter: pluginOptions.errorFilter ?? options.errorFilter,
      }),
    );
  }

  // 2. 安全保护
  if (deduplication) logger.use(new DeduplicationPlugin(deduplication));
  if (options.safeGuard?.enabled !== false) {
    logger.use(
      new SafeGuardPlugin({
        mode: options.safeGuard?.mode,
        maxErrors: options.safeGuard?.maxErrors,
        cooldownPeriod: options.safeGuard?.cooldownPeriod,
        rateLimit: options.safeGuard?.rateLimit,
        mergeWindow: options.safeGuard?.mergeWindow,
        enableRecursionGuard: options.safeGuard?.enableRecursionGuard,
      }),
    );
  }

  // 3. 上传配置
  if (options.upload) {
    const uploadPlugin = new UploadPlugin({
      onUpload: options.upload,
      deliveryScope: options.deliveryScope,
      getPriority: options.getPriority,
      queue: options.queue,
      cache,
      localPersistence: requestedOfflinePersistence !== false,
      deferCacheReplay: requestedOfflinePersistence !== false && usesBeforeSend(initialOfflineOptions),
      onDrop: options.onDrop,
    });
    logger.use(uploadPlugin);

    // 3b. 断网续传（默认开启，可显式关闭；必须在 UploadPlugin 之后安装）
    if (requestedOfflinePersistence !== false) {
      logger.use(
        new OfflinePersistencePlugin(initialOfflineOptions),
      );
    }
  } else if (options.offlinePersistence && typeof console !== 'undefined' && console.warn) {
    console.warn(
      '[Aemeath] `offlinePersistence` was configured without an `upload` callback. '
        + 'The plugin is not installed yet; the option is retained and will be applied if '
        + 'upload is configured later through setUpload() or incremental initAemeath().',
    );
  }

  // 4. 网络请求监控（默认启用）
  if (options.network?.enabled !== false) {
    logger.use(
      new NetworkPlugin({
        logTypes: options.network?.logTypes,
        captureRequestBody: options.network?.captureRequestBody ?? true,
        captureResponseBody: options.network?.captureResponseBody ?? true,
        shouldCaptureResponseBody: options.network?.shouldCaptureResponseBody,
        maxResponseBodySize: options.network?.maxResponseBodySize,
        responseBodyCaptureTimeout: options.network?.responseBodyCaptureTimeout,
        slowThreshold: options.network?.slowThreshold ?? 3000,
        slowRequestExcludePatterns: options.network?.monitorAllSlowRequests
          ? []
          : options.network?.slowRequestExcludePatterns,
        urlFilter: options.network?.excludeUrls?.length
          ? (url) =>
              !options.network!.excludeUrls!.some((pattern) =>
                url.includes(pattern),
              )
          : undefined,
        routeMatch: options.network?.routeMatch,
        ignoreErrorTypes: options.network?.ignoreErrorTypes,
        captureAborted: options.network?.captureAborted,
      }),
    );
  }

  // 5. 载荷清洗（默认启用，位于所有采集插件之后、beforeSend 之前）
  if (!payloadCodec && options.payloadSanitize !== false) {
    logger.use(
      new PayloadSanitizePlugin(
        typeof options.payloadSanitize === 'object' ? options.payloadSanitize : {},
      ),
    );
  } else if (!payloadCodec && typeof console !== 'undefined' && console.warn) {
    console.warn(
      '[Aemeath] `payloadSanitize` is disabled. Data URLs, Blobs and oversized text will be '
        + 'uploaded and cached as-is, which can break your upload endpoint, truncate database '
        + 'columns and exhaust localStorage / IndexedDB quota. You are on your own here.',
    );
  }

  // 6. 全链路最终拦截 / 脱敏（PluginPriority.LATEST，永远在管道末端）
  //    即使用户没传 beforeSend，也注入此插件，以便后续运行时通过
  //    setBeforeSend(...) 动态启用。开销极小（无钩子时直接放行）。
  if (!payloadCodec) logger.use(new BeforeSendPlugin({ beforeSend: options.beforeSend }));

  // install() consumes the HTML buffer synchronously. Publish the configured
  // logger first so hooks can reenter get/init and even reset it safely.
  if (requestedOfflinePersistence === false) {
    disableLocalPersistence(logger, cache?.key, () => purgeOfflinePersistenceStorage(logger.platform));
  }
  offlinePersistenceEnabled = requestedOfflinePersistence !== false;
  offlinePersistenceOptions = initialOfflineOptions;
  uploadCacheOptions = cache;
  globalAemeath = logger;
  // Empty and excluded batches must still stop early listeners and fallback.
  if (platform.earlyCapture.isInstalled()) {
    logger.use(new EarlyErrorCapturePlugin());
  }
  // A hook may have reset and replaced the singleton during handoff.
  return globalAemeath ?? logger;
}

/**
 * 在运行时设置 / 替换 / 清除全链路日志拦截钩子（`beforeSend`）
 *
 * 适用于：
 * - 用户登录后才能拿到完整的脱敏规则
 * - 不同业务页面切换不同的过滤规则
 *
 * 必须在 `initAemeath()` 之后调用。
 *
 * @param hook 钩子函数（传 `null` 清除）
 *
 * @example
 * ```ts
 * setBeforeSend((entry) => ({
 *   ...entry,
 *   message: redact(entry.message),
 * }));
 * ```
 */
export function setBeforeSend(hook: BeforeSendHook | null): void {
  if (!globalAemeath) {
    if (typeof console !== 'undefined' && console.warn) {
      console.warn(
        '[Aemeath] setBeforeSend() was called before any Aemeath instance exists. '
          + 'The hook is dropped. Call initAemeath()/getAemeath() first, '
          + 'or pass `beforeSend` to initAemeath() directly.',
      );
    }
    return;
  }
  const plugin = globalAemeath.getPluginInstance('before-send') as BeforeSendPlugin | undefined;
  if (plugin && typeof plugin.setHook === 'function') {
    plugin.setHook(hook);
  } else if (typeof console !== 'undefined' && console.warn) {
    console.warn(
      '[Aemeath] setBeforeSend() called but BeforeSendPlugin is not installed on the '
        + 'global instance. The hook is ignored. (This typically means the instance was '
        + 'created without the singleton helpers.)',
    );
  }
}

/**
 * 在运行时设置 / 替换 / 暂停 upload 回调
 *
 * 适用于：
 * - upload endpoint / authorization token 必须等到登录后才能拿到
 * - 临时 "暂停上报"（传 `null`，等业务恢复时再传新回调）
 *
 * 行为：
 * - 如果 `initAemeath()` 已经传过 `upload`：替换 UploadPlugin 内部的 onUpload，
 *   保留原有的 queue / getPriority / cache 配置。
 * - 如果 `initAemeath()` 没传 `upload`（即 UploadPlugin 不在）：使用默认 queue
 *   配置**懒装载**一个 UploadPlugin。后续可以通过本函数继续替换 onUpload。
 * - 如果传 `null`：冻结队列与持久副本，不调用旧回调、不消耗重试预算；传入新的
 *   callback 后从原位置恢复。
 * - 只适合更新**同一投递目标**的 token/实现。切换租户或项目时必须先确保
 *   `getDeliveryStatus().totalPending === 0` 后 `resetAemeath()`，并使用独立 cache key、
 *   dbName 与 KV key；否则旧租户日志没有可证明安全的新归属。
 *
 * **与二次 `initAemeath` 的配合**：全局实例已存在时，仅在 `UploadPlugin`
 * **尚未装载**的前提下，`initAemeath({ upload, queue })` 才会增量补装上传。
 * 若你已用本函数做过懒装载，`upload`/`queue` 等二次 init 传入项可能被忽略，
 * 并伴随 `console.warn`；此时应继续使用 `setUpload(...)` / 先 `resetAemeath()`
 * 再完整 init。
 *
 * 必须在 `initAemeath()` 或 `getAemeath()` 之后调用，否则会输出警告并 no-op。
 *
 * @param callback 新的上传回调（传 `null` 暂停上报）
 *
 * @example
 * ```ts
 * // 启动时只装 ErrorCapture / SafeGuard，先不传 upload
 * initAemeath({});
 *
 * // 登录成功后再绑定 upload
 * await login();
 * setUpload(async (log) => {
 *   const res = await fetch(`/api/logs`, {
 *     method: 'POST',
 *     headers: { Authorization: `Bearer ${getToken()}` },
 *     body: JSON.stringify(log),
 *   });
 *   return classifyHttpUploadResponse(res.status, res.headers.get('Retry-After'));
 * });
 *
 * // 退出登录时暂停上报
 * setUpload(null);
 * ```
 */
export function setUpload(
  callback: UploadCallback | null,
  options: UploadBindingOptions = {},
): void {
  if (!globalAemeath) {
    if (typeof console !== 'undefined' && console.warn) {
      console.warn(
        '[Aemeath] setUpload() was called before any Aemeath instance exists. '
          + 'The callback is dropped. Call initAemeath()/getAemeath() first, '
          + 'or pass `upload` to initAemeath() directly.',
      );
    }
    return;
  }
  const existing = globalAemeath.getPluginInstance('upload') as UploadPlugin | undefined;
  if (existing) {
    existing.setOnUpload(callback, options);
    return;
  }
  // 懒装载：callback 为 null 时先把插件置为业务暂停，再安装，避免缓存恢复阶段
  // 短暂调用占位回调并把历史队列误判为成功。
  const upload = new UploadPlugin({
    onUpload: callback ?? (async () => ({ success: false, shouldRetry: true })),
    deliveryScope: options.deliveryScope,
    localPersistence: offlinePersistenceEnabled,
    deferCacheReplay: offlinePersistenceEnabled && usesBeforeSend(offlinePersistenceOptions),
    cache: uploadCacheOptions,
  });
  if (callback === null) upload.setOnUpload(null);
  globalAemeath.use(upload);
  if (offlinePersistenceEnabled) {
    globalAemeath.use(
      new OfflinePersistencePlugin(offlinePersistenceOptions),
    );
  }
}

/**
 * 获取全局 AemeathJs 实例
 *
 * 如果未初始化，返回默认实例（只有错误捕获）
 *
 * @example
 * ```javascript
 * import { getAemeath } from 'aemeath-js';
 *
 * const logger = getAemeath();
 * logger.info('User logged in', { context: { userId: 123 } });
 * logger.error('Payment failed', { error });
 * ```
 */
export function getAemeath(): AemeathLogger {
  if (!globalAemeath) {
    const platform = detectPlatform();
    globalAemeath = new AemeathLogger({ platform });
    globalAemeath.use(new ErrorCapturePlugin());
    // 兜底也要装 BeforeSendPlugin，否则后续 setBeforeSend(...) 会静默无效
    globalAemeath.use(new BeforeSendPlugin());
    // 载荷清洗是"默认启用"的安全网，不能因为用户先调了 getAemeath() 就消失。
    // 这条兜底路径正是早期错误的必经之路，超大载荷在这里同样要被拦住。
    globalAemeath.use(new PayloadSanitizePlugin());
    // 如果构建插件已注入早期脚本，必须装 EarlyErrorCapturePlugin 完成接管，
    // 否则同 v2.2.0-beta.1 early-handoff bug：__LOGGER_INITIALIZED__ 永远不被
    // 翻牌，fallback 定时器到点就开火，造成双轨重复上报。
    //
    // 注意：本兜底路径不装 UploadPlugin，所以早期错误虽然被接管并经过完整 pipeline
    // （ErrorCapturePlugin、BeforeSendPlugin、console），但**不会上传到服务端**。
    // 「接管 + console 可见」严格优于「不接管 + fallback 双轨上报」，所以仍要装。
    // 但需要清晰告知用户：他们应该尽快换成 initAemeath({ upload: ... }) 以获得完整能力。
    if (platform.earlyCapture.isInstalled()) {
      globalAemeath.use(new EarlyErrorCapturePlugin());
      if (typeof console !== 'undefined' && console.warn) {
        console.warn(
          '[Aemeath] getAemeath() created a fallback instance and took over the early-error script, '
            + 'but this fallback path has no UploadPlugin — early errors will appear in the console '
            + 'but will NOT be uploaded to your server. Call initAemeath({ upload: ... }) afterwards '
            + 'to incrementally enable upload (errors captured before that point still won\'t be uploaded).',
        );
      }
    }
  }

  return globalAemeath;
}

/**
 * 检查是否已初始化
 *
 * @example
 * ```javascript
 * import { isAemeathInitialized, initAemeath } from 'aemeath-js';
 *
 * if (!isAemeathInitialized()) {
 *   initAemeath({ upload: ... });
 * }
 * ```
 */
export function isAemeathInitialized(): boolean {
  return globalAemeath !== null;
}

/**
 * 重置全局 AemeathJs
 *
 * 主要用于测试
 *
 * @example
 * ```javascript
 * import { resetAemeath, initAemeath } from 'aemeath-js';
 *
 * afterEach(() => {
 *   resetAemeath();
 * });
 *
 * test('aemeath', () => {
 *   initAemeath({ upload: ... });
 * });
 * ```
 */
export function resetAemeath(): void {
  if (globalAemeath) {
    globalAemeath.destroy?.();
  }
  globalAemeath = null;
  offlinePersistenceEnabled = true;
  uploadCacheOptions = undefined;
  offlinePersistenceOptions = {};
  // R15.2: 清理早期错误脚本注入的 window globals，让 reset 真正彻底。
  // 否则下次 initAemeath() 会受到 __LOGGER_INITIALIZED__ / __EARLY_ERRORS__ /
  // __flushEarlyErrors__ / __EARLY_ERROR_CAPTURE_LOADED__ 残留状态影响：
  //   - __LOGGER_INITIALIZED__=true 残留 → 下次 init 后早期脚本 listener 不再 addError
  //   - __flushEarlyErrors__ 残留 → 下次 init 时 isInstalled() 仍 true 会重复 flush
  //     （flush 第一次已清空 __EARLY_ERRORS__，第二次只是 no-op，但语义上不干净）
  //   - __EARLY_ERROR_CAPTURE_LOADED__ 残留 → micro-frontend 二次注入 guard 不再生效
  // SSR / Node 环境 typeof window === 'undefined' 时跳过，避免 ReferenceError。
  if (typeof window !== 'undefined') {
    try {
      const stopEarlyCapture = (window as { __stopEarlyErrorCapture__?: () => void }).__stopEarlyErrorCapture__;
      try { if (typeof stopEarlyCapture === 'function') stopEarlyCapture(); } catch { /* Best-effort host cleanup. */ }
      delete (window as { __stopEarlyErrorCapture__?: unknown }).__stopEarlyErrorCapture__;
      delete (window as { __EARLY_ERRORS__?: unknown[] }).__EARLY_ERRORS__;
      delete (window as { __flushEarlyErrors__?: unknown }).__flushEarlyErrors__;
      delete (window as { __LOGGER_INITIALIZED__?: boolean }).__LOGGER_INITIALIZED__;
      delete (window as { __EARLY_ERROR_CAPTURE_LOADED__?: boolean }).__EARLY_ERROR_CAPTURE_LOADED__;
    } catch {
      // 某些受限环境（iframe sandbox / Object.freeze(window)）不允许 delete，
      // 忽略错误避免破坏 reset 流程。
    }
  }
}

// ==================== 类型导出 ====================

export type { AemeathInterface as Logger, LogEntry } from '../types';
