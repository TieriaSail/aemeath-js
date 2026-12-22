# Quick Start

> [中文版](./QUICK_START.zh_CN.md)

## Choose Your Project Type

---

### 📄 No Build Tools (jQuery / Vanilla JS / Static HTML)

**No npm, no bundler — just add `<script>` tags:**

```html
<!DOCTYPE html>
<html>
<head>
  <!-- 1. Early error capture (optional, must be first) -->
  <script src="https://unpkg.com/aemeath-js/scripts/early-error.js"></script>

  <!-- 2. Core (~24KB) -->
  <script src="https://unpkg.com/aemeath-js/dist/aemeath-js.global.js"></script>
</head>
<body>
  <script src="https://code.jquery.com/jquery-3.6.0.min.js"></script>
  <script>
    // 3. Initialize
    AemeathJs.init({
      upload: function(log) {
        $.post('/api/logs', log);
        // or use native fetch:
        // fetch('/api/logs', { method: 'POST', body: JSON.stringify(log) });
      }
    });

    // 4. Use
    var logger = AemeathJs.getAemeath();
    logger.info('Page loaded');

    // jQuery example
    $('#myButton').click(function() {
      logger.info('Button clicked', { context: { buttonId: 'myButton' } });
    });

    // Catch errors
    try {
      riskyOperation();
    } catch (e) {
      logger.error('Operation failed', { error: e });
    }
  </script>
</body>
</html>
```

**Browser API:**

```javascript
// Initialize
AemeathJs.init({
  upload: function(log) { /* ... */ },  // Upload function
  errorCapture: true,                    // Auto capture errors (default: true)
  browserApiErrors: true,                // Enhanced capture in WebView (default: true)
  safeGuard: true,                       // Safety guard (default: true)
  enableConsole: true,                   // Console output (default: true)
  level: 'info'                          // Log level: debug/info/track/warn/error
});

// Get logger instance
var logger = AemeathJs.getAemeath();

// Log messages
logger.debug('Debug message');
logger.info('Info message');
logger.track('Button clicked', { tags: { page: '/home', action: 'click' } });
logger.warn('Warning message');
logger.error('Error message');
```

> `track()` shares the same priority as `info()` and is designed for simple business tracking (e.g. page views, button clicks). It keeps tracking data separate from general informational logs.

**CDN URLs:**

| CDN | URL |
|-----|-----|
| unpkg | `https://unpkg.com/aemeath-js/dist/aemeath-js.global.js` |
| jsDelivr | `https://cdn.jsdelivr.net/npm/aemeath-js/dist/aemeath-js.global.js` |

---

### 📦 Bundled Projects (Vite / Webpack / Rsbuild)

**Install:**

```bash
npm install aemeath-js
```

**Initialize once, use everywhere.**

```typescript
// src/main.ts - Initialize once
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
// src/anywhere.ts - Use anywhere
import { getAemeath } from 'aemeath-js';

const logger = getAemeath();
logger.info('Hello World'); // context is automatically attached

// Update context dynamically
logger.updateContext('userId', '67890');
```

**What's included by default?** `initAemeath()` automatically enables these plugins:

| Plugin | Default | How to disable |
|--------|---------|----------------|
| `BrowserApiErrorsPlugin` | ✅ Enabled | `browserApiErrors: false` |
| `ErrorCapturePlugin` | ✅ Enabled | `errorCapture: false` |
| `SafeGuardPlugin` | ✅ Enabled | `safeGuard: { enabled: false }` |
| `NetworkPlugin` | ✅ Enabled | `network: { enabled: false }` |
| `UploadPlugin` | When `upload` is provided | Don't pass `upload` |
| `EarlyErrorCapturePlugin` | When build plugin is configured | — |

> 💡 **Need more capabilities?** You can `.use()` additional plugins at any time. Duplicate `.use()` calls are safely ignored.

---

## 📦 Plugins Overview

