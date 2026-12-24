# Mini program timing experiment · 微信性能计时实验

仅供仓库内验证。每个窗口只接受一个页面实例、一个时钟和一次授权。已有监听者可以把样本转换为这里的内部格式。序号须能在历史与实时两条路径上稳定识别同一条记录，不能由回调顺序或路由名猜测。无法确定归属时不应调用。退出页面、撤权或切换账号时立即关闭窗口。

This internal adapter consumes normalized samples. The caller owns page identity, grant lifetime and the stable sequence shared by history and live delivery. Close the window on page exit, revocation or identity change. The module installs no listeners and is absent from public exports.

```ts
import { createMiniAppTimingWindow } from '../src/observation/miniAppTiming';

const page = {};
let allowed = true;
const timings = createMiniAppTimingWindow(page, () => allowed);
const update = { phase: 'update', queuedAtMs: 0, startMs: 2.5, endMs: 10 };
timings.accept(page, 0, update);        // wait 2.5 ms, execution 7.5 ms, total 10 ms
timings.accept(page, 0, { ...update }); // duplicate, undefined
allowed = false;
timings.close();
```

支持 `launch`、`route`、`render` 和 `update`。前三类只计算总时长。更新排队起点必须已知。每个窗口最多接纳 256 个不同序号，超过后停止接纳。缺失、倒退或非有限的时间不生成样本。下方公开入口已接入微信性能接口，真机仍待验证。

A window accepts at most 256 distinct entries. Missing or reversed times produce no measurement. The public adapter below supports native observers. Real-device acceptance remains pending.

Run the executable examples from the repository root. 在仓库根目录执行示例与回归测试。

```sh
npm test -- __tests__/miniAppTiming.test.ts
```

## Public companion · 独立入口

```js
const { startMiniDiagnostics } = require('aemeath-js/diagnostics')
const options = { mode:'local', scope:'demo', identityEpoch:1, policyVersion:'p1',
  performance:true, allowExport:true }
Page({
  onLoad() {
    if (typeof this.getPageId !== 'function') return
    this.diag = startMiniDiagnostics(options, wx, this, this.getPageId())
  },
  onUnload() { this.diag?.stop() },
})
```

在宿主已有的更新回调中用同一实例调用 `this.diag?.update(this, res)`。不要为了诊断替换其他监听者。`capabilities()` 区分观察器、历史、页面归属、异常样本与仅转发更新。按 [PerformanceEntry 定义](https://github.com/wechat-miniprogram/api-typings/blob/master/types/wx/lib.wx.api.d.ts) 使用数值 pageId、startTime 和 duration，不读取 path。历史与实时按同一页面、指标、起点、耗时及同流出现次数配对，单流同值不合并。若宿主把不同事件报告为完全相同且两边不对应，仍有少计风险。更新按 [组件定义](https://github.com/wechat-miniprogram/api-typings/blob/master/types/wx/lib.wx.component.d.ts) 的 updateProcessId 去重，分别记录等待与执行时间。缺少归属的启动项直接放弃。

Pass only an instance-owned numeric page ID. The host keeps its exclusive listener and forwards update results. Cross-stream matching uses occurrence counts for identical page, metric, start and duration values. Ambiguous matches may undercount. Events without page identity are ignored. Use `capabilities()` to check history and observer support. Run `node examples/diagnostics.mjs` for an offline example.

### 中断与降级 · Interrupted observation

页面卸载、切换身份或撤权时同步调用 `diag.stop()`。即使读取批次或字段期间发生撤权，诊断也会停止读取后续字段。观察器启动报错时会尝试立即断开，忽略迟到的回调。可用的历史数据和宿主主动转发的更新仍独立工作。

Call `diag.stop()` on unload, identity changes or withdrawal. Stopping inside a batch prevents further field reads. A failed observer is disconnected if possible and its late callbacks are ignored. History and explicitly forwarded updates remain independent.
