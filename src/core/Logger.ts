import { SUBMIT, SUBMITTING, type SubmissionTrace } from './submission';
import { FINALIZER, type FinalizationAttempt, type LogFinalizer } from './finalization';
import { observationMetadata, observationPreparation, capturePreparation, rejectObservation } from './observation';
import type { ObservationInput, ObservationResult } from './observation';
import { claimPlugin, transitionPlugin, releasePlugin, ownershipToken } from './pluginOwnership';
import { ignoreAsyncResult } from '../utils/ignoreAsyncResult';
import { normalizeCapturedError } from '../utils/errorEvidence';
/**
 * AemeathJs 核心（参考 Sentry 设计）
 */

import type {
  LogLevel,
  LogEntry,
  LogOptions,
  ErrorInfo,
  LogContext,
  BeforeLogResult,
  AfterLogResult,
  AemeathPlugin,
  LogListener,
  PluginMetadata,
  EventListeners,
  AemeathInterface,
  AemeathEventMap,
  ContextUpdater,
  ContextValue,
  DeliveryStatus,
} from '../types';
import type { PlatformAdapter } from '../platform/types';
import { CAPTURE_OWNERSHIP } from '../plugins/offline/QueuePersistence';
import type { UploadQueueStatus } from '../plugins/UploadPlugin';
import type { OfflinePersistenceStatus } from '../plugins/OfflinePersistencePlugin';
import { getSdkSplitId } from '../utils/splitIdentity';
import { runWithoutConsoleCapture } from '../utils/consoleCaptureGuard';

/**
 * 一条日志经 afterLog 扇出后最多保留多少条
 *
 * 扇出是相乘的，多个插件各返回 N 条就是 N^k。上界既保护宿主页面（监听器回调、
 * 控制台输出），也保护后端（每条分片都是一次上传）。
 */
const MAX_FANOUT_ENTRIES = 64;

const DELIVERY_EVENT_ALIASES: Readonly<Record<string, string>> = {
  'upload:enqueued': 'delivery:queued',
  'upload:attempt': 'delivery:attempt',
  'upload:retry-scheduled': 'delivery:retry-scheduled',
  'upload:parked': 'delivery:parked',
  'upload:unparked': 'delivery:unparked',
  'upload:success': 'delivery:delivered',
  'upload:drop': 'delivery:dropped',
  'upload:paused': 'delivery:paused',
  'upload:resumed': 'delivery:resumed',
  'upload:offline-unavailable': 'delivery:persistence-unavailable',
};

/**
 * 扇出截断时保持 splitId 分组完整：放不下的整组丢弃，绝不留下残片。
 */
function truncateFanoutPreservingSplits(entries: LogEntry[], max: number): LogEntry[] {
  if (entries.length <= max) return entries;

  // splitId 是全局组身份，不是“相邻元素游程”。插件完全可能交错返回
  // A1/B1/A2/B2；按相邻片段截断会把每一片都误当完整组。先建立原子单元，
  // 同时保留各组第一次出现的相对顺序，再做容量裁剪。
  const units: LogEntry[][] = [];
  const splitUnits = new Map<string, LogEntry[]>();
  for (const entry of entries) {
    const splitId = getSdkSplitId(entry);
    if (splitId === undefined) {
      units.push([entry]);
      continue;
    }
    let unit = splitUnits.get(splitId);
    if (!unit) {
      unit = [];
      splitUnits.set(splitId, unit);
      units.push(unit);
    }
    unit.push(entry);
  }

  const result: LogEntry[] = [];
  for (const unit of units) {
    if (result.length + unit.length > max) {
      // 单组本身就超过上限：整组放行，避免"本意是拆分保留"却静默丢光。
      // 多组场景下放不下的后续组整组丢弃，绝不留下残片。
      if (result.length === 0) {
        return unit;
      }
      break;
    }
    result.push(...unit);
  }
  return result;
}

import { detectPlatform } from '../platform/detect';
import { LogLevel as LogLevelEnum, ErrorCategory } from '../types';
import { RouteMatcher, type RouteMatchConfig } from '../utils/routeMatcher';
import { generateId } from '../utils/generateId';

interface AemeathOptions {
  /** 是否启用控制台输出 @default true */
  enableConsole?: boolean;
  context?: LogContext;
  environment?: string;
  release?: string;
  /** 是否启用调试模式（输出 AemeathJs 内部日志） */
  debug?: boolean;
  /** 平台适配器（不传则自动检测） */
  platform?: PlatformAdapter;
  /** 全局路由匹配配置（对所有插件生效） */
  routeMatch?: RouteMatchConfig;
}

