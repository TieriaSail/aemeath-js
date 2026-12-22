# 快速开始

> [English](./QUICK_START.md)

## 选择你的项目类型

---

### 📄 非工程化项目（jQuery / 原生 JS / 静态页面）

**无需 npm、无需构建工具，直接用 `<script>` 标签引入：**

```html
<!DOCTYPE html>
<html>
<head>
  <!-- 1. 早期错误捕获（可选，放最前面） -->
  <script src="https://unpkg.com/aemeath-js/scripts/early-error.js"></script>

  <!-- 2. 核心库 (~24KB) -->
  <script src="https://unpkg.com/aemeath-js/dist/aemeath-js.global.js"></script>
</head>
<body>
  <script src="https://code.jquery.com/jquery-3.6.0.min.js"></script>
  <script>
    // 3. 初始化
    AemeathJs.init({
      upload: function(log) {
        // 上报到服务器
        $.post('/api/logs', log);
        // 或者用原生 fetch
        // fetch('/api/logs', { method: 'POST', body: JSON.stringify(log) });
      }
    });

    // 4. 使用
    var logger = AemeathJs.getAemeath();
    logger.info('页面加载完成');

    // jQuery 示例
    $('#myButton').click(function() {
      logger.info('按钮被点击', { context: { buttonId: 'myButton' } });
    });

    // 捕获错误
    try {
      riskyOperation();
    } catch (e) {
      logger.error('操作失败', { error: e });
    }
  </script>
</body>
</html>
```

**浏览器 API：**

```javascript
// 初始化
AemeathJs.init({
  upload: function(log) { /* ... */ },  // 上报函数
  errorCapture: true,                    // 自动捕获错误（默认 true）
  browserApiErrors: true,                // WebView 增强捕获（默认 true）
  safeGuard: true,                       // 安全保护（默认 true）
  enableConsole: true,                   // 控制台输出（默认 true）
  level: 'info'                          // 日志级别：debug/info/track/warn/error
});

// 获取 Logger 实例
var logger = AemeathJs.getAemeath();

// 记录日志
logger.debug('调试信息');
logger.info('普通信息');
logger.track('按钮点击', { tags: { page: '/home', action: 'click' } });
logger.warn('警告信息');
logger.error('错误信息');
```

> `track()` 与 `info()` 同优先级，用于简易业务埋点（如页面浏览、按钮点击）。它将埋点数据与一般信息日志分离，方便后端按 `level=track` 独立分析。

**CDN 地址：**

| CDN | URL |
|-----|-----|
| unpkg | `https://unpkg.com/aemeath-js/dist/aemeath-js.global.js` |
| jsDelivr | `https://cdn.jsdelivr.net/npm/aemeath-js/dist/aemeath-js.global.js` |

---

### 📦 工程化项目（Vite / Webpack / Rsbuild）

**安装：**

```bash
npm install aemeath-js
```

**初始化一次，全局使用**

```typescript
// src/main.ts - 初始化一次
import { initAemeath, classifyHttpUploadResponse } from 'aemeath-js';

initAemeath({
  upload: async (log) => {
    const res = await fetch('/api/logs', {
      method: 'POST',
      body: JSON.stringify(log),
    });
    return classifyHttpUploadResponse(res.status, res.headers.get('Retry-After'));
  },
  context: {
    userId: '12345',
    deviceId: 'abc-def',
    appVersion: '1.0.0',
    platform: 'iOS',
  },
});
```

```typescript
// src/anywhere.ts - 任何地方使用
import { getAemeath } from 'aemeath-js';

const logger = getAemeath();
logger.info('Hello World'); // context 自动附加

// 动态更新上下文
logger.updateContext('userId', '67890');
```

**默认已启用哪些插件？** `initAemeath()` 会自动启用以下插件：

