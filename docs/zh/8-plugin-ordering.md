# 8. 插件执行顺序（Plugin Ordering）

> 可选的[整包压缩插件](./14-payload-codec.md)在所有普通 `afterLog` 和明文脱敏之后、监听器及落盘之前执行。启用编码或使用[单次提交回执](./15-submission.md)时，脱敏钩子抛错、返回异步或非法结果都会阻止传递。下文的默认回退适用于未启用编码的普通调用。

> 适用版本：`aemeath-js@2.4.0+`
> 之前版本不支持 `priority` 字段，所有插件按 `use()` 调用顺序执行（即等同于 `priority: 0` 全相同）。

---

## 为什么需要"插件顺序"？

`AemeathLogger` 是一个插件化的日志管道。多个插件会在同一条日志的生命周期里依次工作：

```
log() 被调用
    ↓
[plugin A.beforeLog] → [plugin B.beforeLog] → ...   （创建前钩子）
    ↓
LogEntry 构建
    ↓
[plugin A.afterLog]  → [plugin B.afterLog]  → ...   （创建后钩子）
    ↓
listener 收到 entry
```

**插件之间的执行顺序会影响最终行为**，比如：

- `BrowserApiErrorsPlugin` 必须在 `ErrorCapturePlugin` **之前** 安装（先 wrap 浏览器 API，才能让其后的错误捕获到完整堆栈）
- `BeforeSendPlugin`（隐私脱敏）必须在 `UploadPlugin` **之前** 处理 entry，才能避免敏感数据落盘

为了让用户和插件作者都能 **明确控制顺序**，从 v2.4.0 开始引入 `priority` 字段。

---

## 规则总览

```ts
interface AemeathPlugin {
  /**
   * 插件执行优先级（数值小的先执行）
   * - 默认 0
   * - 相同 priority 按 use() 调用顺序执行（稳定排序）
   */
  priority?: number;
}
```

完整排序规则：

1. **数值越小，`beforeLog` 和 `afterLog` 越先执行**。`use()` 当场执行 `install`，之后才按优先级注册。
2. **相同 priority 按 `use()` 调用顺序执行**（稳定排序）
3. **未声明 `priority` 的插件 = 0**（与 v2.3 及之前完全一致，向下兼容）

---

## 推荐使用 `PluginPriority` 常量

避免魔法数字：

```ts
import { PluginPriority } from 'aemeath-js';

export const PluginPriority = {
  EARLIEST: -1000, // 最早：必须在所有插件之前 wrap 浏览器 API
  EARLY:    -100,  // 较早：错误捕获、beforeLog 拦截
  NORMAL:    0,    // 默认：大多数功能插件
  LATE:      100,  // 较晚：消费类（上传、批处理）
  LATEST:    1000, // 最后：用户最终拦截（beforeSend、隐私脱敏）
};
```

**经验法则：**

| 场景 | 推荐 priority |
|------|-------------|
| 需要 monkey-patch 全局 API 的插件 | `EARLIEST` |
| 错误捕获、SafeGuard 等会修改/拦截输入的插件 | `EARLY` |
| 一般功能性插件（添加上下文、丰富数据） | `NORMAL` |
| 上传、持久化、最终消费 | `LATE` |
| 全链路最终拦截（脱敏、过滤） | `LATEST` |

---

## 内置插件 priority 一览

| 插件 | priority | 原因 |
|------|----------|------|
| `BrowserApiErrorsPlugin` | `EARLIEST` (-1000) | 必须在所有插件 install 之前 wrap 浏览器 API |
| `ErrorCapturePlugin` | `EARLY` (-100) | 错误捕获，需要尽早拦截 |
| `SafeGuardPlugin` | `EARLY` (-100) | 频率限制 / 重复合并，需在消费前生效 |
| [`DeduplicationPlugin`](./13-deduplication.md) | `NORMAL` (0) | 可选的共享策略，无日志钩子。在第一条业务日志前装好即可 |
| [`SubmissionPlugin`](./15-submission.md) | `NORMAL` (0) | 无日志钩子，调用 `submit` 前安装回执和上传插件即可 |
| `NetworkPlugin` | `NORMAL` (0) | 普通功能插件 |
| `PerformancePlugin` | `NORMAL` (0) | 普通功能插件 |
| `EarlyErrorCapturePlugin` | `NORMAL` (0) | 安装时同步交接缓存，[手动组装时最后安装](./2-early-error-capture.md) |
| `UploadPlugin` | `LATE` (100) | 消费类，处于管道末端 |
| `OfflinePersistencePlugin`（v2.5.0+） | `LATE + 1` (101) | 只监听 UploadPlugin 的事件，不参与日志管道 |
| `PayloadSanitizePlugin`（v2.5.0+） | `LATEST - 100` (900) | 采集插件之后、`beforeSend` 之前：写脱敏时面对的已是清洗过的骨架 |
| `BeforeSendPlugin`（v2.4.0+） | `LATEST` (1000) | 全链路最终拦截，必须最后 |

> **注意**：`SafeGuardPlugin` 和 `ErrorCapturePlugin` 都是 `EARLY`，谁先生效取决于 `use()` 顺序。
> `initAemeath()` 当前按 `ErrorCapture → SafeGuard` 的顺序调用 `use()`。
> 二者实际行为差异极小：`ErrorCapturePlugin` 没有 `beforeLog/afterLog`（只在 `install` 中注册全局错误处理器），唯一会影响日志管道的 `beforeLog` 节流逻辑全部由 `SafeGuardPlugin` 提供。