export class AemeathLogger implements AemeathInterface {
  private readonly plugins: Map<string, PluginMetadata> = new Map();
  private readonly installingPluginNames = new Set<string>();
  private readonly eventListeners: EventListeners = new Map();
  private readonly logListeners: Set<LogListener> = new Set();
  /** @internal Optional terminal boundary installed by a plugin. */
  [FINALIZER]?: LogFinalizer;
  private readonly pluginInstances: AemeathPlugin[] = [];
  private pipelineRevision = 0;
  private [SUBMITTING]?: boolean;
  private enableConsole: boolean;
  private destroyed = false;
  private staticContext: LogContext = {};
  private readonly dynamicContext: Map<string, ContextUpdater> = new Map();
  /** 已经警告过的异步 dynamic-context key（避免每条日志都刷屏） */
  private readonly asyncContextWarned: Set<string> = new Set();
  private fanoutWarned = false;
  private readonly environment?: string;
  private readonly release?: string;
  private readonly debugEnabled: boolean;

  public readonly platform: PlatformAdapter;

  public readonly extensions: Record<string, unknown> = {};

  private readonly _routeMatcher: RouteMatcher;

  /** Global route matcher shared by all plugins */
  get routeMatcher(): RouteMatcher {
    return this._routeMatcher;
  }

  constructor(options?: AemeathOptions) {
    this.enableConsole = options?.enableConsole ?? true;
    this.environment = options?.environment;
    this.release = options?.release;
    this.debugEnabled = options?.debug ?? false;
    this.platform = options?.platform ?? detectPlatform();
    this._routeMatcher = new RouteMatcher({
      config: options?.routeMatch,
      debug: options?.debug,
      debugPrefix: '[Aemeath:Global]',
    });
    if (options?.context) {
      this.setContext(options.context);
    }
  }

  /** 内部调试日志 */
  private debugLog(...args: unknown[]): void {
    if (this.debugEnabled) {
      this.withConsoleOutput(console => console.log('[Aemeath]', ...args));
    }
  }

  /** 内部警告日志 */
  private debugWarn(...args: unknown[]): void {
    if (this.debugEnabled) {
      this.withConsoleOutput(console => console.warn('[Aemeath]', ...args));
    }
  }

  // ==================== 核心方法 ====================

  /**
   * 核心日志记录方法（统一入口）
   *
   * 注意：level 只影响控制台输出，不影响 listener（如上传插件）
   * 手动调用 logger.info/warn/error 始终会触发 listener
   */
  private log(
    level: LogLevel,
    message: string,
    options: LogOptions = {},
    observation?: ObservationInput,
    submission?: SubmissionTrace,
  ): LogEntry[] | void {
    if (this.destroyed) return;

    // A hook can synchronously issue a separate ordinary log or submission.
    // Shadow only when switching between the two modes, including on throw.
    const previous = this[SUBMITTING];
    if (!!previous === !!submission) return this.runPipeline(level, message, options, observation, submission);
    this[SUBMITTING] = !!submission;
    try { return this.runPipeline(level, message, options, observation, submission); }
    finally { this[SUBMITTING] = previous; }
  }

  private runPipeline(
    level: LogLevel, message: string, options: LogOptions, observation?: ObservationInput, submission?: SubmissionTrace,
  ): LogEntry[] | void {
    const finalizer = this[FINALIZER];
    if (!finalizer) return this.processLog(level, message, options, observation, submission);
    const attempt: FinalizationAttempt = { level, stage: 'configuration' };
    const parent = finalizer.current;
    try {
      finalizer.current = attempt;
      if (!finalizer.ready()) throw new Error('Finalizer unavailable');
      attempt.stage = 'pipeline';
      return this.processLog(level, message, options, observation, submission, finalizer, attempt);
    } catch {
      rejectObservation();
      try { finalizer.failed(attempt); } catch { /* diagnostics cannot restore plaintext */ }
      return;
    } finally {
      finalizer.current = parent;
    }
  }

