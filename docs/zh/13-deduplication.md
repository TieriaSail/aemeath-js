# 去重策略与插件安装建议

> [整包压缩](./14-payload-codec.md)与去重分别配置。整份报告也可能同名，需逐条投递时为相应级别显式启用 `logId`。

**原样升级无需操作。** `DeduplicationPlugin` 随 `aemeath-js` 提供，没有额外的 npm 依赖。
首次初始化不传 `deduplication` 时，SDK 不安装该插件，SafeGuard 和上传队列继续沿用原有的内容合并规则。

将 `deduplication` 直接写在配置对象上。SDK 忽略原型链上的同名字段，只读取一次显式配置。

本文针对 `2.14.0-beta.0` 的实现。请用 `npm ls aemeath-js` 核对实际安装版本。
`1.10.5` 和 `2.8.1-beta.0` 不支持这个选项。目标版本发布前，只能用包含此功能的本地构建验证。
使用浏览器脚本或小程序时，也要更新对应产物。

## 先按日志用途选择

| 你的场景 | 首次初始化时的建议 |
|---|---|
| 已有项目升级，或主要采集错误、告警和普通诊断 | 不传 `deduplication`，保持现有行为 |
| 仅 `track` 记录需要逐条统计的同名事件或分片 | `{ strategy: 'logId', levels: ['track'] }` |
| 报告只走 `info` | `{ strategy: 'logId', levels: ['info'] }` |
| `track` 和 `info` 都承载需要独立投递的业务数据 | `{ strategy: 'logId', levels: ['track', 'info'] }` |
| 同一数据重复提交，一次确认即可 | `{ strategy: 'custom', levels: ['track'], getKey }` |

选择范围是同一 logger 上该级别的**所有**日志。若 `info` 还包含大量重复诊断，优先将业务事件放到专用级别或独立 logger。
`logId` 省略 `levels` 会覆盖全部级别，包括 `error` 和 `warn`。空数组不选中任何级别。
显式使用 `{ strategy: 'content' }` 会注册策略插件，合并规则与默认相同。

## 单例项目

在已有的首次初始化中加入 `deduplication`，保留上传、脱敏和持久化设置。无需再调用 `.use()`。
以下函数使用应用传入的上传回调。

```ts
import { initAemeath, type AemeathInitOptions } from 'aemeath-js';

export function initBusinessLogs(options: AemeathInitOptions) {
  return initAemeath({
    ...options,
    deduplication: { strategy: 'logId', levels: ['track'] },
  });
}
```

配置去重本身不会开启上传。使用 `setUpload` 延迟接入时，可以先配置策略。
上传器已安装后，重复调用 `initAemeath` 不会切换策略。
[浏览器脚本](./0-browser-usage.md) 使用 `AemeathJs.init` 的同名选项。
[微信小程序](./7-miniprogram-support.md) 仍要传入 `platform` 并重新构建 npm。

## 手动组装

在发出第一条业务日志前安装到同一个 logger。插件只提供策略，SafeGuard 和上传队列分别读取它。
下面是最小上报示例。生产项目请保留已有的错误捕获、脱敏和离线续传等插件。

```ts
import {
  AemeathLogger, PayloadSanitizePlugin, SafeGuardPlugin,
  UploadPlugin, type UploadCallback,
} from 'aemeath-js';
import { DeduplicationPlugin } from 'aemeath-js/plugins/DeduplicationPlugin';

export function createReportLogger(onUpload: UploadCallback) {
  const logger = new AemeathLogger({ enableConsole: false });
  logger.use(new DeduplicationPlugin({ strategy: 'logId', levels: ['track'] }));
  logger.use(new SafeGuardPlugin());
  logger.use(new PayloadSanitizePlugin());
  logger.use(new UploadPlugin({ onUpload }));
  return logger;
}
```

也可从 `aemeath-js` 根入口导入插件。已有手动上传配置时，可以仅在 `new UploadPlugin({ onUpload, deduplication: { strategy: 'logId', levels: ['track'] } })`
里指定同一策略，SafeGuard 也能读取它。两种装配方式选一种即可，同时提供时独立插件优先。
简写不会注册名为 `deduplication` 的实例。每个 logger 使用自己的插件实例，结束时调用 `logger.destroy()`。
详见[插件执行顺序](./8-plugin-ordering.md)。

## 多次调用可以共用一次上传时

只有在**同一份数据重复提交，收到一次成功就足够**时，才建议选 `custom`。如果两次相同数值代表两次独立采样，选 `logId`。

```ts
import type { DeduplicationOptions } from 'aemeath-js';

export const samplePolicy: DeduplicationOptions = {
  strategy: 'custom',
  levels: ['track'],
  getKey(log) {
    const series = log.context?.series;
    return typeof series === 'string' ? series : undefined;
  },
};
```

