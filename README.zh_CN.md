<p align="center">
  <h1 align="center">aemeath-js</h1>
  <p align="center">纯前端日志 & 监控 SDK。前端独立完成大部分工作，后端只需记录和销毁。</p>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/aemeath-js"><img src="https://img.shields.io/npm/v/aemeath-js.svg?style=flat-square" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/aemeath-js"><img src="https://img.shields.io/npm/dm/aemeath-js.svg?style=flat-square" alt="npm downloads"></a>
  <a href="https://img.shields.io/bundlephobia/minzip/aemeath-js"><img src="https://img.shields.io/bundlephobia/minzip/aemeath-js?style=flat-square&label=minzip" alt="bundle size"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.0+-blue.svg?style=flat-square" alt="TypeScript"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/aemeath-js.svg?style=flat-square" alt="license"></a>
</p>

<p align="center">
  <a href="./README.md">English</a> | <b>中文</b>
</p>

> **3.x 开发中，尚未发布。** 现有 2.x 用法继续保留。参见[可选观察 API 与可运行示例](#observation)。

---

## 它做什么

错误追踪、日志管理、性能监控 —— 全部在浏览器端完成。后端只需接收和存储数据。

- **🌲 Tree-shakable** — 按需引入，未使用的代码不会被打包
- **🔓 前端驱动** — 队列调度、重试、缓存、去重全部在客户端运行
- **🌐 框架支持** — React、Vue、原生 JS、jQuery
- **🔧 构建工具支持** — Vite、Webpack 4+、Rsbuild

## 多平台支持

aemeath-js v2.0 通过 `PlatformAdapter` 模式支持 **浏览器** 和 **小程序**。平台检测自动完成 — 浏览器用户零配置、零改动。

| 平台 | 支持 | 说明 |
|------|------|------|
| **浏览器** | ✅ 自动检测 | 零配置，开箱即用 |
| **小程序** | ✅ 通过适配器 | 微信、抖音、百度直接传全局对象；**支付宝自动包装 API 差异** |
| **Taro / uni-app** | ✅ 通过适配器 | 传入对应适配器到 `initAemeath` |
| **Node.js** | ❌ 不支持 | 架构可扩展，未来可支持 |

**新增导出：** `createBrowserAdapter`、`createMiniAppAdapter`、`createNoopAdapter`、`detectPlatform`、`setPlatform`、`resetPlatform`  
**新增类型：** `PlatformAdapter`、`PlatformType`、`MiniAppVendor`

`initAemeath()` 接受可选的 `platform` 配置。`PerformancePlugin` 仅适用于浏览器，且默认不启用。

```typescript
// 小程序用法（如微信）
import { initAemeath, createMiniAppAdapter } from 'aemeath-js';

initAemeath({
  platform: createMiniAppAdapter('wechat', wx),
  upload: async (log) => { /* ... */ return { success: true }; },
});
```

## 安装

```bash
npm install aemeath-js
```

<details>
<summary>yarn / pnpm</summary>

```bash
yarn add aemeath-js
# 或
pnpm add aemeath-js
```
</details>

## 快速开始

```typescript
// 初始化一次（如在 main.ts 中）
import { initAemeath, classifyHttpUploadResponse } from 'aemeath-js';

initAemeath({
  upload: async (log) => {
    const res = await fetch('/api/logs', {
      method: 'POST',
      body: JSON.stringify(log),
    });
    if (!res.ok) {
      return classifyHttpUploadResponse(res.status, res.headers.get('Retry-After'));
    }
    const data = await res.json();
    return data.code === 200
      ? { success: true }
      : { success: false, shouldRetry: true, error: data.message };
  },
  context: {
    userId: '12345',
    appVersion: '1.0.0',
  },
});
```

```typescript
// 任何地方使用
import { getAemeath } from 'aemeath-js';

const logger = getAemeath();
logger.info('用户已登录');
logger.error('出错了', { error });
logger.updateContext('userId', '67890');
```

**默认已启用哪些插件？** `initAemeath()` 会自动启用以下插件，无需额外 `.use()`：

| 插件 | 默认状态 | 如何关闭 |
|------|---------|---------|
| `ErrorCapturePlugin` | ✅ 默认启用 | `errorCapture: false` |
| `SafeGuardPlugin` | ✅ 默认启用 | `safeGuard: { enabled: false }` |
| `NetworkPlugin` | ✅ 默认启用 | `network: { enabled: false }` |
| `UploadPlugin` | 传入 `upload` 时启用 | 不传 `upload` 即可 |
| `OfflinePersistencePlugin` | 传入 `upload` 时启用 | `offlinePersistence: false` |
| `PayloadSanitizePlugin` | 默认清洗附件并按 60,000 字节限制处理 | `payloadSanitize: false` 关闭全部清洗 |
| `BeforeSendPlugin` | 默认安装，仅在提供 `beforeSend` 时执行用户逻辑 | 省略回调 |
| `EarlyErrorCapturePlugin` | 配置了构建插件时自动启用 | — |

**升级无需安装新插件。** 默认不安装去重策略插件和[整包编码插件](./docs/zh/14-payload-codec.md)，不引入 gzip。 不传 `deduplication` 会沿用按内容合并的规则。同名埋点需要逐条统计时，首次初始化可选用
`deduplication: { strategy: 'logId', levels: ['track'] }`。详见[安装与选型建议](./docs/zh/13-deduplication.md)（目标版本 `2.14.0-beta.0`）。
同一份数据重复提交且只需一次成功时，可选用 [`custom` 与逐条回执](./docs/zh/13-deduplication.md#多次调用可以共用一次上传时)。
需要区分一次调用的过滤、内存入队、落盘和送达时，显式安装 [SubmissionPlugin](./docs/zh/15-submission.md)。只看每组总数时监听 `delivery:group` 即可。

**2.15 升级提示**　配置 `upload` 的项目升级后默认采用 `before-send`，在线日志也会在发送前尝试写入本地。已落盘的未确认日志默认保留 7 天，写入完成前的应急缓存默认保留 48 小时。首次发送可能稍晚，请先脱敏并按 `logId` 做服务端幂等处理。
需要保留旧行为时，首次初始化同时传入 `offlinePersistence: { strategy: 'on-failure' }` 和 `cache: { ttl: 3600000 }`。禁止本地留存时使用 `offlinePersistence: false`。详见[升级、存储预算与降级说明](./docs/zh/11-offline-persistence.md)。

> 💡 **需要更多能力？** 你可以随时通过 `.use()` 追加插件。重复调用 `.use()` 是安全的——已安装的插件不会被重复添加。

### 浏览器直接使用（无需构建工具）

适用于 jQuery、原生 JS、静态 HTML 页面 — 无需 npm：

```html
<script src="https://unpkg.com/aemeath-js/dist/aemeath-js.global.js"></script>
<script>
  AemeathJs.init({
    upload: function(log) {
      fetch('/api/logs', { method: 'POST', body: JSON.stringify(log) });
    }
  });

  var logger = AemeathJs.getAemeath();
  logger.info('页面加载完成');
</script>
```

## 插件

手动组装时，可通过 `new AemeathLogger()` 和 `.use()` 按需导入插件，方便构建工具移除未使用的代码。
`initAemeath()` 引用了可通过配置安装的插件，即使运行时未启用，构建产物也可能包含相关代码。

| 插件 | 说明 | 体积 |
|------|------|------|
| `ErrorCapturePlugin` | 自动捕获全局错误、未处理的 Promise 拒绝、资源加载失败 | ~3KB |
| `EarlyErrorCapturePlugin` | 捕获 React/Vue 挂载前的错误（需配合构建插件） | ~3KB |
| `UploadPlugin` | 带优先级队列、重试和本地缓存的日志上报 | ~5KB |
| `DeduplicationPlugin` | 可选，按级别独立投递或共享相同数据的上传（[安装建议](./docs/zh/13-deduplication.md)） | — |
| `SubmissionPlugin` | 可选，观察单次提交及后续结果，需要上传插件 | — |
| `PerformancePlugin` | 🌐🧪 Web Vitals 性能监控 — **仅浏览器可用**（[了解更多](./docs/zh/6-performance-monitoring.md)） | ~4KB |
| `NetworkPlugin` | 监控 fetch/XHR 请求（错误、慢请求） | ~3KB |
| `SafeGuardPlugin` | 频率限制、递归保护、错误预算 | ~3KB |
| `BeforeSendPlugin` | 🛡️ 全链路最终拦截，用于隐私脱敏 / 过滤（[文档](./docs/zh/9-before-send.md)） | <1KB |
| `PayloadSanitizePlugin` | 🧼 **默认启用**，清洗附件、拆分超大日志。可[仅关闭大小限制](./docs/zh/10-payload-sanitize.md) | ~2KB |
| `PayloadCodecPlugin` | 可选，默认不安装。接收端支持后再启用[整包压缩](./docs/zh/14-payload-codec.md) | — |
| `CrashDetectionPlugin` | 显式 Worker 恢复前页疑似意外终止（[文档](./docs/zh/12-crash-detection.md)），仅可选子入口 | 独立 Worker |
| `OfflinePersistencePlugin` | 📴 默认发送前尝试落盘，重启或联网后自动补传（[文档](./docs/zh/11-offline-persistence.md)） | ~4KB |

> 想精确控制插件执行顺序？请看 [插件执行顺序](./docs/zh/8-plugin-ordering.md)（priority 字段）。

### 别再因为网络抖动丢日志

> ⚠️ **后端幂等是强制接入要求。** 可靠投递是至少一次语义；后端必须对
> `(project/tenant, logId)` 建立唯一约束，并把已经接收过的 `logId` 当作成功。
> `requestId` 每次尝试都会变化，不能用于去重。

```ts
import { initAemeath, classifyHttpUploadResponse } from 'aemeath-js';

initAemeath({
  upload: async (log) => {
    const res = await fetch('/api/logs', { method: 'POST', body: JSON.stringify(log) });
    return classifyHttpUploadResponse(res.status, res.headers.get('Retry-After'));
  },
  // offlinePersistence 默认开启；不允许本地留存时显式设为 false
  onDrop: (log, info) => console.warn('dropped', info.reason, log.logId),
});
```

现在断网会暂停队列而不是把重试预算烧光；可恢复失败耗尽热重试预算后进入
`parked`，不会伪装成已经丢弃。只有终态拒收和有界容量淘汰才是 drop。
详见 [上报插件](./docs/zh/4-upload-plugin.md) 与 [断网续传](./docs/zh/11-offline-persistence.md)。

跨内存和磁盘查看一份去重后的状态，使用 `getAemeath().getDeliveryStatus()`；其中
`totalPending` 按稳定 `logId` 取并集，不会把同一条日志重复相加。

### `beforeSend` — 隐私保护与脱敏

```ts
import { initAemeath } from 'aemeath-js';

initAemeath({
  upload: async (log) => { /* ... */ },
  // 修改、丢弃或放行任意一条日志（包括 NetworkPlugin 自动捕获的网络日志）
  // NetworkPlugin 把网络日志标记为 errorCategory: 'http'，
  // 并把 url / requestData / responseData 写在 entry.context 上（详见 docs/zh/9-before-send.md）
  beforeSend: (entry) => {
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

返回 `null` 可完全丢弃该条日志。完整 API 见 [docs/zh/9-before-send.md](./docs/zh/9-before-send.md)。

## 框架集成

> ⚠️ **重要：** 无论使用哪个框架，都需要先在应用入口（如 `main.ts`）调用 `initAemeath()` 进行初始化。下面的框架集成**不是**替代初始化，而是在组件中便捷地获取同一个单例实例。

| 框架 | 导入路径 | 主要导出 |
|------|----------|----------|
| **React** 16.8+ | `aemeath-js/react` | `AemeathErrorBoundary`, `useAemeath()`, `useErrorCapture()`, `withErrorBoundary()` |
| **Vue** 3+ | `aemeath-js/vue` | `createAemeathPlugin()`, `useAemeath()`, `useErrorCapture()` |
| **原生 JS / jQuery** | `aemeath-js` | 核心 API（无需额外导入） |

<details>
<summary><b>React 示例</b></summary>

```tsx
// main.tsx — 第一步：初始化（和快速开始一样）
import { initAemeath } from 'aemeath-js';

initAemeath({
  upload: async (log) => { /* ... */ return { success: true }; },
});
```

```tsx
// App.tsx — 第二步：使用框架集成
import { AemeathErrorBoundary, useAemeath } from 'aemeath-js/react';

function App() {
  return (
    <AemeathErrorBoundary
      fallback={(error, reset) => (
        <div>
          <p>出错了：{error.message}</p>
          <button onClick={reset}>重试</button>
        </div>
      )}
    >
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
</details>

<details>
<summary><b>Vue 3 示例</b></summary>

```ts
// main.ts — 第一步：初始化（和快速开始一样）
import { createApp } from 'vue';
import { initAemeath } from 'aemeath-js';
import { createAemeathPlugin } from 'aemeath-js/vue';

initAemeath({
  upload: async (log) => { /* ... */ return { success: true }; },
});

const app = createApp(App);
app.use(createAemeathPlugin({ captureWarnings: true }));
app.mount('#app');
```

```vue
<!-- MyComponent.vue — 第二步：useAemeath() 返回的是同一个单例 -->
<script setup>
import { inject } from 'vue';
import { useAemeath } from 'aemeath-js/vue';

const logger = useAemeath(inject);
logger.info('组件初始化');
</script>
```
</details>

## 构建工具插件

| 构建工具 | 早期错误捕获 | SourceMap 上传 |
|----------|-------------|---------------|
| **Vite** 2+ | `aemeath-js/build-plugins/vite` | `aemeath-js/build-plugins/vite-sourcemap` |
| **Webpack** 4+ | `aemeath-js/build-plugins/webpack` | `aemeath-js/build-plugins/webpack-sourcemap` |
| **Rsbuild** 1+ | `aemeath-js/build-plugins/rsbuild` | `aemeath-js/build-plugins/rsbuild-sourcemap` |

<details>
<summary><b>Vite 配置示例</b></summary>

```ts
// vite.config.ts
import { ameathEarlyErrorPlugin } from 'aemeath-js/build-plugins/vite';
import { ameathViteSourceMapPlugin } from 'aemeath-js/build-plugins/vite-sourcemap';

export default defineConfig({
  build: { sourcemap: true },
  plugins: [
    ameathEarlyErrorPlugin({ enabled: true }),
    ameathViteSourceMapPlugin({
      onUpload: async (file) => {
        await fetch('/api/sourcemaps', { method: 'POST', body: file.content });
      },
      deleteAfterUpload: true,
    }),
  ],
});
```
</details>

<details>
<summary><b>Webpack 配置示例</b></summary>

```js
// webpack.config.js
const { AemeathEarlyErrorWebpackPlugin } = require('aemeath-js/build-plugins/webpack');
const { AemeathSourceMapWebpackPlugin } = require('aemeath-js/build-plugins/webpack-sourcemap');

module.exports = {
  devtool: 'source-map',
  plugins: [
    new AemeathEarlyErrorWebpackPlugin({ enabled: true }),
    new AemeathSourceMapWebpackPlugin({
      onUpload: async (file) => {
        await fetch('/api/sourcemaps', { method: 'POST', body: file.content });
      },
    }),
  ],
};
```
</details>

<details>
<summary><b>Rsbuild 配置示例</b></summary>

```ts
// rsbuild.config.ts
import { ameathEarlyErrorPlugin } from 'aemeath-js/build-plugins/rsbuild';
import { ameathSourceMapPlugin } from 'aemeath-js/build-plugins/rsbuild-sourcemap';

export default defineConfig({
  output: { sourceMap: { js: 'source-map' } },
  plugins: [
    ameathEarlyErrorPlugin({ enabled: true }),
    ameathSourceMapPlugin({
      onUpload: async (file) => {
        await fetch('/api/sourcemaps', { method: 'POST', body: file.content });
      },
    }),
  ],
});
```
</details>

## 打包体积

| 配置 | 体积 | 包含内容 |
|------|------|----------|
| 仅核心 | ~2KB | Logger + 事件系统 |
| + 错误捕获 | ~5KB | + 全局错误处理 |
| + 上报 | ~10KB | + 队列、重试、缓存 |
| 全部插件 | ~15KB | 所有功能 |

## 自定义插件

```typescript
import type { AemeathPlugin, AemeathInterface } from 'aemeath-js';

class MyPlugin implements AemeathPlugin {
  readonly name = 'my-plugin';
  readonly version = '1.0.0';

  install(logger: AemeathInterface) {
    logger.on('log', (entry) => {
      // 你的自定义逻辑
    });
  }

  uninstall(logger: AemeathInterface) {
    // 清理
  }
}

logger.use(new MyPlugin());
```

## 文档

| 文档 | 说明 |
|------|------|
| **[快速开始](./QUICK_START.zh_CN.md)** | 分步骤的安装使用指南 |
| **[错误捕获](./docs/zh/1-error-capture.md)** | 全局错误捕获插件 |
| **[早期错误捕获](./docs/zh/2-early-error-capture.md)** | 挂载前错误捕获 + 构建插件 |
| **[SourceMap 解析](./docs/zh/3-sourcemap-parser.md)** | 解析混淆的错误堆栈 |
| **[上报插件](./docs/zh/4-upload-plugin.md)** | 带队列和重试的日志上报 |
| **[全局上下文](./docs/zh/5-global-context.md)** | 自动附加上下文到每条日志 |
| **[性能监控](./docs/zh/6-performance-monitoring.md)** | 🌐🧪 Web Vitals 性能监控 — **仅浏览器可用**，实验性 |
| **[微信小程序支持](./docs/zh/7-miniprogram-support.md)** | 基于 `miniprogram` 字段的精简产物，原生可用 |
| **[插件执行顺序](./docs/zh/8-plugin-ordering.md)** | 🧩 通过 `priority` 控制插件执行顺序 |
| **[`beforeSend` 钩子](./docs/zh/9-before-send.md)** | 🛡️ 全链路最终拦截，用于隐私脱敏 / 过滤 |
| **[载荷清洗](./docs/zh/10-payload-sanitize.md)** | 🧼 Data URL / Blob 占位、超大日志拆分 |
| **[断网续传](./docs/zh/11-offline-persistence.md)** | 📴 发送前尝试落盘，重启或联网后补传 |
| **[去重策略](./docs/zh/13-deduplication.md)** | 同名采样事件的选型、安装与验证 |
| **[整包压缩](./docs/zh/14-payload-codec.md)** | 插件安装、[压缩后分片与重组](./docs/zh/14-payload-codec.md#压缩后按字节分片)、独立解码与回退 |
| **[提交回执](./docs/zh/15-submission.md)** | 每次调用的状态、观察期限、重试与组内计数 |
| **[浏览器直接使用](./docs/zh/0-browser-usage.md)** | Script 标签引入（无需构建工具） |

> 📖 English docs: [README](./README.md) | [Quick Start](./QUICK_START.md) | [Module Docs](./docs/en/)

## 兼容性

### 浏览器

所有产物（ESM、CJS、IIFE）均以 **ES2017** 为构建目标，可直接在以下浏览器中运行：

| 环境 | 最低版本 | 说明 |
|------|---------|------|
| Chrome | 64+ | 完整支持 |
| Firefox | 69+ | 完整支持 |
| Safari | 12+ | 完整支持 |
| Edge | 79+（Chromium） | 完整支持 |
| iOS Safari | 12+ | 完整支持 |
| Android WebView | 64+ | 完整支持 |
| IE | ❌ 不支持 | 如需兼容可使用浏览器 IIFE 包 + polyfill |

### 兼容更低版本浏览器（Chrome < 64）

如果你的 `browserslist` 包含上述表格之前的浏览器版本，需要将 aemeath-js 加入构建工具的转译范围：

**Rsbuild / Rspack**

```typescript
// rsbuild.config.ts
export default defineConfig({
  source: {
    include: [/[\\/]node_modules[\\/]aemeath-js[\\/]/],
  },
});
```

**Webpack**

```javascript
// webpack.config.js
module.exports = {
  module: {
    rules: [
      {
        test: /\.m?js$/,
        include: [
          path.resolve(__dirname, 'src'),
          /node_modules[\\/]aemeath-js/,
        ],
        use: {
          loader: 'babel-loader',
          options: {
            presets: [['@babel/preset-env', { targets: '> 0.5%, not dead' }]],
          },
        },
      },
    ],
  },
};
```

**Vite**

Vite 使用 esbuild 构建，默认跳过 `node_modules`。对于需要兼容低版本浏览器的生产构建，请使用 `@vitejs/plugin-legacy`：

```typescript
// vite.config.ts
import legacy from '@vitejs/plugin-legacy';

export default defineConfig({
  plugins: [
    legacy({
      targets: ['Chrome >= 49'],
    }),
  ],
});
```

**Next.js**

```javascript
// next.config.js
module.exports = {
  transpilePackages: ['aemeath-js'],
};
```

### 微信小程序

自 `2.3.0-beta.0` 起，aemeath-js 提供了专门面向微信开发者工具 "构建 npm" 的精简产物 `dist-miniprogram/`，通过 `package.json` 的 `miniprogram` 字段接入，**无需任何打包工作流 workaround**。

```javascript
// app.js
const { initAemeath, createMiniAppAdapter, classifyHttpUploadResponse } = require('aemeath-js');

App({
  onLaunch() {
    initAemeath({
      platform: createMiniAppAdapter('wechat', wx),
      upload: (log) => new Promise((resolve) => {
        wx.request({
          url: 'https://your-server.com/api/logs',
          method: 'POST',
          data: log,
          success: (res) => resolve(classifyHttpUploadResponse(
            res.statusCode,
            res.header?.['Retry-After'] ?? res.header?.['retry-after'],
          )),
          fail: (err) => resolve({
            success: false,
            shouldRetry: true,
            retryReason: 'network',
            error: err.errMsg,
          }),
        });
      }),
    });
  },
});
```

| 环境 | 最低版本 | 说明 |
|------|---------|------|
| 微信基础库 | 2.0+ | ES2017 语法、CJS 单文件 bundle |
| Taro / uni-app | 最新 | 走主入口；详见 [小程序接入文档](./docs/zh/7-miniprogram-support.md) |

小程序精简产物**不包含**浏览器专用插件（`BrowserApiErrorsPlugin`、`PerformancePlugin`、`EarlyErrorCapturePlugin`），且要求通过 `createMiniAppAdapter(vendor, wx)` **显式传入 `platform`**。完整 API 列表请参见 [微信小程序支持](./docs/zh/7-miniprogram-support.md) 文档。

### Node.js

| 用途 | 最低版本 | 说明 |
|------|---------|------|
| 构建插件（Vite/Webpack/Rsbuild） | Node 16+ | 在构建工具进程中运行 |
| SourceMap 解析器 | Node 16+ | 服务端堆栈解析 |
| 核心 / 插件 | 仅浏览器 | 依赖 `window`、`document` |

### 构建工具

| 工具 | 支持版本 | 集成方式 |
|------|---------|----------|
| **Vite** | 2.0+ | 一等公民插件支持 |
| **Webpack** | 4.0+ | Plugin + Loader |
| **Rsbuild** | 1.0+ | 一等公民插件支持 |
| **Rollup** | 2.0+ | 通过 Vite 插件 |
| **esbuild** | 0.14+ | 兼容 ESM/CJS 输出 |
| **tsup** | 6.0+ | 开箱即用 |

### 框架

| 框架 | 支持版本 | 集成方式 |
|------|---------|----------|
| **React** | 16.8+（Hooks） | `aemeath-js/react` — ErrorBoundary、Hooks |
| **Vue** | 3.0+ | `aemeath-js/vue` — Plugin、Composables |
| **Next.js** | 12+ | 通过 React 集成 |
| **Nuxt** | 3+ | 通过 Vue 集成 |
| **原生 JS / jQuery** | 任意 | 核心 API，无需额外导入 |

### 模块格式

| 格式 | 文件 | 构建目标 | 用途 |
|------|------|----------|------|
| **ESM** | `dist/index.js` | ES2017 | `import` — 现代打包工具 |
| **CJS** | `dist/index.cjs` | ES2017 | `require()` — Node.js、旧版打包工具 |
| **IIFE** | `dist/aemeath-js.global.js` | ES2017 | `<script>` 标签 — 无需构建工具 |
| **微信小程序** | `dist-miniprogram/index.js` | ES2017 | 单文件 CJS bundle，通过 `miniprogram` 字段解析 — 详见[文档](./docs/zh/7-miniprogram-support.md) |

## 推荐搭配

如果你还需要 **会话录制和用户行为回放**，可以看看 [**sigillum-js**](https://github.com/TieriaSail/sigillum-js) —— 轻量级会话录制库。

**aemeath-js**（日志 & 监控）+ **sigillum-js**（会话录制）= 完整的前端可观测性方案，所有数据都在你自己的服务器上。

## 反馈

欢迎提交 Issue 和功能建议！请到 [Issues](https://github.com/TieriaSail/aemeath-js/issues) 页面反馈。

## 许可证

[MIT](./LICENSE) © TieriaSail

---

> 本项目使用 AI 辅助开发。

<a id="observation"></a>

## 可选观察入口（3.0.0-beta.1）

`aemeath-js/observation` 可独立使用。无授权默认关闭，local 允许手动计时，send 允许将快照交给显式接入的日志与请求插件。旧日志配置继续独立生效。

在 3.x 源码根目录安装依赖后运行 `npm run example:observation`。它会构建本库并执行 `examples/observation.mjs`，只用本地模拟数据。`npm run verify` 还会从打包文件读取两种语言的示例，分别按 ESM 和 CommonJS 编译并执行。

**从 2.x 接入。** 继续使用现有的 `initAemeath` 或 `AemeathLogger`。接入已有实例时只注册一次 `ObservationPlugin`，保留原上传配置。示例中的 logger 仅演示本地记录，接入现有实例时由应用负责它的销毁。已有 `context.link` 会保留。示例还演示同一动作的两次请求、跨页完成、回执重试和切换身份。

<!-- observation-example -->
```ts
import { AemeathLogger } from 'aemeath-js'
import { ObservationSession, ObservationPlugin } from 'aemeath-js/observation'

export function observe() {
  const logger = new AemeathLogger({ enableConsole: false })
  const session = new ObservationSession({
    scope: 'demo', identityEpoch: 1, grant: { mode: 'send', policyVersion: 'p1' },
    automaticActions: ['play'], idleTimeoutMs: 1800000,
    budget: { samplesPerMinute: 300, resourcesPerMinute: 600, logsPerMinute: 500, sessionBytes: 4194304 }
  })
  try {
    logger.use(new ObservationPlugin(session.forLog))
    const view = session.startView('player')
    logger.info('ready')
    const play = session.startAction('play')
    const request = play?.request() // 仅标记派发，不发出网络请求
    const link = request?.completion() // 真实接入时，在请求结束后读取
    const result = play?.end('success')
    return { link, result, summary: view?.end()?.view }
  } finally {
    logger.destroy()
    session.destroy()
  }
}
```

- ID 使用 1–128 位不含身份信息的 ASCII 标识。观察结果允许为空。宿主适配器用 `autoAction(name, source)` 传入白名单动作，与手动动作共享同一个事件对象时去重。`startDuration` 单独计时。`lastView()` 仅保留上个关闭窗口，迟到结果不修改已关闭统计。
- 将 `startObservation: session.startResource` 交给单个 NetworkPlugin。正文还需显式 bodies 和原网络开关许可。预算 budget 的 samplesPerMinute、resourcesPerMinute、logsPerMinute 和 sessionBytes 只约束新观察元数据与预留结果，业务数据仍需单独限流。查看 `status().budget`。
- 需关联启动错误时，在错误发生前调用 `const detach = session.attachEarly()`，保留至日志初始化完成后调用 `detach()`。仅支持配套脚本，未关联的历史错误和独立兜底报文不补写关联。
- 宿主时钟或 ID 回调可能同步结束动作、暂停采集或切页。被中断的创建操作可能返回 `undefined`。后续操作应从当前视图发起。已创建请求的完成信息仍保留原视图。启用 `idleTimeoutMs` 后，两次后台读取之间的单调时钟回退也会使原会话失效。
- 暂停使旧句柄失效。切换账号使用 `changeIdentity(递增代次)` 并重新授权。撤权停止新增观察，已交付及历史持久化数据需另行清理。
- `eventTransport(post)` 每次只执行一次尝试。回执须以自有数据属性提供 status 与 body，匹配版本 1、batchId、单项 logId 和持久标记。重复项还须同文，末片须确认整组。由原上传队列统一重试。 可选回执字段也要符合协议。重试延迟须为非负安全整数，回执字段非法时保留重试机会。
  请用普通数据对象返回回执。每个回执字段只读取一次，读到 `durable: false` 后再改值也不会确认成功。
- 每个动作只调用一次 `end()`，已发出的请求仍能完成。暂停、空闲过期、切换身份、重新授权、撤权或销毁都会解除旧句柄与会话的关联。旧句柄上的 `link` 仍描述原始事件，用完后请丢弃。

## 3.x 第二期 · 单库诊断

在已构建的源码目录打开 `examples/diagnostics.html`，或运行 `node examples/diagnostics.mjs`。无构建页面引入 `dist/aemeath-js.global.js` 后调用 `AemeathJs.startWebDiagnostics`。npm 使用下列入口。

```js
import { startWebDiagnostics } from 'aemeath-js/observation';
const d = startWebDiagnostics({ mode: 'local', scope: 'demo', identityEpoch: 1,
  policyVersion: 'v1', performance: true, allowExport: true });
d.route(); // 路由提交后调用。popstate 和 BFCache 恢复已监听，勿重复上报
const file = d.exportJSON();
d.stop(); // 撤权、切换身份或卸载
```

微信开发者工具使用独立的 `diagnostics.js`，保留原有小程序入口。页面初始化时将同一配置、`wx`、页面实例和该实例的数字 pageId 传给 `require('aemeath-js/diagnostics').startMiniDiagnostics(options, wx, page, pageId)`。已有更新监听者在回调中调用 `d.update(page, result)`，卸载时 `d.stop()`。详见仓库 `examples/miniapp-timing.md`。

单独使用小程序适配器和诊断入口时，TypeScript 项目可只使用 ES2020 标准库，无需添加 DOM 声明。浏览器适配器仍保留原生 Event 类型。

- `mode: 'off'` 不安装监听器。`local` 只在内存记录。`send` 需要显式提供 `post(batch)`，仅 `await d.send()` 发出一次诊断，返回值以逐项持久回执为准。并发调用不重复发送，重试时取响应（含 503）和匹配项中较长的有效 `retryAfterMs`。提前调用 `send()` 返回 `queued`，不会再次发请求。计时起点不可用或时钟退到起点之前时，从下一次有效读数开始重新等待完整时长。页面卸载时调用 `stop()` 释放页面引用，等待中的本地调用会返回 `forbidden`，已发出的请求无法撤回。参见 `examples/diagnostics.mjs`。`performance` 和 `allowExport` 分别授权。`sampleRate` 范围为 0 至 1。
- Web 诊断在切页或从 BFCache 恢复时开启新访问。时钟不可用、回退或视图数达到上限时，暂停记录指标，直到下一次成功切页或恢复。单条记录读取失败只跳过该条。处理一批记录时发生切页，会丢弃该批剩余记录。
- `diagnosticState(handle)` 可区分未加载 `not-loaded`、配置错误 `invalid`、关闭 `off`、撤权 `forbidden`、未采样 `not-sampled`、本地 `local`、待发送 `ready`、待确认 `queued`、已收件但索引未知 `unindexed` 和拒绝 `rejected`。`capabilities()` 报告观察能力。`exportJSON()` 返回独立 JSON 字符串，未授权时返回 `undefined`。
- 存满 128 个点后，符合条件的溢出数据仍计入 `status().dropped`，无需继续对交互耗时排序。越界数值不影响后续峰值。每次发送使用独立的指标和关联信息副本，`stop()` 后停止读取迟到回执。
- 算法 1 最多保存 128 个数值点并报告溢出。首载记录 TTFB、FCP 与 LCP 候选值。各访问单独记录 CLS 最大窗口、长任务和资源耗时。INP 是对最多 200 个可见交互 ID 的延迟估计，不能代替完整的线上 Web Vitals 统计。`resolveFrame(frame, map)` 只在 release 和 asset 都相同时调用宿主的 `lookup(line, column)`，行从 1 起，列从 0 起。不会下载 Source Map 或采集栈文本。

## 3.x 第三期 · 反馈索引

宿主库给数组或对象安装继承的 `toJSON` 时，诊断与反馈导出仍保留原有 JSON 结构。应用自己的序列化方式保持不变。

```js
import { createFeedbackIndex } from 'aemeath-js/observation';
const index = createFeedbackIndex(session, {
  allowed: () => consent.link,
  allowExport: () => consent.exportFeedback,
});
const detach = index.attach(recordingIndex); // 可选的 v1 端口
const origin = request.completion();
if (origin) index.mark('R1', origin); // 请求起点的访问，完成时可能已换页
const file = index.exportJSON();
detach?.();
index.dispose();
```

传入已授权、已开始访问的 `ObservationSession` 或提供 `snapshot()` 的现有诊断实例。传入请求前请确认 `completion()` 有值。仅传反馈编号时取当前页，第三个参数可显式指定录像 ID。使用不含用户信息的短编号。拒绝重复编号和跨会话绑定，最多 128 条。可直接省略连接器，原有日志、上传和独立诊断不受影响。

更换录制器前请先解绑。解绑后旧回调即使仍被保存也无法读取数据。注册期间若会话暂停、销毁或切换，`attach()` 返回 `undefined` 并释放连接。调用 `dispose()` 释放借用的数据源及授权回调，原会话仍由应用管理。解绑早期采集接口时，未交接的令牌也一同失效。观测字节预算忽略继承的 JSON 序列化方法。

权限回调应为无副作用的同步查询，可能多次调用。仅暂停导出时，内存里的反馈保留。关联权限失效会关闭索引并解除连接，重新授权后请新建索引。

宿主计时器回到当前限额窗口起点之前时，已用额度保留到新时钟走满一分钟，会话字节上限仍然有效。

连接器不安装平台监听器。宿主负责在换页、暂停或缺片前结束录像区间，先在双方授权有效时导出两个索引，再解绑。撤权时立即 `dispose()` 并清除已交付的副本。编号无法代替阅读许可。`examples/observation.mjs` 包含单库用法。