  private processLog(
    level: LogLevel, message: string, options: LogOptions, observation?: ObservationInput,
    submission?: SubmissionTrace, finalizer?: LogFinalizer, attempt?: FinalizationAttempt,
  ): LogEntry[] | void {
    // A reentrant uninstall must not skip the sanitizer or a redaction hook.
    const revision = this.pipelineRevision;
    const pipeline = finalizer || submission ? this.pluginInstances.slice() : this.pluginInstances;
    // Phase 1: beforeLog 管道 — 遍历插件，允许拦截或修改参数
    let currentLevel = level;
    let currentMessage = message;
    let currentOptions = options;

    for (const plugin of pipeline) {
      if (!plugin.beforeLog) continue;
      try {
        const result: BeforeLogResult = plugin.beforeLog(
          currentLevel,
          currentMessage,
          currentOptions,
        );
        if ((observation || finalizer || submission) && ignoreAsyncResult(result)) throw new Error('Asynchronous log hook');
        if (result === false) {
          if (submission) submission.filteredBy = plugin.name;
          return;
        }
        if (
          result && typeof result === 'object' &&
          'level' in result && 'message' in result && 'options' in result
        ) {
          currentLevel = result.level;
          currentMessage = result.message;
          currentOptions = result.options;
        }
      } catch (err) {
        if (finalizer || submission) throw err;
        if (observation) { rejectObservation(); return; }
        this.debugWarn(`Plugin "${plugin.name}" beforeLog error:`, err);
      }
    }

    // Phase 2: 构建 LogEntry
    const timestamp = observation?.timestamp ?? Date.now();

    let context = observation ? {} : this.buildContext({ level: currentLevel, message: currentMessage, timestamp });
    if (currentOptions.context) {
      context = { ...context, ...currentOptions.context };
    }

    let entry = this.createLogEntry(
      currentLevel,
      currentMessage,
      timestamp,
      currentOptions,
      context,
    );

    if (observation) {
      entry.logId = observation.logId;
      delete entry.release;
      delete entry.environment;
      if (observation.release !== undefined) entry.release = observation.release;
      if (observation.environment !== undefined) entry.environment = observation.environment;
    }

    if (submission) submission.originalId = entry.logId;
    if (attempt) {
      attempt.logId = entry.logId;
      attempt.timestamp = entry.timestamp;
    }

    // Phase 3: afterLog 管道 — 遍历插件，允许修改、拦截或扇出 entry
    //
    // 绝大多数情况下 entries 始终只有一条；返回数组的插件（如 PayloadSanitizePlugin
    // 把超限日志按字段拆成多条）会让后续插件对每个分片各执行一次。
    let entries: LogEntry[] = [entry];

    for (const plugin of pipeline) {
      if (!plugin.afterLog) continue;

      const next: LogEntry[] = [];
      // 本轮被拦掉的分片所属的分组
      let suppressedSplitIds: Set<string> | null = null;
      for (const current of entries) {
        // A callback result is not committed until its fields/iterator finish reading.
        // Roll back only this input if inspection fails after producing partial output.
        const nextStart = next.length;
        let explicitlyFiltered = false;
        try {
          const result: AfterLogResult = plugin.afterLog(current);
          // A single-record finalizer has no partial recovery or fan-out semantics.
          if (finalizer) {
            if (result === false || (Array.isArray(result) && result.length === 0)) {
              if (submission) submission.filteredBy = plugin.name;
              return;
            }
            if (Array.isArray(result) && result.length !== 1) throw new Error('Unexpected fan-out');
            const value = Array.isArray(result) ? result[0] : result === undefined ? current : result;
            if (ignoreAsyncResult(value) || !this.isValidEntry(value)) throw new Error('Expected one valid log');
            next.push(value);
            continue;
          }
          if (submission && ignoreAsyncResult(result)) throw new Error('Asynchronous log hook');
          if (observation && ignoreAsyncResult(result)) { rejectObservation(); return; }
          if (result === false || (Array.isArray(result) && result.length === 0)) {
            explicitlyFiltered = true;
            if (submission) submission.filteredBy = plugin.name;
            // false 和空数组都表示拦截；若为分片，整组一起拦截。
            //
            // 用户写 beforeSend 时想的是"这条日志不要发"，可拆分之后钩子是按分片
            // 逐个调用的：只拦住带敏感字段的那一片，另外两片照发不误，
            // 既漏了数据又在后端留下拼不回来的碎片。
            const splitId = getSdkSplitId(current);
            if (splitId !== undefined) {
              (suppressedSplitIds ??= new Set()).add(splitId);
            }
            continue;
          }

          if (Array.isArray(result)) {
            let kept = 0;
            for (const item of result) {
              if (submission && ignoreAsyncResult(item)) throw new Error('Asynchronous log item');
              if (observation && ignoreAsyncResult(item)) { rejectObservation(); continue; }
              if (this.isValidEntry(item)) {
                next.push(item);
                kept++;
              } else {
                if (submission) throw new Error('Invalid submission entry');
                if (observation) rejectObservation();
                this.warnInvalidAfterLog(plugin.name);
              }
            }
            // 插件想拆分却拆出了一堆坏数据：保住原件，别让日志凭空消失。
            // （返回空数组是明确的"丢弃"意图，不在此列。）
            if (kept === 0 && result.length > 0) next.push(current);
            continue;
          }

          if (result && typeof result === 'object') {
            if (this.isValidEntry(result)) {
              next.push(result);
            } else {
              if (submission) throw new Error('Invalid submission entry');
              if (observation) rejectObservation();
              this.warnInvalidAfterLog(plugin.name);
              next.push(current);
            }
            continue;
          }

          next.push(current);
        } catch (err) {
          if (finalizer || submission) throw err;
          if (observation) { rejectObservation(); return; }
          this.debugWarn(`Plugin "${plugin.name}" afterLog error:`, err);
          // Filtering has already been requested. If its group cannot be identified,
          // stop this log rather than restoring it or emitting an uncertain partial group.
          if (explicitlyFiltered) return;
          next.length = nextStart;
          next.push(current);
        }
      }

      entries = next;

      // 分组里只要有一片被拦下，整组都不发：半组分片对后端毫无意义，
      // 而且用户的本意本来就是"这条日志不要发"
      if (suppressedSplitIds) {
        const kept = entries.filter(
          (it) => !suppressedSplitIds.has(getSdkSplitId(it) ?? ''),
        );
        if (kept.length !== entries.length) {
          this.debugWarn(
            `Plugin "${plugin.name}" suppressed part of a split log; dropping the remaining ${entries.length - kept.length} chunk(s) so the backend never sees an unassemblable fragment.`,
          );
        }
        entries = kept;
      }

      if (entries.length === 0 || submission?.filteredBy !== undefined) return;

      // 扇出是会**相乘**的：每个插件都返回 N 条，k 个插件就是 N^k。
      // 一次 logger.error() 变成几百条日志意味着几百次监听器回调、几百个
      // 上传请求，足以把宿主页面和后端一起拖垮。超限就截断并告警。
      // 截断必须保完整 splitId 组，否则后端会收到拼不回来的残片。
      if (entries.length > MAX_FANOUT_ENTRIES) {
        if (submission) return;
        if (observation) { rejectObservation(); return; }
        const kept = truncateFanoutPreservingSplits(entries, MAX_FANOUT_ENTRIES);
        this.warnFanoutCapped(plugin.name, entries.length, kept.length);
        entries = kept;
      }
    }

    if (finalizer && attempt) {
      if (entries.length !== 1 || this[FINALIZER] !== finalizer || !finalizer.ready()) throw new Error('Pipeline changed');
      attempt.stage = 'encoding';
      const result = finalizer.transform(entries[0]!, attempt);
      if (this.destroyed || this[FINALIZER] !== finalizer || !finalizer.ready() || !this.isValidEntry(result)) throw new Error('Invalid finalization');
      entries = [result];
    }
    if (observation) return this.destroyed ? undefined : entries;

    // Uninstalling a plugin can clear its hook even in our pipeline snapshot.
    // Reject the call if a previously required redactor may have been skipped.
    if (submission && (this.destroyed || revision !== this.pipelineRevision || !submission.prepare(entries))) return;
    const listenerSnapshot = Array.from(this.logListeners);

    for (const finalEntry of entries) {
      // Phase 4: 输出到控制台
      if (this.enableConsole) {
        this.outputToConsole(finalEntry);
      }

      // Phase 5: 通知监听器（不受 level 过滤，始终触发）
      for (const listener of listenerSnapshot) {
        try {
          listener(finalEntry);
        } catch (err) {
          this.debugWarn('Listener error:', err);
        }
      }
    }
  }