| Plugin | Description | Size | Required? |
|--------|-------------|------|-----------|
| **BrowserApiErrorsPlugin** | Enhanced error capture in WebView / cross-origin | ~2KB | Recommended |
| **ErrorCapturePlugin** | Capture global errors | ~3KB | Recommended |
| **EarlyErrorCapturePlugin** | Errors before React/Vue mount | +3KB | Optional |
| **UploadPlugin** | Upload to server | +5KB | Optional |
| **DeduplicationPlugin** | Separate same-title events ([setup](./docs/en/13-deduplication.md)) | — | Optional, off by default |
| **SubmissionPlugin** | [Per-call admission, persistence and delivery](./docs/en/15-submission.md) | — | Optional, requires upload |
| **SourceMap Parser** | Parse obfuscated stacks | +6KB | Optional |
| **PerformancePlugin** | 🌐🧪 Web Vitals monitoring — **browser only**, experimental ([learn more](./docs/en/6-performance-monitoring.md)) | +4KB | Optional |
| **SafeGuardPlugin** | Prevent logger crashes | +3KB | Recommended for production |
| **PayloadSanitizePlugin** | Data URL / oversized payload handling ([docs](./docs/en/10-payload-sanitize.md)) | +2KB | **On by default** |
| **PayloadCodecPlugin** | [Whole-report compression and decoding](./docs/en/14-payload-codec.md) | — | Optional, off by default |
| **OfflinePersistencePlugin** | Attempt storage before transport and replay after restart ([docs](./docs/en/11-offline-persistence.md)) | +4KB | Default with `upload` |

### How can I keep attachment cleaning and send whole entries?

Keep the default limit unless your gateway and storage can handle whole reports. To opt in on first initialization,
set [`payloadSanitize: { maxBytes: false }`](./docs/en/10-payload-sanitize.md) in the `2.10.0-beta.0` target.
It applies to all levels without an extra plugin. Top-level `payloadSanitize: false` disables attachment cleaning too.

Only [enable whole-report compression](./docs/en/14-payload-codec.md) once the receiver supports `whole-v1`. No extra npm package is required. Select `logId` for levels that carry independent same-title reports.

### Do I need a deduplication plugin?

Skip it for general monitoring or a drop-in upgrade. The `2.9.0-beta.0` target includes the plugin in the SDK. No extra npm package is required.
If each `track` call needs its own delivery, pass the policy on **first** initialization and keep your existing upload and privacy settings.

```ts
import { initAemeath, type AemeathInitOptions } from 'aemeath-js';

export function initBusinessLogs(options: AemeathInitOptions) {
  return initAemeath({
    ...options,
    deduplication: { strategy: 'logId', levels: ['track'] },
  });
}
```

Add `info` only if it also carries independent reports. Selected levels skip content merging, so traffic can increase.
Omitting `levels` selects every level, including errors. See [manual setup, verification and rollback](./docs/en/13-deduplication.md).

**On-demand loading examples:**

```typescript
// Error capture only (3KB)
initAemeath({ errorCapture: true });

// Error + Upload (8KB)
initAemeath({
  errorCapture: true,
  upload: async (log) => { /* ... */ return { success: true }; },
});

```

---

## 🔧 Build Configuration (Optional)

### Early Error Capture (Requires Build Plugin)

Choose the plugin for your build tool:

**Vite:**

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

**Webpack (4.0+):**

```javascript
// webpack.config.js
const { AemeathEarlyErrorWebpackPlugin } = require('aemeath-js/build-plugins/webpack');

module.exports = {
  plugins: [
    new AemeathEarlyErrorWebpackPlugin({
      enabled: process.env.NODE_ENV === 'production',
      // mode: 'auto' - auto-detect: inject if html-webpack-plugin exists, else output file
      // mode: 'file' - force output standalone file (no html-webpack-plugin needed)
    }),
  ],
};
```

> 💡 **Tip**: Default `mode: 'auto'`. Without html-webpack-plugin, it outputs `aemeath-early-error.js`.

**Rsbuild:**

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

> ⚠️ **Note**: Webpack 3 is not supported. Webpack 4+ with html-webpack-plugin 4+ is required for inject mode.

### SourceMap Upload (Optional)