| 插件 | 默认状态 | 如何关闭 |
|------|---------|---------|
| `BrowserApiErrorsPlugin` | ✅ 默认启用 | `browserApiErrors: false` |
| `ErrorCapturePlugin` | ✅ 默认启用 | `errorCapture: false` |
| `SafeGuardPlugin` | ✅ 默认启用 | `safeGuard: { enabled: false }` |
| `NetworkPlugin` | ✅ 默认启用 | `network: { enabled: false }` |
| `UploadPlugin` | 传入 `upload` 时启用 | 不传 `upload` 即可 |
| `EarlyErrorCapturePlugin` | 配置了构建插件时自动启用 | — |

> 💡 **需要更多能力？** 你可以随时通过 `.use()` 追加插件。重复调用是安全的，已安装的插件不会被重复添加。

---

## 📦 插件概览

| 插件 | 说明 | 体积 | 是否必需 |
|------|------|------|----------|
| **BrowserApiErrorsPlugin** | WebView/跨域环境增强错误捕获 | ~2KB | 推荐 |
| **ErrorCapturePlugin** | 捕获全局错误 | ~3KB | 推荐 |
| **EarlyErrorCapturePlugin** | React/Vue 挂载前的错误 | +3KB | 可选 |
| **UploadPlugin** | 发送到服务器 | +5KB | 可选 |
| **DeduplicationPlugin** | 同名业务日志逐条投递（[安装建议](./docs/zh/13-deduplication.md)） | — | 可选，默认不安装 |
| **SubmissionPlugin** | [单次回执、持久化和送达](./docs/zh/15-submission.md) | — | 可选，已配置上传时按需安装 |
| **SourceMap Parser** | 解析混淆堆栈 | +6KB | 可选 |
| **PerformancePlugin** | 🌐🧪 Web Vitals 监控 — **仅浏览器可用**，实验性（[了解更多](./docs/zh/6-performance-monitoring.md)） | +4KB | 可选 |
| **SafeGuardPlugin** | 防止 Logger 崩溃 | +3KB | 生产推荐 |
| **PayloadSanitizePlugin** | Data URL / 超大日志处理（[文档](./docs/zh/10-payload-sanitize.md)） | +2KB | **默认启用** |
| **PayloadCodecPlugin** | [整包压缩与解码](./docs/zh/14-payload-codec.md) | — | 可选，默认不安装 |
| **OfflinePersistencePlugin** | 发送前尝试落盘，重启后补传（[文档](./docs/zh/11-offline-persistence.md)） | +4KB | 配置 `upload` 后默认开启 |

### 如何保留附件清洗并整条投递？

通常保留默认上限。确认网关和存储能接收整包后，可在首次初始化时设置
[`payloadSanitize: { maxBytes: false }`](./docs/zh/10-payload-sanitize.md)（目标版本 `2.10.0-beta.0`）。
它对全部级别生效，无需另装插件。`payloadSanitize: false` 会把附件清洗也关闭。

接收端支持 `whole-v1` 后，才考虑[启用整包压缩](./docs/zh/14-payload-codec.md)。无需另装 npm 包。若同名报告必须逐条送达，请同时按级别配置 `logId`。

### 需要额外安装去重插件吗？

一般监控或原样升级可以跳过。目标版本 `2.9.0-beta.0` 随 SDK 提供插件，无需另装 npm 包。
如果每次 `track` 都要独立投递，在**首次** `initAemeath` 时传入策略，保留已有的上传、脱敏等设置。

```ts
import { initAemeath, type AemeathInitOptions } from 'aemeath-js';

export function initBusinessLogs(options: AemeathInitOptions) {
  return initAemeath({
    ...options,
    deduplication: { strategy: 'logId', levels: ['track'] },
  });
}
```

只有 `info` 也用于独立报告时才把它加入列表。选中的级别会跳过同名合并，流量可能上升。
省略 `levels` 会选中所有级别，包括错误日志。详见[手动安装、验证与回退](./docs/zh/13-deduplication.md)。

**按需加载示例：**

```typescript
// 只要错误捕获（3KB）
initAemeath({ errorCapture: true });

// 错误 + 上报（8KB）
initAemeath({
  errorCapture: true,
  upload: async (log) => { /* ... */ return { success: true }; },
});

```