  /** @internal Route one opted-in call through the normal synchronous pipeline. */
  public [SUBMIT](owner: AemeathPlugin, trace: SubmissionTrace, level: LogLevel, message: string, options?: LogOptions): void {
    if (this.destroyed || !this.pluginInstances.includes(owner) || !ownershipToken(owner, this)) return;
    this.log(level, message, options, undefined, trace);
  }

  /** @internal Original-page identity without evaluating application context. */
  public [observationMetadata](owner: AemeathPlugin): { release?: string; environment?: string } | null {
    return this.destroyed || !this.pluginInstances.includes(owner) || !ownershipToken(owner, this) ? null : { release: this.release, environment: this.environment };
  }

  /** @internal Prepare only; the caller must durably commit before publication. */
  public [observationPreparation](owner: AemeathPlugin, input: ObservationInput): ObservationResult {
    if (this.destroyed || !this.pluginInstances.includes(owner) || !ownershipToken(owner, this)) return { state: 'unavailable' };
    return capturePreparation(() => this.log(input.level, input.message, input.options, input));
  }

  private isValidEntry(value: unknown): value is LogEntry {
    const candidate = value as LogEntry | null;
    return (
      candidate != null &&
      typeof candidate === 'object' &&
      typeof candidate.logId === 'string' &&
      typeof candidate.level === 'string'
    );
  }

  private warnFanoutCapped(pluginName: string, produced: number, kept: number): void {
    if (this.fanoutWarned) return;
    this.fanoutWarned = true;
    this.withConsoleOutput(console => {
      console.warn(
        `[Aemeath] afterLog fan-out from plugin "${pluginName}" produced ${produced} entries `
          + `for a single log; kept ${kept} (cap ${MAX_FANOUT_ENTRIES}, split groups kept intact). `
          + 'This usually means a payload is far above the size budget. (This warning is shown once.)',
      );
    });
  }

  private warnInvalidAfterLog(pluginName: string): void {
    // 与 beforeSend 非法返回值一致：始终 warn，避免生产环境静默坏数据
    this.withConsoleOutput(console => {
      console.warn(
        `[Aemeath] Plugin "${pluginName}" afterLog returned an object without valid logId & level; `
          + 'ignored. Return false to drop the log, void/undefined to keep the previous entry.',
      );
    });
  }

  /**
   * 构建日志条目（统一数据结构）
   */
  private createLogEntry(
    level: LogLevel,
    message: string,
    timestamp: number,
    options: LogOptions,
    context: LogContext,
  ): LogEntry {
    const entry: LogEntry = {
      logId: generateId(),
      level,
      message,
      timestamp,
    };

    // 自动注入 environment 和 release（到 log 根级别，不是 context）
    if (this.environment) {
      entry.environment = this.environment;
    }
    if (this.release) {
      entry.release = this.release;
    }

    // 处理错误
    if (options.error) {
      const errorInfo = this.normalizeError(options.error);
      entry.error = errorInfo;

      // 自动识别错误类别（如果未提供）
      if (!options.tags?.errorCategory) {
        const category = this.identifyErrorCategory(errorInfo);
        entry.tags = {
          ...options.tags,
          errorCategory: category,
        };
      } else {
        entry.tags = options.tags;
      }
    } else if (options.tags) {
      entry.tags = options.tags;
    }

    // 添加上下文
    if (Object.keys(context).length > 0) {
      entry.context = context;
    }

    return entry;
  }