**Vite:**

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

**Webpack:**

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

**Rsbuild:**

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

### SourceMap Parser (Optional)

```typescript
import { createParser } from 'aemeath-js/parser';

const parser = createParser({
  sourceMapBaseUrl: 'https://cdn.example.com/sourcemaps/dist/1.0.0',
});

const result = await parser.parse(errorStack);
```

### Network Monitoring (Enabled by Default)

Automatically monitors fetch and XMLHttpRequest. Large resources (mp3/mp4/png/jpg, etc.) are excluded from slow request detection by default.

```typescript
import { initAemeath, classifyHttpUploadResponse } from 'aemeath-js';

initAemeath({
  network: {
    logTypes: ['error', 'slow'],  // Only log errors and slow requests
    slowThreshold: 5000,          // Slow request threshold: 5s
  },
});

// Custom exclusion list
initAemeath({
  network: {
    slowRequestExcludePatterns: ['.mp3', '.wav', '.ogg', '.m4a', '.mp4'],
  },
});

// Monitor all resources (including large files)
initAemeath({
  network: {
    monitorAllSlowRequests: true,
  },
});
```

#### Safe Fetch response-body capture

`captureResponseBody` remains enabled by default, but Fetch bodies are captured only for explicit
text, JSON, and XML content types. Binary responses, downloads (`Content-Disposition: attachment`),
SSE, and responses without `Content-Type` still produce network metadata, but their bodies are not
cloned or read. Fetch returns the original `Response` as soon as headers are available; eligible body
capture continues in the background.

`maxResponseBodySize` limits retained and decoded bytes (10 KB by default); capture never calls
`response.text()` for the full body. A stream read may yield a larger source chunk, but only the
configured prefix is retained. `responseBodyCaptureTimeout` (2 seconds by default) cancels stalled
capture branches. Size or deadline truncation is exposed as `context.responseDataTruncated = true`.
Use `shouldCaptureResponseBody` when an API uses a custom textual content type:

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

The callback applies to browser Fetch instrumentation only. Returning `false` skips the body while
retaining URL, method, status, duration, and error metadata. Pending capture readers are cancelled on
plugin teardown, and Fetch events retain the route ownership determined when the request started.
`excludeUrls` still excludes the entire network event. Invalid size or timeout values fall back to the
finite defaults.

### Route Scope (Optional)

Not every page needs monitoring. Use `routeMatch` to control which routes are monitored — applies to **all** capabilities (error capture, network monitoring, performance monitoring).

```typescript
initAemeath({
  routeMatch: {
    excludeRoutes: ['/admin', '/debug', '/logger-viewer'],
  },
  upload: async (log) => { /* ... */ return { success: true }; },
});
```

`excludeRoutes` takes priority over `includeRoutes`. Example: monitor `/app/*` except `/app/debug`:

```typescript
initAemeath({
  routeMatch: {
    includeRoutes: [/^\/app/],
    excludeRoutes: ['/app/debug'],
  },
});
```

**Advanced: per-plugin route override** — each plugin (`errorCapture`, `network`, `performance`) supports its own `routeMatch` to further narrow scope within the global rules. See the corresponding module documentation for details.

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

**MiniApp routes** use a different format (e.g. `pages/index/index` instead of `/index`):

```typescript
initAemeath({
  platform: createMiniAppAdapter('wechat', wx),
  routeMatch: {
    excludeRoutes: ['pages/admin/index', 'pages/debug/index'],
  },
});
```

---

## 🌐 Framework Integrations (Optional)

> ⚠️ **Important:** Always call `initAemeath()` first in your app entry. The framework integrations below do **not** replace initialization — `useAemeath()` simply returns the same singleton instance you already created.

### React

```tsx
// main.tsx — Step 1: Initialize (same as above)
import { initAemeath } from 'aemeath-js';
initAemeath({ upload: async (log) => { /* ... */ return { success: true }; } });
```