---

## 🔧 构建配置（可选）

### 早期错误捕获（需要构建插件）

根据你的构建工具选择对应的插件：

**Vite：**

```typescript
// vite.config.ts
import { ameathEarlyErrorPlugin } from 'aemeath-js/build-plugins/vite';

export default defineConfig({
  plugins: [
    ameathEarlyErrorPlugin({
      enabled: process.env.NODE_ENV === 'production',
    }),
  ],
});
```

**Webpack (4.0+)：**

```javascript
// webpack.config.js
const { AemeathEarlyErrorWebpackPlugin } = require('aemeath-js/build-plugins/webpack');

module.exports = {
  plugins: [
    new AemeathEarlyErrorWebpackPlugin({
      enabled: process.env.NODE_ENV === 'production',
      // mode: 'auto' - 自动检测，有 html-webpack-plugin 则注入，否则输出文件
      // mode: 'file' - 强制输出独立文件（不需要 html-webpack-plugin）
    }),
  ],
};
```

> 💡 **提示**：默认 `mode: 'auto'`，如果没有 html-webpack-plugin，会输出 `aemeath-early-error.js` 文件。

**Rsbuild：**

```typescript
// rsbuild.config.ts
import { ameathEarlyErrorPlugin } from 'aemeath-js/build-plugins/rsbuild';

export default defineConfig({
  plugins: [
    ameathEarlyErrorPlugin({
      enabled: process.env.NODE_ENV === 'production',
    }),
  ],
});
```

> ⚠️ **注意**：Webpack 3 不支持。Webpack 4+ 需要配合 html-webpack-plugin 4+ 使用 inject 模式。

### SourceMap 上传（可选）

**Vite：**

```typescript
import { ameathViteSourceMapPlugin } from 'aemeath-js/build-plugins/vite-sourcemap';

export default defineConfig({
  build: { sourcemap: true },
  plugins: [
    ameathViteSourceMapPlugin({
      onUpload: async (file) => {
        await fetch('/api/sourcemaps', { method: 'POST', body: file.content });
      },
    }),
  ],
});
```

**Webpack：**

```javascript
const { AemeathSourceMapWebpackPlugin } = require('aemeath-js/build-plugins/webpack-sourcemap');

module.exports = {
  devtool: 'source-map',
  plugins: [
    new AemeathSourceMapWebpackPlugin({
      onUpload: async (file) => {
        await fetch('/api/sourcemaps', { method: 'POST', body: file.content });
      },
    }),
  ],
};
```

**Rsbuild：**

```typescript
import { ameathSourceMapPlugin } from 'aemeath-js/build-plugins/rsbuild-sourcemap';

export default defineConfig({
  output: { sourceMap: { js: 'source-map' } },
  plugins: [
    ameathSourceMapPlugin({
      onUpload: async (file) => {
        await fetch('/api/sourcemaps', { method: 'POST', body: file.content });
      },
    }),
  ],
});
```

### SourceMap 解析（可选）

```typescript
import { createParser } from 'aemeath-js/parser';

const parser = createParser({
  sourceMapBaseUrl: 'https://cdn.example.com/sourcemaps/dist/1.0.0',
});

const result = await parser.parse(errorStack);
```

### 网络监控（默认启用）

自动监控 fetch 和 XMLHttpRequest 请求，默认排除大资源文件（mp3/mp4/png/jpg等）的慢请求检测。

```typescript
import { initAemeath, classifyHttpUploadResponse } from 'aemeath-js';

initAemeath({
  network: {
    logTypes: ['error', 'slow'],  // 只记录错误和慢请求
    slowThreshold: 5000,          // 慢请求阈值：5秒
  },
});

// 自定义排除列表：只排除音频，监控图片
initAemeath({
  network: {
    slowRequestExcludePatterns: ['.mp3', '.wav', '.ogg', '.m4a', '.mp4'],
  },
});

// 监控所有资源（包括大文件）
initAemeath({
  network: {
    monitorAllSlowRequests: true,
  },
});
```