  /**
   * 标准化错误对象为 ErrorInfo
   */
  private normalizeError(error: Error | ErrorInfo): ErrorInfo {
    return normalizeCapturedError(error);
  }

  /**
   * 自动识别错误类别
   */
  private identifyErrorCategory(errorInfo: ErrorInfo): ErrorCategory {
    // A generic object reason can come from synchronous hooks too. Prefer
    // explicit capture provenance to legacy reason/location heuristics.
    if (errorInfo.evidence?.schemaVersion === 1) {
      if (errorInfo.evidence.capturePhase === 'early') return ErrorCategory.EARLY;
      switch (errorInfo.evidence.captureChannel) {
        case 'global': return ErrorCategory.GLOBAL;
        case 'unhandledrejection': return ErrorCategory.PROMISE;
        case 'resource': return ErrorCategory.RESOURCE;
        case 'wrapped':
        case 'console': return ErrorCategory.MANUAL;
      }
    }
    // Manual/unknown channels and older shapes retain their existing rules.
    // 早期错误
    if (errorInfo.earlyError === true) {
      return ErrorCategory.EARLY;
    }

    // 全局错误：优先通过 type 字段判断（ErrorCapturePlugin 显式设置）
    // 或者通过 source/lineno 判断（兼容旧逻辑）
    if (
      errorInfo.type === 'global' ||
      (errorInfo.source && typeof errorInfo.lineno === 'number')
    ) {
      return ErrorCategory.GLOBAL;
    }

    // Promise rejection
    if (
      errorInfo.type === 'unhandledrejection' ||
      errorInfo.reason !== undefined
    ) {
      return ErrorCategory.PROMISE;
    }

    // 资源错误
    if (errorInfo.tagName && errorInfo.src) {
      return ErrorCategory.RESOURCE;
    }

    // 默认：业务手动错误
    return ErrorCategory.MANUAL;
  }

  /**
   * 构建完整上下文（合并静态 + 动态）
   */
  private buildContext(partialEntry: Partial<LogEntry>): LogContext {
    let context: LogContext = { ...this.staticContext };

    // 计算动态上下文
    if (this.dynamicContext.size > 0) {
      this.dynamicContext.forEach((updater, key) => {
        try {
          const result = updater(context, partialEntry);
          if (result && typeof result === 'object') {
            // 拒绝异步 updater：thenable 会作为对象被 spread 进去，污染 context
            if (ignoreAsyncResult(result)) {
              if (!this.asyncContextWarned.has(key)) {
                this.asyncContextWarned.add(key);
                this.withConsoleOutput(console => console.warn(
                  `[Aemeath] Dynamic context updater "${key}" returned a Promise / thenable; `
                    + 'updaters must be synchronous. The async result was ignored. '
                    + '(This warning is shown once per key.)',
                ));
              }
            } else {
              context = { ...context, ...result };
            }
          }
        } catch (err) {
          this.debugWarn(`Dynamic context "${key}" error:`, err);
        }
      });
    }

    return context;
  }

  /** Console output is best-effort; host bridges must never interrupt delivery or cleanup. */
  private withConsoleOutput(output: (host: Console) => void): void {
    runWithoutConsoleCapture(() => {
      try {
        if (typeof console !== 'undefined') output(console);
      } catch {
        // Do not report a console failure through that same console.
      }
    });
  }

  private outputToConsole(entry: LogEntry): void {
    this.withConsoleOutput(console => {
      const timestamp = new Date(entry.timestamp).toISOString();
      const prefix = `[${timestamp}] [${entry.level.toUpperCase()}]`;
      const method = ({
        [LogLevelEnum.DEBUG]: 'debug',
        [LogLevelEnum.INFO]: 'info',
        [LogLevelEnum.TRACK]: 'info',
        [LogLevelEnum.WARN]: 'warn',
        [LogLevelEnum.ERROR]: 'error',
      } as const)[entry.level];
      // Read only the selected method: an unrelated host getter can itself throw.
      const consoleMethod = console[method] ?? console.log;
      consoleMethod.call(console, prefix, entry.message);
      if (entry.error) {
        consoleMethod.call(console, 'Error:', entry.error);
      }
      if (entry.tags) {
        consoleMethod.call(console, 'Tags:', entry.tags);
      }
    });
  }

  // ==================== 公开 API ====================

  public debug(message: string, options?: LogOptions): void {
    this.log(LogLevelEnum.DEBUG, message, options);
  }

  public info(message: string, options?: LogOptions): void {
    this.log(LogLevelEnum.INFO, message, options);
  }

  public track(message: string, options?: LogOptions): void {
    this.log(LogLevelEnum.TRACK, message, options);
  }

  public warn(message: string, options?: LogOptions): void {
    this.log(LogLevelEnum.WARN, message, options);
  }

