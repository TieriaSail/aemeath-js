# Logger 示例代码

## 3.x 可选观察 / Optional observation

[observation.mjs](./observation.mjs) 在源码根目录运行 `npm run example:observation`，观察授权、日志上下文、跨页请求和回执。只使用本地模拟数据。
Run `npm run example:observation` from the repository root for consent, logging, cross-page requests and receipts. All responses are simulated locally.

## 异常证据示例 / Error evidence examples

- [手动捕获与诊断 / Manual capture and diagnostics](./1-error-capture/with-evidence.ts)
- [按证据解析 / Evidence-aware parsing](./3-sourcemap-parser/with-evidence.ts)

两个示例均提供中英文说明，导入时不初始化 Logger 或发送请求。
Both examples include Chinese and English guidance and have no initialization or network side effects on import.

## 📚 按模块浏览

### [模块0：浏览器直接使用](./0-browser-usage/) 🌐

**无需构建工具**，适用于 jQuery、原生 JS、静态页面

**示例**：

- [basic.html](./0-browser-usage/basic.html) - 基础用法
- [jquery.html](./0-browser-usage/jquery.html) - jQuery 集成

**快速开始**：

```html
<script src="https://unpkg.com/aemeath-js/scripts/early-error.js"></script>
<script src="https://unpkg.com/aemeath-js/dist/aemeath-js.global.js"></script>
<script>
  AemeathJs.init({
    upload: function(log) {
      fetch('/api/logs', { method: 'POST', body: JSON.stringify(log) });
    }
  });
  
  var logger = AemeathJs.getAemeath();
  logger.info('Hello World');
</script>
```

---

### [模块1：错误捕获](./1-error-capture/) 🐛

捕获全局错误、Promise错误、资源加载失败

**示例**：

- [basic.ts](./1-error-capture/basic.ts) - 基础使用（3行代码）
- [with-react.tsx](./1-error-capture/with-react.tsx) - React ErrorBoundary

**快速开始**：

```typescript
import { AemeathLogger, ErrorCapturePlugin } from 'aemeath-js';

const logger = new AemeathLogger();
logger.use(new ErrorCapturePlugin());
```

---

### [模块2：早期错误捕获](./2-early-error-capture/) ⚡

在 React/Vue 挂载前捕获错误

**示例**：

- [basic.ts](./2-early-error-capture/basic.ts) - 运行时配置
- [with-build-plugin.ts](./2-early-error-capture/with-build-plugin.ts) - 完整配置 ⭐

**快速开始**：

```typescript
// Vite: vite.config.ts
import { ameathEarlyErrorPlugin } from 'aemeath-js/build-plugins/vite';
plugins: [ameathEarlyErrorPlugin({ enabled: true })];

// Webpack: webpack.config.js
const { AemeathEarlyErrorWebpackPlugin } = require('aemeath-js/build-plugins/webpack');
plugins: [new AemeathEarlyErrorWebpackPlugin({ enabled: true })];

// Rsbuild: rsbuild.config.ts
import { ameathEarlyErrorPlugin } from 'aemeath-js/build-plugins/rsbuild';
plugins: [ameathEarlyErrorPlugin({ enabled: true })];

// 手动组装时，先安装上传、清洗和过滤插件，再交接缓存。
// 使用 initAemeath({ upload }) 时已自动接管，无需重复安装。
import { EarlyErrorCapturePlugin } from 'aemeath-js';
logger.use(new EarlyErrorCapturePlugin());
```

---

### [模块3：Source Map 解析](./3-sourcemap-parser/) 🔐

解析混淆的错误堆栈

**示例**：

- [basic.ts](./3-sourcemap-parser/basic.ts) - 浏览器控制台使用
- [with-build-config.ts](./3-sourcemap-parser/with-build-config.ts) - 完整配置 ⭐

**快速开始**：

```typescript
import { createParser } from 'aemeath-js/parser';

const parser = createParser({
  sourceMapBaseUrl: 'https://example.com/sourcemaps/dist/1.0.0',
});

const result = await parser.parse(
  `Error: Cannot read property 'price' of undefined
    at _0x3a2b (https://example.com/static/js/main.abc123.js:1:2345)`
);

result.frames.forEach((frame) => {
  if (frame.resolved && frame.original) {
    console.log(`${frame.original.fileName}:${frame.original.line}`);
  }
});
```

---

### [模块4：上传插件](./4-upload-plugin/) 📤

上传日志到服务器

**示例**：

- [basic.ts](./4-upload-plugin/basic.ts) - 基础上传
- [with-auth.ts](./4-upload-plugin/with-auth.ts) - 带认证
- [with-axios.ts](./4-upload-plugin/with-axios.ts) - 使用 Axios
- [advanced.ts](./4-upload-plugin/advanced.ts) - 高级配置 ⭐

**快速开始**：

```typescript
import { UploadPlugin, classifyHttpUploadResponse } from 'aemeath-js';