---

## 自定义插件示例

### 示例 1：必须最早 wrap 全局对象

```ts
import { PluginPriority, type AemeathPlugin } from 'aemeath-js';

export class MyApiWrapperPlugin implements AemeathPlugin {
  readonly name = 'my-api-wrapper';
  readonly priority = PluginPriority.EARLIEST;

  install(logger) {
    const originalFn = window.someApi;
    window.someApi = (...args) => {
      try {
        return originalFn.apply(window, args);
      } catch (err) {
        logger.error(err);
        throw err;
      }
    };
  }
}
```

### 示例 2：插入到内置 Upload 之前的最后一个钩子

```ts
import { PluginPriority, type AemeathPlugin } from 'aemeath-js';

export class MyEnricherPlugin implements AemeathPlugin {
  readonly name = 'my-enricher';
  readonly priority = PluginPriority.NORMAL; // 介于 EARLY 和 LATE 之间

  install() {}

  afterLog(entry) {
    return { ...entry, extra: { enriched: true } };
  }
}
```

### 示例 3：保持向下兼容（不声明 priority）

```ts
// 旧插件无需任何修改，行为完全等同于 priority: 0
export class LegacyPlugin implements AemeathPlugin {
  readonly name = 'legacy';
  install() {}
  afterLog(entry) {
    return entry;
  }
}
```

---

## 高级 API：`getPluginInstance(name)`

从 v2.4.0 开始，可按 name 获取已安装的插件实例：

```ts
const beforeSend = logger.getPluginInstance('before-send');
beforeSend?.setHook((entry) => { /* ... */ });
```

适用场景：

- 运行时动态修改插件状态（如 `BeforeSendPlugin.setHook`）
- 调试 / 测试

> 普通功能场景请优先使用 `hasPlugin()` / `getPlugins()`。

---

## 排序结果可视化

```ts
logger.getPlugins().forEach((p) => {
  console.log(`[${p.priority}] ${p.name}`);
});

// 输出（initAemeath 默认配置 + 用户加 BeforeSend）：
// [-1000] browser-api-errors
// [-100]  error-capture
// [-100]  safe-guard
// [0]     network
// [100]   upload
// [101]   offline-persistence   ← 配置 upload 时默认启用，显式关闭时除外
// [900]   payload-sanitize
// [1000]  before-send
```

> `getPlugins()` 返回顺序 **永远 = 实际执行顺序**，可放心用于调试。

---

## 常见问题

### Q1：旧插件没声明 `priority`，会不会有问题？

不会。**完全向下兼容**。未声明 `priority` 的插件等同于 `priority: 0`，并按 `use()` 调用顺序执行。

### Q2：第三方插件库会被强制升级吗？

不会。第三方插件 **不需要任何修改** 即可继续工作。如果第三方插件作者希望显式声明顺序，可在新版本中加 `priority` 字段（向下兼容）。

### Q3：如何让我的插件覆盖内置插件的 `priority`？

不建议覆盖内置插件，但可以通过自定义插件实例实现：

```ts
import { UploadPlugin } from 'aemeath-js';

class MyUpload extends UploadPlugin {
  override readonly priority = 50; // 自定义值
}
```

### Q4：`priority` 影响 `uninstall` 顺序吗？

`logger.uninstall(name)` 立即卸载指定插件。`logger.destroy()` 按钩子执行顺序的逆序卸载，优先级数值大的先卸载，同优先级后注册的先卸载。

### Q5：如果两个第三方插件冲突怎么办？

**推荐**：继承并重声明 `priority`（类型安全）：

```ts
import { NetworkPlugin } from 'aemeath-js';

class EarlyNetworkPlugin extends NetworkPlugin {
  override readonly priority = -50; // 强制提前
}
logger.use(new EarlyNetworkPlugin(/* ...原构造参数 */));
```

> ⚠️ `override` 关键字在父类声明了同名字段时是必需的（开启 `noImplicitOverride` 的项目里不加会编译报错 TS4114）。

如果只想临时调整一次、不愿继承，也可在已有实例上覆盖（注意 `priority` 是 `readonly`，需绕过类型检查）：

```ts
const networkPlugin = new NetworkPlugin();
(networkPlugin as { priority: number }).priority = -50;
logger.use(networkPlugin);
```

> 这种做法绕过了类型检查，仅在调试或临时排错时用；长期使用请走继承方案。

## 插件对象归属

每个 Logger 应创建独立插件对象。两个活动 Logger 共享同一个有状态对象时，第二次安装会在 install 前被拒绝并输出受保护的 warn。独立对象仍可并行，同一 Logger 同名 use 保持幂等。安装重入期间预留名称；同步安装失败先进行有界清理，再释放归属。生命周期操作优先使用 `logger.uninstall(name)`。UploadPlugin 保留已完成全部资源拆卸后的既有直接卸载/通知交接能力；普通插件不能据此在清理途中转移。同版本 ESM/CJS 在同一 realm 内共享归属协议；旧 bundle 不参与，不能与新版本共享对象。