  public error(message: string, options?: LogOptions): void {
    this.log(LogLevelEnum.ERROR, message, options);
  }

  // ==================== 事件系统 ====================

  public on<K extends keyof AemeathEventMap>(
    event: K,
    listener: (payload: AemeathEventMap[K]) => void,
  ): void;
  public on(event: string, listener: (...args: unknown[]) => void): void;
  public on(event: string, listener: (...args: never[]) => void): void {
    if (event === 'log') {
      this.logListeners.add(listener as LogListener);
      return;
    }
    if (!this.eventListeners.has(event)) {
      this.eventListeners.set(event, new Set());
    }
    this.eventListeners.get(event)!.add(listener as (...args: unknown[]) => void);
  }

  public off<K extends keyof AemeathEventMap>(
    event: K,
    listener: (payload: AemeathEventMap[K]) => void,
  ): void;
  public off(event: string, listener: (...args: unknown[]) => void): void;
  public off(event: string, listener: (...args: never[]) => void): void {
    if (event === 'log') {
      this.logListeners.delete(listener as LogListener);
      return;
    }
    const listeners = this.eventListeners.get(event);
    if (listeners) {
      listeners.delete(listener as (...args: unknown[]) => void);
      if (listeners.size === 0) {
        this.eventListeners.delete(event);
      }
    }
  }

  public emit<K extends keyof AemeathEventMap>(event: K, payload: AemeathEventMap[K]): void;
  public emit(event: string, ...args: unknown[]): void;
  public emit(event: string, ...args: unknown[]): void {
    const dispatch = (target: string): void => {
      const listeners = this.eventListeners.get(target);
      if (!listeners) return;
      for (const listener of Array.from(listeners)) {
        try {
          listener(...args);
        } catch (err) {
          this.debugWarn(`Error in event listener for "${target}":`, err);
        }
      }
    };

    dispatch(event);
    const alias = DELIVERY_EVENT_ALIASES[event];
    if (alias) {
      dispatch(alias);
      this.notifyDeliveryStatus();
    }
  }

  // ==================== 插件系统 ====================

  public use(plugin: AemeathPlugin, options?: unknown): this {
    // Destroy is terminal: teardown callbacks cannot create untracked resources.
    if (this.destroyed) return this;
    const name = plugin.name;
    if (this.plugins.has(name) || this.installingPluginNames.has(name)) {
      this.debugWarn(`Plugin "${plugin.name}" is already installed`);
      return this;
    }

    this.installingPluginNames.add(name);
    try { return this.installPlugin(plugin, options, name); }
    finally { this.installingPluginNames.delete(name); }
  }

  private installPlugin(plugin: AemeathPlugin, options: unknown, reservedName: string): this {
    if (plugin.dependencies) {
      for (const dep of plugin.dependencies) {
        if (!this.plugins.has(dep)) {
          throw new Error(`[Aemeath] Plugin "${plugin.name}" requires "${dep}"`);
        }
      }
    }

    const ownership = claimPlugin(plugin, this);
    if (!ownership) return this;
    let registered = false;
    try {
      plugin.install(this, options);
      if (this.destroyed) return this;
      const priority = plugin.priority ?? 0;
      let insertAt = this.pluginInstances.length;
      for (let i = this.pluginInstances.length - 1; i >= 0; i--) {
        const existing = this.pluginInstances[i]!.priority ?? 0;
        if (existing <= priority) {
          insertAt = i + 1;
          break;
        }
        insertAt = i;
      }
      // Finish external property reads before committing either registry.
      const metadata: PluginMetadata = {
        name: plugin.name,
        version: plugin.version,
        priority,
        enabled: true,
        installedAt: Date.now(),
        options,
      };
      if (this.destroyed) return this;
      this.pluginInstances.splice(insertAt, 0, plugin);
      this.plugins.set(metadata.name, metadata);
      this.pipelineRevision++;
      registered = true;
      transitionPlugin(plugin, this, 'active', ownership);
      // Installation callbacks may now uninstall and replace this registration.
      this.installingPluginNames.delete(reservedName);
      this.debugLog(`Plugin "${plugin.name}" installed (priority=${priority})`);
      // 与 plugin:uninstall 对称：OfflinePersistence 靠它在 Upload 被单独 remount
      // 后重新唤醒盘上补传（upload:resumed 不会在 install 时发出）。
      this.emit('plugin:install', plugin.name);
      if (plugin.name === 'upload' || plugin.name === 'offline-persistence') {
        this.notifyDeliveryStatus();
      }
    } catch (err) {
      this.debugWarn(`Failed to install plugin "${plugin.name}":`, err);
      return this;
    } finally {
      // destroy() cannot see an installation that has not been registered yet.
      // Clean its resources even when install throws after destroying the host.
      if (!registered) {
        transitionPlugin(plugin, this, 'uninstalling', ownership);
        try {
          plugin.uninstall?.(this);
        } catch (err) {
          this.debugWarn(`Failed to clean interrupted plugin "${plugin.name}":`, err);
        } finally {
          releasePlugin(plugin, this, ownership);
        }
      }
    }

    return this;
  }