logger.use(
  new UploadPlugin({
    onUpload: async (log) => {
      const res = await fetch('/api/logs', {
        method: 'POST',
        body: JSON.stringify(log),
      });
      return classifyHttpUploadResponse(res.status, res.headers.get('Retry-After'));
    },
  }),
);
```

---

### [模块5：性能监控](./5-performance-plugin/) 🧪

> 实验性功能 — 详见 [性能监控插件文档](../docs/zh/6-performance-monitoring.md)

- [basic.ts](./5-performance-plugin/basic.ts) - 基础使用
- [custom-measurement.ts](./5-performance-plugin/custom-measurement.ts) - 自定义测量

---

### [模块6：安全保护](./6-safeguard-plugin/) 🛡️

防止 Logger 崩溃应用

**示例**：

- [basic.ts](./6-safeguard-plugin/basic.ts) - 基础使用
- [production-config.ts](./6-safeguard-plugin/production-config.ts) - 生产配置 ⭐

**快速开始**：

```typescript
import { SafeGuardPlugin } from 'aemeath-js';

logger.use(
  new SafeGuardPlugin({
    maxErrors: 100,
    rateLimit: 100,
  }),
);
```

---

### [模块7：多平台](./7-multi-platform/) 📱

支持浏览器、微信/支付宝小程序、Taro、uni-app 及自定义适配器

**快速开始**：

```typescript
// 浏览器（默认）
import { initAemeath, getAemeath } from 'aemeath-js';
initAemeath({ upload: async (log) => ({ success: true }) });
const logger = getAemeath();

// 微信小程序
import { createMiniAppAdapter } from 'aemeath-js/platform/miniapp';
const platform = createMiniAppAdapter('wechat', wx);
initAemeath({ platform, upload: async (log) => ({ success: true }) });
```

---

### [模块9：`beforeSend` 钩子](./9-before-send/) 🛡️

> 适用 v2.4.0+；完整文档：[docs/zh/9-before-send.md](../docs/zh/9-before-send.md)

全链路日志最终拦截，对所有日志（含 NetworkPlugin 自动捕获）生效。
常用于隐私脱敏、业务过滤、字段补充。

**示例**：

- [basic.ts](./9-before-send/basic.ts) - 基础脱敏
- [redact-network.ts](./9-before-send/redact-network.ts) - 网络日志全字段脱敏
- [drop-noise.ts](./9-before-send/drop-noise.ts) - 业务过滤
- [runtime-swap.ts](./9-before-send/runtime-swap.ts) - 运行时切换钩子
- [compose-rules.ts](./9-before-send/compose-rules.ts) - 多规则组合

```typescript
import { initAemeath, classifyHttpUploadResponse } from 'aemeath-js';

initAemeath({
  upload: async (log) => ({ success: true }),
  beforeSend: (entry) => {
    if (entry.tags?.errorCategory === 'noise') return null; // 丢弃
    // NetworkPlugin 标签是 'http'，字段在 context 上
    if (entry.tags?.errorCategory === 'http' && entry.context) {
      return {
        ...entry,
        context: {
          ...entry.context,
          requestData: '[REDACTED]',
          responseData: '[REDACTED]',
        },
      };
    }
    return entry;
  },
});
```

---

### [模块10：上报可靠性](./10-offline-resilience/) 📴

> 适用 v2.5.0+；完整文档：[断网续传](../docs/zh/11-offline-persistence.md) · [载荷清洗](../docs/zh/10-payload-sanitize.md)

断网暂停队列而不是烧光重试预算、指数退避、超大日志清洗、丢弃全程可观测。

**示例**：

- [basic.ts](./10-offline-resilience/basic.ts) - 一行开启断网续传 ⭐
- [observe-drops.ts](./10-offline-resilience/observe-drops.ts) - 拿到"哪条没送到、为什么"
- [tuning.ts](./10-offline-resilience/tuning.ts) - 全部可调项
- [clean-only.ts](./10-offline-resilience/clean-only.ts) - 保留清洗并对比整包与默认策略（目标版本 `2.14.0-beta.0`）

```typescript
import { initAemeath } from 'aemeath-js';