#### Fetch 响应体安全捕获

`captureResponseBody` 仍默认开启，但 Fetch 只会捕获明确的文本、JSON 和 XML 响应体。
二进制响应、下载附件（`Content-Disposition: attachment`）、SSE 以及缺少 `Content-Type`
的响应仍会记录网络元数据，但不会被 clone 或读取。响应头可用后，原始 `Response` 会立即
交还业务；符合条件的响应体在后台捕获。

`maxResponseBodySize` 限制实际保留和解码的字节数（默认 10 KB），不会再调用
`response.text()` 读取完整响应体。底层单次 stream read 可能返回更大的数据块，但只保留配置
范围内的前缀。`responseBodyCaptureTimeout` 默认 2 秒，停滞的捕获分支会被取消；达到大小或
时间限制时会记录 `context.responseDataTruncated = true`。如果接口使用自定义文本类型，可通过
`shouldCaptureResponseBody` 显式放行：

```typescript
initAemeath({
  network: {
    captureResponseBody: true,
    maxResponseBodySize: 10_240,
    responseBodyCaptureTimeout: 2_000,
    shouldCaptureResponseBody: ({ url, headers }) => {
      const contentType = headers.get('content-type') ?? '';
      return (
        contentType.startsWith('text/') ||
        contentType.includes('json') ||
        (url.startsWith('/api/custom-text') && contentType === 'application/octet-stream')
      );
    },
  },
});
```

该回调只作用于浏览器 Fetch instrumentation。返回 `false` 只跳过响应体，URL、method、status、
duration 和错误元数据仍会保留。插件卸载时会取消尚未完成的 reader；Fetch 网络事件使用请求
开始时确定的路由归属。`excludeUrls` 仍会排除整条网络事件；无效的大小或超时配置会回退到
有限默认值。

### 路由作用域（可选）

并非所有页面都需要监控。使用 `routeMatch` 控制哪些路由开启监控——对**所有**能力生效（错误捕获、网络监控、性能监控）。

```typescript
initAemeath({
  routeMatch: {
    excludeRoutes: ['/admin', '/debug', '/logger-viewer'],
  },
  upload: async (log) => { /* ... */ return { success: true }; },
});
```

`excludeRoutes` 优先级高于 `includeRoutes`。例如：监控 `/app/*` 但排除 `/app/debug`：

```typescript
initAemeath({
  routeMatch: {
    includeRoutes: [/^\/app/],
    excludeRoutes: ['/app/debug'],
  },
});
```

**进阶：插件级路由覆盖** —— 各插件（`errorCapture`、`network`、`performance`）均支持独立的 `routeMatch` 子配置，在全局规则基础上进一步缩小监控范围。详见各模块文档。

```typescript
initAemeath({
  routeMatch: {
    includeRoutes: [/^\/app/],
  },
  network: {
    routeMatch: { excludeRoutes: ['/app/internal'] },
  },
  errorCapture: {
    routeMatch: { excludeRoutes: ['/app/test'] },
  },
});
```

**小程序路由** 格式不同（如 `pages/index/index` 而非 `/index`）：

```typescript
initAemeath({
  platform: createMiniAppAdapter('wechat', wx),
  routeMatch: {
    excludeRoutes: ['pages/admin/index', 'pages/debug/index'],
  },
});
```

---

## 🌐 框架集成（可选）

> ⚠️ **重要：** 无论使用哪个框架，都需要先调用 `initAemeath()` 进行初始化。下面的框架集成**不是**替代初始化——`useAemeath()` 返回的就是你已经创建的那个单例实例。

### React

```tsx
// main.tsx — 第一步：初始化（和上面一样）
import { initAemeath } from 'aemeath-js';
initAemeath({ upload: async (log) => { /* ... */ return { success: true }; } });
```

```tsx
// App.tsx — 第二步：使用框架集成
import { AemeathErrorBoundary, useAemeath } from 'aemeath-js/react';

function App() {
  return (
    <AemeathErrorBoundary fallback={<ErrorPage />}>
      <MyApp />
    </AemeathErrorBoundary>
  );
}

// useAemeath() 返回的就是 initAemeath() 创建的同一个实例
function MyComponent() {
  const logger = useAemeath();
  logger.info('组件已挂载');
  return <div>...</div>;
}
```