  public hasPlugin(name: string): boolean {
    return this.plugins.has(name);
  }

  public getPluginInstance(name: string): AemeathPlugin | undefined {
    return this.pluginInstances.find((p) => p.name === name);
  }

  /**
   * 聚合 UploadPlugin 与 OfflinePersistencePlugin 的统一只读状态。
   *
   * 两个插件仍各自拥有调度与持久化职责；这里只建立按稳定 `logId` 去重的观测视图。
   */
  public getDeliveryStatus(): DeliveryStatus {
    const uploadPlugin = this.getPluginInstance('upload') as
      | (AemeathPlugin & { getQueueStatus?: () => UploadQueueStatus })
      | undefined;
    const offlinePlugin = this.getPluginInstance('offline-persistence') as
      | (AemeathPlugin & { getStatus?: () => OfflinePersistenceStatus })
      | undefined;
    let upload: Partial<UploadQueueStatus> | undefined;
    let offline: Partial<OfflinePersistenceStatus> | undefined;
    try {
      upload = uploadPlugin?.getQueueStatus?.();
    } catch (err) {
      // 状态观测不得反向拖垮日志主链路。同名第三方插件如果提供了
      // 不完整的状态实现，本次快照降级为空状态并仅在 debug 下告警。
      this.debugWarn('Upload delivery status provider failed:', err);
    }
    try {
      offline = offlinePlugin?.getStatus?.();
    } catch (err) {
      this.debugWarn('Offline delivery status provider failed:', err);
    }
    const count = (value: unknown): number =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
    const stats = (value: unknown): { total: number; byReason: Record<string, number> } => {
      if (!value || typeof value !== 'object') return { total: 0, byReason: {} };
      const raw = value as { total?: unknown; byReason?: unknown };
      const byReason: Record<string, number> = {};
      if (raw.byReason && typeof raw.byReason === 'object') {
        for (const [reason, n] of Object.entries(raw.byReason)) {
          if (typeof n === 'number' && Number.isFinite(n) && n >= 0) byReason[reason] = n;
        }
      }
      return { total: count(raw.total), byReason };
    };
    const uploadItems = (Array.isArray(upload?.pendingItems)
      ? upload.pendingItems
      : Array.isArray(upload?.items) ? upload.items : [])
      .filter((item): item is UploadQueueStatus['items'][number] =>
        !!item && typeof item.logId === 'string' && item.logId.length > 0,
      );
    const offlineItems = (Array.isArray(offline?.items) ? offline.items : [])
      .filter((item): item is OfflinePersistenceStatus['items'][number] =>
        !!item && typeof item.logId === 'string' && item.logId.length > 0,
      );
    const validBackends = new Set(['initializing', 'indexeddb', 'localstorage', 'noop']);
    const backend = typeof offline?.backend === 'string' && validBackends.has(offline.backend)
      ? offline.backend as OfflinePersistenceStatus['backend']
      : offlinePlugin ? 'initializing' as const : 'disabled' as const;
    const queued = count(upload?.length);
    const inFlight = count(upload?.inFlight);
    const parked = count(upload?.parked);
    const persisted = count(offline?.pending);
    const buffered = count(offline?.buffered);
    const replaying = count(offline?.replaying);
    const consecutiveFailures = count(upload?.consecutiveFailures);
    const ids = new Set<string>();
    let persistedOnly = 0;
    let oldestCapturedAt = Infinity;
    // pendingItems 是 2.5.1 的全量观测面；items 继续保持 2.4/2.5 的“仅活跃队列”
    // 兼容语义。回退可同时兼容自定义/旧版状态提供者。
    for (const item of uploadItems) {
      ids.add(item.logId);
      if (Number.isFinite(item.capturedAt)) {
        oldestCapturedAt = Math.min(oldestCapturedAt, item.capturedAt);
      }
    }
    for (const item of offlineItems) {
      if (item.state !== 'buffering' && !ids.has(item.logId)) persistedOnly++;
      ids.add(item.logId);
      if (Number.isFinite(item.capturedAt)) {
        oldestCapturedAt = Math.min(oldestCapturedAt, item.capturedAt);
      }
    }
    // 2.5.1 之前的第三方状态提供器可能只有计数、没有稳定 logId。
    // 这部分不能伪造 ID，也不能直接丢成 0；按两层计数的较大缺口保守去重。
    const anonymousUpload = Math.max(0, queued + inFlight + parked - uploadItems.length);
    const persistedItems = offlineItems.filter((item) => item.state !== 'buffering').length;
    const bufferedItems = offlineItems.filter((item) => item.state === 'buffering').length;
    const anonymousPersisted = Math.max(0, persisted - persistedItems);
    const anonymousBuffered = Math.max(0, buffered - bufferedItems);
    const anonymousOffline = anonymousPersisted + anonymousBuffered;
    const anonymousPending = Math.max(anonymousUpload, anonymousOffline);
    persistedOnly += Math.max(0, anonymousPersisted - anonymousUpload);

    return {
      enabled: !!uploadPlugin,
      state: !uploadPlugin
        ? 'disabled'
        : upload?.paused === true
          ? 'paused'
          : backend === 'noop' || parked > 0 || buffered > 0 || consecutiveFailures > 0
            ? 'degraded'
            : ids.size + anonymousPending > 0
              ? 'delivering'
              : 'idle',
      totalPending: ids.size + anonymousPending,
      queued,
      inFlight,
      parked,
      persisted,
      buffered,
      persistedOnly,
      replaying,
      oldestPendingAgeMs: oldestCapturedAt === Infinity
        ? 0
        : Math.max(0, Date.now() - oldestCapturedAt),
      consecutiveFailures,
      attempts: stats(upload?.attempts),
      drops: stats(upload?.drops),
      persistence: {
        enabled: !!offlinePlugin,
        backend,
        bytes: count(offline?.bytes),
        buffered,
        quotaDrops: count(offline?.quotaDrops),
        giveUps: count(offline?.giveUps),
        replayed: count(offline?.replayed),
      },
    };
  }

