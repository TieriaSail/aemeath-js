# 8. Plugin Ordering

> The optional [whole-report codec](./14-payload-codec.md) runs after ordinary `afterLog` and plaintext redaction, before listeners and persistence. When using the codec or [submission tickets](./15-submission.md), throwing, asynchronous or invalid redaction results block delivery. The default fallback below applies to ordinary calls without a codec.

> Available since `aemeath-js@2.4.0`.
> Earlier versions did not support `priority` and ran all plugins in `use()` call order (equivalent to all plugins having `priority: 0`).

---

## Why does plugin order matter?

`AemeathLogger` is a plugin pipeline. Multiple plugins participate in each log entry's lifecycle in sequence:

```
log() called
    ↓
[plugin A.beforeLog] → [plugin B.beforeLog] → ...   (pre-create hooks)
    ↓
LogEntry built
    ↓
[plugin A.afterLog]  → [plugin B.afterLog]  → ...   (post-create hooks)
    ↓
listener receives entry
```

**The order of plugins affects final behavior.** For example:

- `BrowserApiErrorsPlugin` must be installed **before** `ErrorCapturePlugin` (to wrap browser APIs first so error capture sees full stacks)
- `BeforeSendPlugin` (for redaction) must run **before** `UploadPlugin` consumes entries, otherwise sensitive data is uploaded

To let users and plugin authors **explicitly control order**, v2.4.0 introduced the `priority` field.

---

## Rules

```ts
interface AemeathPlugin {
  /**
   * Plugin execution priority (lower runs first).
   * - Default: 0
   * - Same priority preserves use() call order (stable sort).
   */
  priority?: number;
}
```

Full rules:

1. **Lower numbers run first for `beforeLog` and `afterLog`**. `use()` calls `install` immediately, then registers the plugin by priority.
2. **Same priority preserves `use()` call order** (stable sort)
3. **Plugins without `priority` are treated as `0`** (fully backward compatible with v2.3 and earlier)

---

## Use the `PluginPriority` constants

Avoid magic numbers:

```ts
import { PluginPriority } from 'aemeath-js';

export const PluginPriority = {
  EARLIEST: -1000, // Earliest: must wrap browser APIs before any other plugin
  EARLY:    -100,  // Early: error capture, beforeLog interceptors
  NORMAL:    0,    // Default: most functional plugins
  LATE:      100,  // Late: consumers (upload, batching)
  LATEST:    1000, // Latest: end-of-pipeline interceptors (beforeSend, redaction)
};
```

**Rule of thumb:**

| Use case | Recommended priority |
|----------|---------------------|
| Plugins that monkey-patch global APIs | `EARLIEST` |
| Error capture, SafeGuard, anything that filters/modifies input | `EARLY` |
| General functional plugins (add context, enrich data) | `NORMAL` |
| Upload, persistence, final consumption | `LATE` |
| End-of-pipeline interceptors (redaction, filtering) | `LATEST` |

---

## Built-in plugin priorities

| Plugin | Priority | Reason |
|--------|----------|--------|
| `BrowserApiErrorsPlugin` | `EARLIEST` (-1000) | Must wrap browser APIs before any other plugin installs |
| `ErrorCapturePlugin` | `EARLY` (-100) | Error capture, must intercept early |
| `SafeGuardPlugin` | `EARLY` (-100) | Rate limiting / dedup, must take effect before consumption |
| [`DeduplicationPlugin`](./13-deduplication.md) | `NORMAL` (0) | Optional shared policy with no log hooks. Install before the first relevant event |
| [`SubmissionPlugin`](./15-submission.md) | `NORMAL` (0) | No log hooks. Install both the ticket and upload plugins before calling `submit` |
| `NetworkPlugin` | `NORMAL` (0) | Regular functional plugin |
| `PerformancePlugin` | `NORMAL` (0) | Regular functional plugin |
| `EarlyErrorCapturePlugin` | `NORMAL` (0) | Consumes the buffer on installation. [Install last when assembling manually](./2-early-error-capture.md). |
| `UploadPlugin` | `LATE` (100) | Consumer at the end of the pipeline |
| `OfflinePersistencePlugin` (v2.5.0+) | `LATE + 1` (101) | Only listens to UploadPlugin events; not part of the log pipeline |
| `PayloadSanitizePlugin` (v2.5.0+) | `LATEST - 100` (900) | After capture plugins, before `beforeSend`, so redaction sees a sanitized skeleton |
| `BeforeSendPlugin` (v2.4.0+) | `LATEST` (1000) | End-of-pipeline interceptor, must run last |