```tsx
// App.tsx — Step 2: Use framework integration
import { AemeathErrorBoundary, useAemeath } from 'aemeath-js/react';

function App() {
  return (
    <AemeathErrorBoundary fallback={<ErrorPage />}>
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

### Vue 3

```typescript
// main.ts — Step 1: Initialize (same as above)
import { createApp } from 'vue';
import { initAemeath } from 'aemeath-js';
import { createAemeathPlugin } from 'aemeath-js/vue';

initAemeath({ upload: async (log) => { /* ... */ return { success: true }; } });

const app = createApp(App);
app.use(createAemeathPlugin({ captureWarnings: true }));
app.mount('#app');
```

```vue
<!-- MyComponent.vue — useAemeath() returns the same singleton -->
<script setup>
import { inject } from 'vue';
import { useAemeath } from 'aemeath-js/vue';

const logger = useAemeath(inject);
logger.info('Component setup');
</script>
```

### Vanilla JS / jQuery (Bundled Projects)

```javascript
import { initAemeath, getAemeath } from 'aemeath-js';

initAemeath();

const logger = getAemeath();
logger.info('Page loaded');

// Works with jQuery
$('#btn').click(() => logger.info('Clicked'));
```

> 💡 **No build tools?** See the script tag approach at the top of this document.

---

## 🎯 Recommended Configurations

### Development: Error Capture Only

```typescript
initAemeath({});
// Error capture, safe guard, and network monitoring are enabled by default
// Size: ~8KB
```

### Production: Full Setup

```typescript
initAemeath({
  upload: async (log) => {
    try {
      const res = await fetch('/api/logs', { method: 'POST', body: JSON.stringify(log) });
      return classifyHttpUploadResponse(res.status, res.headers.get('Retry-After'));
    } catch {
      // 'network' never burns the retry budget — the queue pauses instead
      return { success: false, retryReason: 'network' };
    }
  },
  offlinePersistence: true, // 2.15 defaults to before-send even if you omit this option
  onDrop: (log, info) => console.warn('dropped', info.reason, log.logId),
});
// All defaults + upload + offline persistence
// Size: ~17KB
```

**Upgrading to 2.15** enables local writes even while online. Redact sensitive fields before they reach plaintext storage. Unacknowledged records default to 7 days of retention and the emergency cache to 48 hours. Termination before the first write can still lose logs. Set `offlinePersistence: false` to disable local retention. See [Offline Persistence](./docs/en/11-offline-persistence.md) to restore previous settings.

---

## MiniApp

For WeChat, Alipay, Douyin, Baidu miniapps, or cross-platform frameworks (Taro, uni-app), pass a `PlatformAdapter` to `initAemeath`:

```typescript
import { initAemeath, createMiniAppAdapter, getAemeath } from 'aemeath-js';

// WeChat miniapp
initAemeath({
  platform: createMiniAppAdapter('wechat', wx),
  upload: async (log) => {
    // Use your backend API to receive logs
    return { success: true };
  },
});

const logger = getAemeath();
logger.info('MiniApp initialized');
```

For Taro or uni-app, pass the framework API as the second argument (e.g. `createMiniAppAdapter('wechat', Taro)` or `createMiniAppAdapter('wechat', uni)`).

> **Alipay MiniApp**: Alipay's storage API signatures differ from other vendors. `createMiniAppAdapter('alipay', my)` automatically wraps these differences — no manual handling needed.

---

## 📚 More Documentation

- [Full API Reference](./README.md)
- [Error Capture](./docs/en/1-error-capture.md)
- [Early Error Capture](./docs/en/2-early-error-capture.md)
- [SourceMap Parser](./docs/en/3-sourcemap-parser.md)
- [Upload Plugin](./docs/en/4-upload-plugin.md)
- [Performance Monitoring](./docs/en/6-performance-monitoring.md) (🌐🧪 browser only, experimental)
- [Examples](./examples/)

## Optional crash recovery

Enable the [CrashDetectionPlugin](./docs/en/12-crash-detection.md) explicitly with an application-owned worker. See the [typed, explicit-start example](./examples/11-crash-detection/basic.ts). Missing required browser APIs disable monitoring with console.warn; this feature is not enabled by default.