  public notifyDeliveryStatus(): void {
    if (this.eventListeners.has('delivery:status')) {
      this.emit('delivery:status', this.getDeliveryStatus());
    }
  }

  public uninstall(name: string): boolean {
    const metadata = this.plugins.get(name);
    if (!metadata) {
      this.debugWarn(`Plugin "${name}" is not installed`);
      return false;
    }

    const idx = this.pluginInstances.findIndex((p) => p.name === name);
    const plugin = idx === -1 ? undefined : this.pluginInstances[idx];
    // Commit registry removal before invoking host code. Nested uninstall must
    // not remove a neighbour, and a replacement owns its own registration.
    if (idx !== -1) this.pluginInstances.splice(idx, 1);
    this.plugins.delete(name);
    this.pipelineRevision++;
    const ownership = plugin ? ownershipToken(plugin, this) : null;
    if (plugin && ownership) {
      transitionPlugin(plugin, this, 'uninstalling', ownership);
      try {
        plugin.uninstall?.(this);
      } catch (err) {
        this.debugWarn(`Plugin "${name}" uninstall error:`, err);
      } finally {
        releasePlugin(plugin, this, ownership);
      }
    }

    this.emit('plugin:uninstall', name);
    this.debugLog(`Plugin "${name}" uninstalled`);
    if (name === 'upload' || name === 'offline-persistence') {
      this.notifyDeliveryStatus();
    }
    return true;
  }

  public getPlugins(): PluginMetadata[] {
    const result: PluginMetadata[] = [];
    for (const plugin of this.pluginInstances) {
      const meta = this.plugins.get(plugin.name);
      if (meta) result.push(meta);
    }
    return result;
  }

  // ==================== 配置管理 ====================

  public setConsoleEnabled(enabled: boolean): void {
    this.enableConsole = enabled;
  }

  // ==================== 上下文管理 ====================

  public setContext(context: ContextValue): void {
    if (typeof context === 'function') {
      this.dynamicContext.clear();
      this.asyncContextWarned.clear();
      this.dynamicContext.set('__root__', context as ContextUpdater);
    } else {
      this.staticContext = { ...context };
      this.dynamicContext.delete('__root__');
      this.asyncContextWarned.delete('__root__');
    }
  }

  public updateContext(key: string, value: unknown | ContextUpdater): void {
    if (typeof value === 'function') {
      this.dynamicContext.set(key, value as ContextUpdater);
      this.asyncContextWarned.delete(key);
      delete this.staticContext[key];
    } else {
      this.staticContext[key] = value;
      this.dynamicContext.delete(key);
      this.asyncContextWarned.delete(key);
    }
  }

  public getContext(): Record<string, unknown> {
    return { ...this.staticContext };
  }

  public clearContext(keys?: string[]): void {
    if (!keys || keys.length === 0) {
      this.staticContext = {};
      this.dynamicContext.clear();
      this.asyncContextWarned.clear();
    } else {
      for (const key of keys) {
        delete this.staticContext[key];
        this.dynamicContext.delete(key);
        this.asyncContextWarned.delete(key);
      }
    }
  }

  public destroy(): void {
    this.destroyed = true;
    // Offline uninstalls before Upload. Preserve committed ownership while
    // both plugins are still registered, without changing teardown order.
    try {
      const upload = this.getPluginInstance('upload') as
        | (AemeathPlugin & { [CAPTURE_OWNERSHIP]?: () => void })
        | undefined;
      upload?.[CAPTURE_OWNERSHIP]?.();
    } catch (err) {
      this.debugWarn('Failed to capture offline ownership during destroy:', err);
    }
    const pluginNames = this.pluginInstances.slice().reverse().map((p) => p.name);
    for (const name of pluginNames) {
      try {
        this.uninstall(name);
      } catch (err) {
        this.debugWarn(`Failed to uninstall plugin "${name}" during destroy:`, err);
      }
    }
    this.logListeners.clear();
    this.eventListeners.clear();
    this.plugins.clear();
    this.pluginInstances.length = 0;
    this.staticContext = {};
    this.dynamicContext.clear();
    this.asyncContextWarned.clear();
  }
}