### Vue 3

```typescript
// main.ts — 第一步：初始化（和上面一样）
import { createApp } from 'vue';
import { initAemeath } from 'aemeath-js';
import { createAemeathPlugin } from 'aemeath-js/vue';

initAemeath({ upload: async (log) => { /* ... */ return { success: true }; } });

const app = createApp(App);
app.use(createAemeathPlugin({ captureWarnings: true }));
app.mount('#app');
```

```vue
<!-- MyComponent.vue — useAemeath() 返回的是同一个单例 -->
<script setup>
import { inject } from 'vue';
import { useAemeath } from 'aemeath-js/vue';

const logger = useAemeath(inject);
logger.info('组件初始化');
</script>
```

### 原生 JS / jQuery（工程化项目）

```javascript
import { initAemeath, getAemeath } from 'aemeath-js';

initAemeath();

const logger = getAemeath();
logger.info('页面加载完成');

// jQuery 中使用
$('#btn').click(() => logger.info('按钮被点击'));
```

> 💡 **非工程化项目？** 请查看本文档开头的 `<script>` 标签引入方式。

---

## 🎯 不同场景的推荐配置

### 开发环境：只捕获错误

```typescript
initAemeath({});
// 错误捕获、安全保护、网络监控默认启用
// 体积：~8KB
```

### 生产环境：完整配置

```typescript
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
  offlinePersistence: true, // 2.15 默认 before-send，省略此项也会在发送前尝试落盘
  onDrop: (log, info) => console.warn('dropped', info.reason, log.logId),
});
// 全部默认插件 + 上报 + 断网续传
// 体积：~17KB
```

**升级到 2.15** 后，在线日志也可能以明文写入本地，请先脱敏。未确认的离线副本默认保留 7 天，应急缓存默认保留 48 小时。若在首次写入前进程就被终止，仍可能丢失日志。禁止本地留存时设置 `offlinePersistence: false`。恢复旧配置的方法见[断网续传](./docs/zh/11-offline-persistence.md)。

---

## 小程序

适用于微信、支付宝、抖音、百度小程序，或跨平台框架（Taro、uni-app）。通过 `initAemeath` 传入 `PlatformAdapter`：

```typescript
import { initAemeath, createMiniAppAdapter, getAemeath } from 'aemeath-js';

// 微信小程序
initAemeath({
  platform: createMiniAppAdapter('wechat', wx),
  upload: async (log) => {
    // 使用你的后端 API 接收日志
    return { success: true };
  },
});

const logger = getAemeath();
logger.info('小程序已初始化');
```

若使用 Taro 或 uni-app，将框架 API 作为第二个参数传入（如 `createMiniAppAdapter('wechat', Taro)` 或 `createMiniAppAdapter('wechat', uni)`）。

> **支付宝小程序**：支付宝的存储 API 签名与其他厂商不同。`createMiniAppAdapter('alipay', my)` 会自动包装这些差异 — 无需手动处理。

---

## 📚 更多文档

- [完整 API 文档](./README.zh_CN.md)
- [错误捕获](./docs/zh/1-error-capture.md)
- [早期错误捕获](./docs/zh/2-early-error-capture.md)
- [SourceMap 解析](./docs/zh/3-sourcemap-parser.md)
- [上报插件](./docs/zh/4-upload-plugin.md)
- [性能监控](./docs/zh/6-performance-monitoring.md)（🌐🧪 仅浏览器可用，实验性）
- [示例代码](./examples/)

## 可选崩溃恢复

[CrashDetectionPlugin](./docs/zh/12-crash-detection.md) 需要显式安装并提供应用自己的 Worker，参见[显式启动的类型示例](./examples/11-crash-detection/basic.ts)。缺少必需浏览器 API 时停用并输出 console.warn；默认不启用。