把 `samplePolicy` 传给首次初始化的 `deduplication` 选项，或传给手动安装的 `DeduplicationPlugin`。无需加装回执插件。
同一轮依次发送 `demo/42`、`demo/42`、`demo/43` 和缺少序列名的 `44`，成功时会有 **3 次上传、4 条成功回执**。参见[可运行示例](../../examples/12-deduplication/custom.mjs)。

### 哪些记录会共享

- 范围限定在同一次上传插件安装、同一策略和投递范围内。仅检查仍在排队、请求中、等待重试或暂存的记录。完成后再次提交会重新上传。不同标签页之间不会按自定义键合并。
- 同键还须通过内容比较。只忽略顶层 `logId`、`requestId` 和 `timestamp`，其余字段（包括级别、消息、标签、错误和上下文）都要一致。对象字段顺序不影响比较，数组顺序会影响。内容冲突时分别上传。
- `getKey` 同步读取最终入队数据的只读副本。若启用整包编码，只能直接读取编码后仍可见的字段。请保留脱敏配置，避免在回调里打印正文。SDK 不单独存储、上传或输出返回的键，日志中原有的字段仍按正常规则处理。
- 返回值应为非空白字符串，最多 256 个 UTF-8 字节。空键、超限、异步结果、抛错或无法安全复制的数据都按独立记录处理。每组含首条最多 128 个调用，满组后新调用独立发送。未选级别保留原规则。SDK 分片、异常证据和补传不调用选择器。
- 上传缓存及离线记录会保留组内 ID。离线插件开始保存快照后，该组不再接纳新调用。恢复时沿用原组，不重新计算键。回退旧版前先排空队列，旧版无法还原逐条回执。
- 关闭自定义去重后，已经封存的组仍按原成员补传。即使离线记录再次进入上传缓存并重启，也可按原 ID 获取投递结果。

### 如何计数

`onUpload`、`onDrop`、原有上传事件和待发量仍按实际投递统计。共享时仅首条的 `logId` 进入请求。服务端仍需按投递 ID 做幂等处理。启用[压缩后分片](./14-payload-codec.md#压缩后按字节分片)时，首条 ID 是组 ID，分片请求各有带序号的 ID。每次调用的回执跟随整组结果。

- 监听 `delivery:receipt` 获取每次调用的 `logId`、负责上传的 `ownerLogId` 和 `state`。新成员从 `queued` 开始，只接收后续变化。状态还包括 `attempt`、`retry-scheduled`、`parked`、`unparked`、`deferred`、`delivered` 和 `dropped`。`deferred` 表示仍有其他投递路径待处理，不能当作成功或最终丢弃。另有 `cache-expired` 仅表示上传缓存过期，离线存储里的副本仍可能补传。没有其他副本时不会再有后续回执。
- `deduplication:decision` 分别用 `shared`、`conflict`、`fallback` 表示共享、同键内容冲突和独立回退。新建正常首条时没有决策事件。避免在事件回调里反复使用同一 logger 记录诊断。
- 上传插件实例的 `getDeduplicationStats()` 返回累计的 `{ shared, conflicts, fallbacks }`。统计只在当前实例内有效。需要观察重启补传时，尽早注册监听器，事件不会补发给后来注册的监听器。
- `delivery:group` 按 `ownerLogId` 给出当前 `count`（含首条）和 `mergedCount`（共享次数）。这些值是快照，重试不会累加。需要确认本次调用有无入队或被过滤时，见[单次提交回执](./15-submission.md)。

## 如何验证和回退

1. 在测试环境连续调用两次 `logger.track('metric.sample', { context: { series, sequence } })`，使用同一个采样序列，序号分别为 1 和 2。让两条记录在同一轮排队。默认可能只收到一条，因为内容合并不比较 `context` 和 `tags.dedupKey`。
2. 启用示例策略后，在上传回调和服务端核对两次采样及各自的 `logId`。同一笔尚未完成的投递仍只占一个位置。检查 `logger.getDeliveryStatus().totalPending`、请求量以及 `onDrop(log, info)` 的 `deduplicated` 和 `queue-overflow`。容量、过滤和熔断仍然有效。
3. 需要回退时，在下次正常启动前移除策略选项或手动安装代码。不要清空待发队列。当前版本已入队的记录保留原选择，无标记旧缓存按原规则处理。降级到旧 SDK 前应先确认待发记录已处理完毕。

优先在当前版本关闭新配置。上传缓存会为按 `logId` 保留的记录写入旧版能识别的补传来源。它只在缓存中生效，不改日志正文。已验证 `2.8.1-beta.0` 能分别补传两条同名记录。其他历史版本和自定义缓存需要单独验证，降级前仍建议先排空队列。

服务端仍需按租户或项目和 `logId` 幂等接收，重复投递应返回成功。应用重新调用 logger 通常会产生新 ID。
跨调用重投时，请用稳定的业务报告 ID、片号和总片数核对回执。每次尝试的 `requestId` 会变化。
参见[上传与分片语义](./4-upload-plugin.md#按投递身份去重)。仓库中的 `examples/12-deduplication/` 提供可运行的无网络对照示例。
