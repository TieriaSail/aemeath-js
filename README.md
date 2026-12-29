<p align="center">
  <h1 align="center">aemeath-js</h1>
  <p align="center">A pure frontend logging & monitoring SDK. The frontend does the heavy lifting — your backend just stores and cleans up.</p>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/aemeath-js"><img src="https://img.shields.io/npm/v/aemeath-js.svg?style=flat-square" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/aemeath-js"><img src="https://img.shields.io/npm/dm/aemeath-js.svg?style=flat-square" alt="npm downloads"></a>
  <a href="https://img.shields.io/bundlephobia/minzip/aemeath-js"><img src="https://img.shields.io/bundlephobia/minzip/aemeath-js?style=flat-square&label=minzip" alt="bundle size"></a>
  <a href="https://www.typescriptlang.org/"><img src="https://img.shields.io/badge/TypeScript-5.0+-blue.svg?style=flat-square" alt="TypeScript"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/aemeath-js.svg?style=flat-square" alt="license"></a>
</p>

<p align="center">
  <b>English</b> | <a href="./README.zh_CN.md">中文</a>
</p>

> **3.x is in development and unpublished.** Existing 2.x calls remain supported. See the [optional API and runnable example](#observation).

---

## What it does

Error tracking, log management, and performance monitoring — all handled in the browser. Your backend only needs to receive and store the data.

- **🌲 Tree-shakable** — Import what you need. Unused code is never bundled.
- **🔓 Frontend-driven** — Queuing, retry, caching, and deduplication run client-side.
- **🌐 Framework support** — React, Vue, vanilla JS, jQuery.
- **🔧 Build tool support** — Vite, Webpack 4+, Rsbuild.

## Multi-Platform Support

aemeath-js v2.0 supports **browsers** and **miniapps** through a `PlatformAdapter` pattern. Platform detection is automatic — browser users experience zero changes.

| Platform | Support | Notes |
|----------|---------|-------|
| **Browser** | ✅ Auto-detected | Zero config, works out of the box |
| **MiniApps** | ✅ Via adapter | WeChat, Douyin/TikTok, Baidu pass global directly; **Alipay is auto-wrapped** |
| **Taro / uni-app** | ✅ Via adapter | Pass the appropriate adapter to `initAemeath` |
| **Node.js** | ❌ Not supported | Architecture is extensible for future support |

**New exports:** `createBrowserAdapter`, `createMiniAppAdapter`, `createNoopAdapter`, `detectPlatform`, `setPlatform`, `resetPlatform`  
**New types:** `PlatformAdapter`, `PlatformType`, `MiniAppVendor`

`initAemeath()` accepts an optional `platform` option. `PerformancePlugin` is browser-only and not enabled by default.

```typescript
// MiniApp usage (e.g. WeChat)
import { initAemeath, createMiniAppAdapter } from 'aemeath-js';

initAemeath({
  platform: createMiniAppAdapter('wechat', wx),
  upload: async (log) => { /* ... */ return { success: true }; },
});
```

## Installation

```bash
npm install aemeath-js
```

<details>
<summary>yarn / pnpm</summary>

```bash
yarn add aemeath-js
# or
pnpm add aemeath-js
```
</details>

## Quick Start

```typescript
// Initialize once (e.g. in main.ts)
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
      : { success: false, shouldRetry: true, retryReason: 'server', error: data.message };
  },
  context: {
    userId: '12345',
    appVersion: '1.0.0',
  },
});
```

```typescript
// Use anywhere
import { getAemeath } from 'aemeath-js';

const logger = getAemeath();
logger.info('User logged in');
logger.error('Something went wrong', { error });
logger.updateContext('userId', '67890');
```

**What's included by default?** `initAemeath()` automatically enables the following plugins. No extra `.use()` needed:

| Plugin | Default | How to disable |
|--------|---------|----------------|
| `ErrorCapturePlugin` | ✅ Enabled | `errorCapture: false` |
| `SafeGuardPlugin` | ✅ Enabled | `safeGuard: { enabled: false }` |
| `NetworkPlugin` | ✅ Enabled | `network: { enabled: false }` |
| `UploadPlugin` | When `upload` is provided | Don't pass `upload` |
| `OfflinePersistencePlugin` | When `upload` is provided | `offlinePersistence: false` |
| `PayloadSanitizePlugin` | Cleans attachments with a 60,000-byte limit by default | `payloadSanitize: false` disables all cleaning |
| `BeforeSendPlugin` | Installed by default. Runs your hook only when supplied | Omit the callback |
| `EarlyErrorCapturePlugin` | When build plugin is configured | — |

**Upgrades require no additional plugin.** The policy and [whole-report codec](./docs/en/14-payload-codec.md) are off by default. The root entry excludes gzip. Omit `deduplication` to keep content merging. To count same-title events separately, set
`deduplication: { strategy: 'logId', levels: ['track'] }` on first initialization. See [installation and selection](./docs/en/13-deduplication.md) for the `2.14.0-beta.0` target.
When identical submissions need just one acknowledgment, consider [`custom` and per-call receipts](./docs/en/13-deduplication.md#sharing-one-pending-upload).
Install [SubmissionPlugin](./docs/en/15-submission.md) to observe filtering, admission, persistence and delivery per call. For shared group totals alone, use `delivery:group`.

**Upgrading to 2.15** Existing applications with `upload` now default to `before-send`. The SDK attempts to store online logs locally before sending them. Unacknowledged records have a default retention of 7 days. The emergency cache covers the gap before commit for up to 48 hours from each write. Allow for extra latency, redact sensitive data and deduplicate by `logId` on the server.
To keep the old defaults, pass both `offlinePersistence: { strategy: 'on-failure' }` and `cache: { ttl: 3600000 }` at first initialization. Use `offlinePersistence: false` to disable local retention. See [upgrade guidance, storage budgets and fallback](./docs/en/11-offline-persistence.md).

> 💡 **Need more capabilities?** You can still `.use()` additional plugins on the singleton at any time. Duplicate `.use()` calls are safely ignored — if a plugin is already installed, it won't be added again.

### Browser (No Build Tools)

For jQuery, vanilla JS, or static HTML pages — no npm required:

```html
<script src="https://unpkg.com/aemeath-js/dist/aemeath-js.global.js"></script>
<script>
  AemeathJs.init({
    upload: function(log) {
      fetch('/api/logs', { method: 'POST', body: JSON.stringify(log) });
    }
  });

  var logger = AemeathJs.getAemeath();
  logger.info('Page loaded');
</script>
```

## Plugins

All plugins are optional. Only import what you need — unused plugins are tree-shaken away.

> Tree-shaking applies when you compose a logger yourself (`new AemeathLogger()` + `.use()`).
> The `initAemeath()` convenience entry references every plugin it can install from a runtime
> branch, so its bundle includes them regardless of your options. Use the manual composition
> path if you are optimizing for size.

| Plugin | Description | Size |
|--------|-------------|------|
| `ErrorCapturePlugin` | Auto-capture global errors, unhandled rejections, resource failures | ~3KB |
| `EarlyErrorCapturePlugin` | Capture errors before React/Vue mounts (requires build plugin) | ~3KB |
| `UploadPlugin` | Upload logs with priority queue, retry, and local cache | ~5KB |
| `DeduplicationPlugin` | Optional per-level independent or shared delivery ([setup](./docs/en/13-deduplication.md)) | — |
| `SubmissionPlugin` | Optional per-call tickets. Requires an upload plugin | — |
| `PerformancePlugin` | 🌐🧪 Web Vitals performance monitoring — **browser only** ([learn more](./docs/en/6-performance-monitoring.md)) | ~4KB |
| `NetworkPlugin` | Monitor fetch/XHR requests (errors, slow requests) | ~3KB |
| `SafeGuardPlugin` | Rate limiting, recursion guard, error budget | ~3KB |
| `BeforeSendPlugin` | 🛡️ End-of-pipeline interceptor for redaction / filtering ([docs](./docs/en/9-before-send.md)) | <1KB |
| `PayloadSanitizePlugin` | 🧼 **On by default**. Cleans attachments and splits large entries. [Disable only the size limit](./docs/en/10-payload-sanitize.md) | ~2KB |
| `PayloadCodecPlugin` | Optional, off by default. Enable [whole-report compression](./docs/en/14-payload-codec.md) after receiver support | — |
| `CrashDetectionPlugin` | Explicit browser worker recovery of suspected previous-page termination ([docs](./docs/en/12-crash-detection.md)); optional subpath only | Separate worker |
| `OfflinePersistencePlugin` | 📴 Attempt storage before sending and replay after restart or reconnect ([docs](./docs/en/11-offline-persistence.md)) | ~4KB |

> Need to control plugin execution order? See [Plugin Ordering](./docs/en/8-plugin-ordering.md) (priority field).

### Never lose a log to a flaky network

> ⚠️ **Backend idempotency is required.** Reliable delivery is at-least-once: your
> backend must enforce uniqueness on `(project/tenant, logId)` and treat an already
> accepted `logId` as success. `requestId` changes on every attempt and must not be used
> for deduplication.

```ts
import { initAemeath, classifyHttpUploadResponse } from 'aemeath-js';

initAemeath({
  upload: async (log) => {
    const res = await fetch('/api/logs', { method: 'POST', body: JSON.stringify(log) });
    return classifyHttpUploadResponse(res.status, res.headers.get('Retry-After'));
  },
  // offlinePersistence defaults to true; set false to forbid local persistence
  onDrop: (log, info) => console.warn('dropped', info.reason, log.logId),
});
```

Going offline now pauses the queue instead of burning through the retry budget.
Retryable failures back off and enter a recoverable `parked` state after the hot retry
budget is exhausted; only terminal failures and bounded-capacity eviction are drops. See
[UploadPlugin](./docs/en/4-upload-plugin.md) and
[Offline Persistence](./docs/en/11-offline-persistence.md).

For one deduplicated view across memory and disk, call
`getAemeath().getDeliveryStatus()`. Its `totalPending` is a union by stable `logId`, not
the sum of two overlapping queues.

### `beforeSend` — privacy & redaction

```ts
import { initAemeath } from 'aemeath-js';

initAemeath({
  upload: async (log) => { /* ... */ },
  // Modify, drop, or pass through every log entry (incl. auto-captured network logs).
  // NetworkPlugin tags network logs as `errorCategory: 'http'` and writes
  // url / requestData / responseData on `entry.context` (see docs/en/9-before-send.md).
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

Return `null` to drop the entry entirely. See [docs/en/9-before-send.md](./docs/en/9-before-send.md) for full reference.

## Framework Integrations

> ⚠️ **Important:** Always call `initAemeath()` first in your app entry (e.g. `main.ts`). The framework integrations below do **not** replace initialization — they simply provide convenient ways to access the same singleton instance within your components.

| Framework | Import Path | Key Exports |
|-----------|-------------|-------------|
| **React** 16.8+ | `aemeath-js/react` | `AemeathErrorBoundary`, `useAemeath()`, `useErrorCapture()`, `withErrorBoundary()` |
| **Vue** 3+ | `aemeath-js/vue` | `createAemeathPlugin()`, `useAemeath()`, `useErrorCapture()` |
| **Vanilla JS / jQuery** | `aemeath-js` | Core API (no extra import needed) |

<details>
<summary><b>React Example</b></summary>

```tsx
// main.tsx — Step 1: Initialize (same as Quick Start)
import { initAemeath } from 'aemeath-js';

initAemeath({
  upload: async (log) => { /* ... */ return { success: true }; },
});
```

```tsx
// App.tsx — Step 2: Use framework integration
import { AemeathErrorBoundary, useAemeath } from 'aemeath-js/react';

function App() {
  return (
    <AemeathErrorBoundary
      fallback={(error, reset) => (
        <div>
          <p>Error: {error.message}</p>
          <button onClick={reset}>Retry</button>
        </div>
      )}
    >
      <MyApp />
    </AemeathErrorBoundary>
  );
}

// useAemeath() returns the same instance created by initAemeath()
function MyComponent() {
  const logger = useAemeath();
  logger.info('Component mounted');
  return <div>...</div>;
}
```
</details>

<details>
<summary><b>Vue 3 Example</b></summary>

```ts
// main.ts — Step 1: Initialize (same as Quick Start)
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
<!-- MyComponent.vue — Step 2: useAemeath() returns the same singleton -->
<script setup>
import { inject } from 'vue';
import { useAemeath } from 'aemeath-js/vue';

const logger = useAemeath(inject);
logger.info('Component setup');
</script>
```
</details>

## Build Tool Plugins

| Build Tool | Early Error Capture | SourceMap Upload |
|------------|---------------------|------------------|
| **Vite** 2+ | `aemeath-js/build-plugins/vite` | `aemeath-js/build-plugins/vite-sourcemap` |
| **Webpack** 4+ | `aemeath-js/build-plugins/webpack` | `aemeath-js/build-plugins/webpack-sourcemap` |
| **Rsbuild** 1+ | `aemeath-js/build-plugins/rsbuild` | `aemeath-js/build-plugins/rsbuild-sourcemap` |

<details>
<summary><b>Vite Example</b></summary>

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
<summary><b>Webpack Example</b></summary>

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
<summary><b>Rsbuild Example</b></summary>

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

## Bundle Size

| Configuration | Size | What's Included |
|---------------|------|-----------------|
| Core only | ~2KB | Logger + event system |
| + Error Capture | ~5KB | + global error handlers |
| + Upload | ~10KB | + queue, retry, cache |
| All plugins | ~15KB | Everything |

## Custom Plugin

```typescript
import type { AemeathPlugin, AemeathInterface } from 'aemeath-js';

class MyPlugin implements AemeathPlugin {
  readonly name = 'my-plugin';
  readonly version = '1.0.0';

  install(logger: AemeathInterface) {
    logger.on('log', (entry) => {
      // your custom logic
    });
  }

  uninstall(logger: AemeathInterface) {
    // cleanup
  }
}

logger.use(new MyPlugin());
```

## Documentation

| Document | Description |
|----------|-------------|
| **[Quick Start](./QUICK_START.md)** | Step-by-step setup guide |
| **[Error Capture](./docs/en/1-error-capture.md)** | Global error capture plugin |
| **[Early Error Capture](./docs/en/2-early-error-capture.md)** | Pre-mount error capture + build plugins |
| **[SourceMap Parser](./docs/en/3-sourcemap-parser.md)** | Parse obfuscated error stacks |
| **[Upload Plugin](./docs/en/4-upload-plugin.md)** | Log upload with queue & retry |
| **[Global Context](./docs/en/5-global-context.md)** | Attach context to every log |
| **[Performance Monitoring](./docs/en/6-performance-monitoring.md)** | 🌐🧪 Web Vitals performance monitoring — **browser only**, experimental |
| **[WeChat Miniprogram Support](./docs/en/7-miniprogram-support.md)** | Native support via `miniprogram` field & slim bundle |
| **[Plugin Ordering](./docs/en/8-plugin-ordering.md)** | 🧩 Control plugin execution order via `priority` |
| **[`beforeSend` Hook](./docs/en/9-before-send.md)** | 🛡️ End-of-pipeline interceptor for redaction / filtering |
| **[Payload Sanitize](./docs/en/10-payload-sanitize.md)** | 🧼 Data URL / Blob placeholders, oversized payload split |
| **[Offline Persistence](./docs/en/11-offline-persistence.md)** | 📴 Store before sending and replay after restart or reconnect |
| **[Deduplication](./docs/en/13-deduplication.md)** | Choose, install and verify a policy for same-title samples |
| **[Whole-report compression](./docs/en/14-payload-codec.md)** | Setup, [splitting and reassembly](./docs/en/14-payload-codec.md#splitting-after-compression), standalone decoding and rollback |
| **[Submission tickets](./docs/en/15-submission.md)** | Per-call outcomes, observation deadlines, retries and group totals |
| **[Browser Usage](./docs/en/0-browser-usage.md)** | Script tag usage (no build tools) |

> 📖 中文文档：[查看中文 README](./README.zh_CN.md) | [快速开始](./QUICK_START.zh_CN.md) | [模块文档](./docs/zh/)

## Compatibility

### Browser

All packages (ESM, CJS, IIFE) are built with **ES2017** target and can run directly in the following browsers:

| Environment | Minimum Version | Notes |
|-------------|----------------|-------|
| Chrome | 64+ | Full support |
| Firefox | 69+ | Full support |
| Safari | 12+ | Full support |
| Edge | 79+ (Chromium) | Full support |
| iOS Safari | 12+ | Full support |
| Android WebView | 64+ | Full support |
| IE | ❌ Not supported | Use browser bundle with polyfills if needed |

### Supporting Older Browsers (Chrome < 64)

If your `browserslist` includes browsers older than the versions listed above, you need to add aemeath-js to your build tool's transpilation scope:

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

Vite uses esbuild which skips `node_modules` by default. For production builds targeting legacy browsers, use `@vitejs/plugin-legacy`:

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

### WeChat Miniprogram

Since `2.3.0-beta.0`, aemeath-js ships a dedicated slim bundle at `dist-miniprogram/` that is picked up by the WeChat DevTools "Build npm" step via the `miniprogram` field — **no bundler workaround required**.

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

| Environment | Minimum Version | Notes |
|-------------|----------------|-------|
| WeChat base library | 2.0+ | ES2017 syntax, CJS single-file bundle |
| Taro / uni-app | Latest | Uses main entry; see [miniprogram docs](./docs/en/7-miniprogram-support.md) |

The miniprogram bundle excludes browser-only plugins (`BrowserApiErrorsPlugin`, `PerformancePlugin`, `EarlyErrorCapturePlugin`) and requires **explicit `platform` injection** via `createMiniAppAdapter(vendor, wx)`. See the [WeChat Miniprogram Support](./docs/en/7-miniprogram-support.md) guide for the full API surface.

### Node.js

| Usage | Minimum Version | Notes |
|-------|----------------|-------|
| Build plugins (Vite/Webpack/Rsbuild) | Node 16+ | Runs in build tool process |
| SourceMap Parser | Node 16+ | Server-side stack parsing |
| Core / Plugins | Browser only | Requires `window`, `document` |

### Build Tools

| Tool | Supported Versions | Integration |
|------|-------------------|-------------|
| **Vite** | 2.0+ | First-class plugin support |
| **Webpack** | 4.0+ | Plugin + Loader support |
| **Rsbuild** | 1.0+ | First-class plugin support |
| **Rollup** | 2.0+ | Via Vite plugin |
| **esbuild** | 0.14+ | Works with ESM/CJS output |
| **tsup** | 6.0+ | Works out of the box |

### Frameworks

| Framework | Supported Versions | Integration |
|-----------|-------------------|-------------|
| **React** | 16.8+ (Hooks) | `aemeath-js/react` — ErrorBoundary, hooks |
| **Vue** | 3.0+ | `aemeath-js/vue` — Plugin, composables |
| **Next.js** | 12+ | Works with React integration |
| **Nuxt** | 3+ | Works with Vue integration |
| **Vanilla JS / jQuery** | Any | Core API, no extra imports |

### Module Formats

| Format | File | Target | Usage |
|--------|------|--------|-------|
| **ESM** | `dist/index.js` | ES2017 | `import` — modern bundlers |
| **CJS** | `dist/index.cjs` | ES2017 | `require()` — Node.js, older bundlers |
| **IIFE** | `dist/aemeath-js.global.js` | ES2017 | `<script>` tag — no build tools |
| **WeChat Miniprogram** | `dist-miniprogram/index.js` | ES2017 | Slim CJS bundle resolved via `miniprogram` field — see [docs](./docs/en/7-miniprogram-support.md) |

## Also Check Out

If you need **session recording & user behavior replay**, check out [**sigillum-js**](https://github.com/TieriaSail/sigillum-js) — a lightweight session recording library.

Together, **aemeath-js** (logging & monitoring) + **sigillum-js** (session replay) provide a complete frontend observability solution — all data stays on your own servers.

## Contributing

Issues and feature requests are welcome! Feel free to [open an issue](https://github.com/TieriaSail/aemeath-js/issues).

## License

[MIT](./LICENSE) © TieriaSail

---

> Built with AI assistance.

<a id="observation"></a>

## Optional observation (3.0.0-beta.1)

The optional `aemeath-js/observation` entry has no recorder or server dependency.
Create one session per runtime after permission is granted. No grant means off.
`local` permits manual measurements only. `send` additionally allows opted-in
log and network observations. Neither setting changes pre-existing logger options.

With dependencies installed in the 3.x checkout, run `npm run example:observation`. This builds the SDK and runs `examples/observation.mjs` with local fixtures. `npm run verify` also compiles and executes both translated examples from the packed archive as ESM and CommonJS.

**From 2.x.** Keep your existing `initAemeath` or `AemeathLogger` setup. Install `ObservationPlugin` once and keep the existing uploader. The snippet owns its local logger. Let the host dispose of any shared instance. An existing `context.link` is preserved. The runnable example covers two requests per action, completion after navigation, receipt retries and identity changes.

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
    const request = play?.request() // Mark dispatch without network I/O
    const link = request?.completion() // In production call this when the request settles
    const result = play?.end('success')
    return { link, result, summary: view?.end()?.view }
  } finally {
    logger.destroy()
    session.destroy()
  }
}
```

- Use opaque ASCII IDs up to 128 characters. Missing measurements are valid.
  Pass the same source object to `autoAction(name, source)` and `startAction`
  for one interaction. Automatic actions require a host adapter and an allowlist.
  `startDuration` creates a sample, not a new user action. `lastView()` keeps a
  single closed view. Pending actions and resources do not change a closed summary.
- Pass `startObservation: session.startResource` to one NetworkPlugin instance.
  Body observation requires `bodies: true` and the relevant network options.
  `status().budget` accounts for newly created observation metadata and reserved
  outcomes only. It does not limit business payloads. Handle upload limits separately.
- Optional `const detach = session.attachEarly()` links subsequent events from
  the matching early capture script to this session until handoff. Install before
  the first error and keep it attached through logger initialization. Call `detach()`
  at teardown. No link is added to standalone fallback JSON or older errors.
- A host clock or ID callback may synchronously close an action, pause or switch views. An interrupted operation can return `undefined`. Start new work under the current view. A request already created keeps its original view on completion. With `idleTimeoutMs`, a backwards monotonic clock expires the session even between two background reads.
- `pause()` invalidates handles. `resume()` starts a new clock anchor. Use
  `changeIdentity(nextEpoch)` and reauthorize on account changes. `revoke()` stops
  new observations. Delete already delivered or persisted copies separately.
- `eventTransport(post)` adapts the existing upload callback to one attempt.
  Return an object with own HTTP status and decoded body fields. Match version 1,
  batchId and a single results item by logId. Accepted and duplicate require durable
  true, duplicates require sameContent true, final fragments require completedGroup.
  Only the upload queue retries. Do not treat an HTTP 200 alone as delivery.
  Optional receipt fields must also be valid. Use nonnegative safe integers for retry delays. Malformed receipts leave the item eligible for retry.
  Use plain data for each receipt. The adapter reads each receipt field once, so a later change to `durable` cannot confirm an item.
- Call `end()` once per span. Requests already started can still finish. Pause, idle expiry, identity changes, a new grant, revocation and destruction detach old handles from the session. A retained `link` still describes its original event. Drop it when you no longer need it.

## 3.x phase two · standalone diagnostics

Open `examples/diagnostics.html` after building or run `node examples/diagnostics.mjs`. A plain script can load `dist/aemeath-js.global.js` and call `AemeathJs.startWebDiagnostics`. For npm use the following entry.

```js
import { startWebDiagnostics } from 'aemeath-js/observation';
const d = startWebDiagnostics({ mode: 'local', scope: 'demo', identityEpoch: 1,
  policyVersion: 'v1', performance: true, allowExport: true });
d.route(); // after router commit, skip popstate and BFCache restores handled automatically
const file = d.exportJSON();
d.stop(); // revoke, sign out or unmount
```

For WeChat, use the independent companion `require('aemeath-js/diagnostics').startMiniDiagnostics(options, wx, page, pageId)` once per page instance. Forward existing update callbacks via `d.update(page, result)`. Stop on unload. See `examples/miniapp-timing.md` in the repository.

TypeScript consumers of the mini program adapter and diagnostics can use the ES2020 library without DOM declarations. Browser adapters retain the native Event type.

- `off` installs nothing. `local` keeps data in memory. `send` requires `post(batch)` and an explicit `await d.send()` for each attempt. Concurrent calls share one pending event. On retry, wait for the longer valid `retryAfterMs` from the response (including 503) and its matching item. Calling `send()` sooner returns `queued` without another request. If the start time is unavailable or the clock moves behind it, the full wait starts at the next usable reading. Call `stop()` on teardown to release page references and settle a pending local wait as `forbidden`. This cannot recall an outgoing request. See `examples/diagnostics.mjs`. Grant performance and JSON export separately. Set `sampleRate` between 0 and 1.
- Web diagnostics start a new visit on a route change or BFCache restore. If the clock fails, goes backwards or the view limit is reached, measurements pause until the next successful transition. A broken entry is skipped individually. A navigation during delivery discards the rest of that batch.
- `diagnosticState(handle)` reports `not-loaded`, `invalid`, `off`, `forbidden` after revocation, `not-sampled`, `local`, `ready`, `queued`, `unindexed` for durable receipt with unknown search visibility, or `rejected`. Inspect `capabilities()` and save `exportJSON()` only when authorized.
- After 128 points, eligible events still increment `status().dropped` without sorting interaction durations again. Invalid readings cannot replace a valid peak. Calling `stop()` also stops reading late receipts. Each attempt gets a separate copy of the metrics and link.
- Algorithm 1 retains 128 numeric points and counts overflow. Initial navigation collects TTFB, FCP and LCP candidates. Per-visit data includes peak CLS windows, long tasks, resource timings and a partial INP estimate based on at most 200 observed interaction IDs. For source maps, `resolveFrame(frame, map)` calls your local `lookup(line, column)` only for exact release and asset matches. Use one-based lines and zero-based columns. The SDK downloads no maps and collects no stack text here.

## 3.x phase three · feedback index

Diagnostic and feedback exports keep the same JSON structure if a host library installs an inherited `toJSON` on arrays or objects. Application serialization is unchanged.

```js
import { createFeedbackIndex } from 'aemeath-js/observation';
const index = createFeedbackIndex(session, {
  allowed: () => consent.link,
  allowExport: () => consent.exportFeedback,
});
const detach = index.attach(recordingIndex); // optional v1 port
const origin = request.completion();
if (origin) index.mark('R1', origin); // origin view, even if completion happened later
const file = index.exportJSON();
detach?.();
index.dispose();
```

Borrow a granted `ObservationSession` with an active view or a diagnostic instance with `snapshot()`. Check completion before passing it. Omit the origin to mark the current view. Supply a third argument for an explicit recording ID. Use opaque identifiers. The index accepts up to 128 unique points and rejects other sessions. Logging and uploads remain independent.

Disconnect before replacing a recorder. A retained reader becomes inert after detach. If registration pauses, destroys or replaces the session, `attach()` returns `undefined` and releases the connection. Call `dispose()` to drop the borrowed provider and permission callbacks. The session itself remains yours. Detaching the early capture bridge also retires pending tokens. Observation byte budgets ignore inherited JSON serializers.

Keep permission callbacks synchronous and side-effect free. They may run several times. Disabling export alone preserves local points. Losing link permission closes the index and disconnects its peer. Create a new index after restoring access.

If the host clock restarts before the current limit window, the existing usage carries over for another minute on the new clock. The session byte limit still applies.

No platform listeners are installed. End recording intervals before navigation, pause or loss. Export both indexes with separate permissions before detaching. Dispose immediately on withdrawal and discard previous copies. A reference number conveys no read permission. See `examples/observation.mjs` for the single-package example.