initAemeath({
  upload: async (log) => {
    try {
      const res = await fetch('/api/logs', { method: 'POST', body: JSON.stringify(log) });
      return classifyHttpUploadResponse(res.status, res.headers.get('Retry-After'));
    } catch {
      // 'network' 不消耗重试预算，队列会暂停等网络恢复
      return { success: false, retryReason: 'network' };
    }
  },
  // 配置 upload 后持久化补传默认开启；如需禁止本地留存可传 false
  onDrop: (log, info) => console.warn('dropped', info.reason, log.logId),
});
```

---

### [模块12：同名采样事件与去重](./12-deduplication/)

升级无需额外安装。若同名埋点需要逐条投递，参见[单例与手动安装](./12-deduplication/basic.ts)和[无网络对照示例](./12-deduplication/compare.mjs)。
若多次调用可以共用一次上传，参见[自定义键与逐条回执](./12-deduplication/custom.mjs)。
[安装建议](../docs/zh/13-deduplication.md) · [Setup guide](../docs/en/13-deduplication.md)

### [模块13：整包压缩和独立解码](./13-payload-codec/)

[单例和手动安装](./13-payload-codec/basic.ts) · [无网络回放](./13-payload-codec/replay.mjs) · [接入建议](../docs/zh/14-payload-codec.md) · [Setup guide](../docs/en/14-payload-codec.md)

在仓库执行 `npm run build` 后运行 `node examples/13-payload-codec/replay.mjs`，核对两份同名报告、脱敏结果、正文和请求字节数。示例中的重复文字压缩率不代表实际数据。

[按字节分片与接收端重组](./13-payload-codec/chunks.mjs)使用内存模拟接收端，演示两种上传格式和整组确认。构建后运行 `node examples/13-payload-codec/chunks.mjs`，检查每次请求都在字节预算内，且整组只有一次成功。详见[启用条件和回退](../docs/zh/14-payload-codec.md#压缩后按字节分片)。

### [推荐配置](./recommended-config.ts) ⭐

完整的生产环境配置示例

---

### [全局上下文示例](./context-demo.ts) 🎯

如何配置全局上下文（userId, deviceId, appVersion 等）

**示例**：

- [context-demo.ts](./context-demo.ts) - 完整的全局上下文使用示例

**快速开始**：

```typescript
import { initAemeath, getAemeath } from 'aemeath-js';

// 初始化时配置全局上下文
initAemeath({
  context: {
    userId: '12345',
    deviceId: 'abc-def',
    appVersion: '1.0.0',
    platform: 'iOS',
  },
});

// 使用时自动附加
const logger = getAemeath();
logger.info('User action'); // context 自动附加

// 动态更新
logger.updateContext('userId', '67890');
```

---

## 🎯 按场景选择

### 我只想捕获错误

→ [模块1](./1-error-capture/)

### 我想上报到服务器

→ [模块1](./1-error-capture/) + [模块4](./4-upload-plugin/)

### 我希望同名埋点或分片分别上报

→ [模块12：按级别启用 logId](./12-deduplication/)

### 我想捕获页面加载时的错误

→ [模块2](./2-early-error-capture/)

### 我想解析混淆的错误

→ [模块3](./3-sourcemap-parser/)

### 我不想因为网络抖动或者超大日志丢数据

→ [模块10：上报可靠性](./10-offline-resilience/)

### 我想要完整的生产环境方案

→ [推荐配置](./recommended-config.ts) ⭐

### 我需要在小程序 / Taro / uni-app 中使用

→ [模块7：多平台](./7-multi-platform/)

---

## 💡 推荐配置

### 单例模式（最简单）

```typescript
// src/main.ts
import { initAemeath, classifyHttpUploadResponse } from 'aemeath-js';

initAemeath({
  errorCapture: true,
  upload: async (log) => {
    const res = await fetch('/api/logs', {
      method: 'POST',
      body: JSON.stringify(log),
    });
    return classifyHttpUploadResponse(res.status, res.headers.get('Retry-After'));
  },
});

// src/anywhere.ts
import { getAemeath } from 'aemeath-js';

const logger = getAemeath();
logger.info('Hello World');
```

---

## 📖 更多文档

- [快速开始](../QUICK_START.md)
- [完整 API 文档](../README.md)

## Crash recovery / 崩溃恢复

[Explicit worker example / 显式 Worker 示例](./11-crash-detection/README.md) · [English](../docs/en/12-crash-detection.md) · [中文](../docs/zh/12-crash-detection.md)
## 14. 单次提交回执 / Submission tickets

[安装、订阅与等待结果](./14-submission/basic.ts) · [使用说明](../docs/zh/15-submission.md) · [Setup guide](../docs/en/15-submission.md)

保留已有上传配置。仅需统计每组共享次数时直接监听 `delivery:group`，需要查询每次提交结果时再安装 `SubmissionPlugin`。