> **Note:** `SafeGuardPlugin` and `ErrorCapturePlugin` are both `EARLY`; their relative order depends on `use()` order.
> `initAemeath()` currently calls `use(error-capture)` then `use(safe-guard)`.
> The behavioral difference is negligible: `ErrorCapturePlugin` has no `beforeLog/afterLog` hooks
> (it only registers global error handlers in `install`), so all `beforeLog` rate-limiting still
> goes through `SafeGuardPlugin`.

---

## Custom plugin examples

### Example 1: Must wrap a global object first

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

### Example 2: Run before built-in Upload but after others

```ts
import { PluginPriority, type AemeathPlugin } from 'aemeath-js';

export class MyEnricherPlugin implements AemeathPlugin {
  readonly name = 'my-enricher';
  readonly priority = PluginPriority.NORMAL; // between EARLY and LATE

  install() {}

  afterLog(entry) {
    return { ...entry, extra: { enriched: true } };
  }
}
```

### Example 3: Backward compatibility (no priority)

```ts
// Existing plugins need no changes — behavior is identical to priority: 0
export class LegacyPlugin implements AemeathPlugin {
  readonly name = 'legacy';
  install() {}
  afterLog(entry) {
    return entry;
  }
}
```

---

## Advanced API: `getPluginInstance(name)`

Available since v2.4.0. Look up an installed plugin by name:

```ts
const beforeSend = logger.getPluginInstance('before-send');
beforeSend?.setHook((entry) => { /* ... */ });
```

Use cases:

- Mutating plugin state at runtime (e.g. `BeforeSendPlugin.setHook`)
- Debugging / testing

> For regular use, prefer `hasPlugin()` / `getPlugins()`.

---

## Visualizing the order

```ts
logger.getPlugins().forEach((p) => {
  console.log(`[${p.priority}] ${p.name}`);
});

// Output (default initAemeath + user-added BeforeSend):
// [-1000] browser-api-errors
// [-100]  error-capture
// [-100]  safe-guard
// [0]     network
// [100]   upload
// [101]   offline-persistence   ← default with upload; omitted only when explicitly disabled
// [900]   payload-sanitize
// [1000]  before-send
```

> `getPlugins()` returns plugins in **actual execution order**, safe for debugging.

---

## FAQ

### Q1: My old plugins don't declare `priority`. Will they break?

No. **Fully backward compatible.** Plugins without `priority` are treated as `priority: 0` and run in `use()` call order.

### Q2: Will third-party plugin libraries be force-upgraded?

No. Third-party plugins work without modification. Authors who want explicit ordering can add `priority` in a future version.

### Q3: How do I override a built-in plugin's `priority`?

Wrap or extend the instance:

```ts
import { UploadPlugin } from 'aemeath-js';

class MyUpload extends UploadPlugin {
  override readonly priority = 50;
}
```

### Q4: Does `priority` affect `uninstall` order?

`logger.uninstall(name)` removes the named plugin immediately. `logger.destroy()` reverses hook order, removing higher priorities first and breaking ties by most recent registration.

### Q5: What if two third-party plugins conflict?

**Recommended**: extend the class and re-declare `priority` (type-safe):

```ts
import { NetworkPlugin } from 'aemeath-js';

class EarlyNetworkPlugin extends NetworkPlugin {
  override readonly priority = -50; // force earlier
}
logger.use(new EarlyNetworkPlugin(/* ...same constructor args */));
```

> ⚠️ The `override` keyword is required when the parent class declares the same field (without it, projects with `noImplicitOverride` enabled will hit TS4114).

For one-off / debugging use, you can also patch an existing instance (note `priority` is `readonly`, so a type cast is required):

```ts
const networkPlugin = new NetworkPlugin();
(networkPlugin as { priority: number }).priority = -50;
logger.use(networkPlugin);
```

> The cast bypasses the type checker; prefer the subclass approach for long-term code.

## Plugin object ownership

Create a separate plugin object for each Logger. Sharing one stateful object between active loggers is rejected with a guarded warning before its install hook runs. Independent objects remain supported; repeated use of the same name on one Logger remains idempotent. Installation names are reserved during reentry, and failed synchronous setup receives bounded cleanup before ownership is released. Prefer `logger.uninstall(name)` for lifecycle changes. UploadPlugin retains its existing resource-complete direct teardown/handoff behavior; this is not permission to transfer arbitrary plugins during cleanup. Same-version ESM/CJS copies share an ownership protocol within one realm; older bundles do not participate and must not share objects.
