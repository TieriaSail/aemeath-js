# 单次提交回执

适用于 `2.14.0-beta.0` 开发版。发布前请用本地构建验证。升级无需操作，`info`、`track` 等原方法仍返回 `void`。只关心整体队列时，继续使用 `getDeliveryStatus()`。只想统计共享次数时，直接监听下文的 `delivery:group`。

## 什么时候安装

需要知道**某一次调用**有没有被过滤、排进队列或完成投递时，在已经配置上传的同一个 logger 上安装一次 `SubmissionPlugin`。它随 SDK 提供，无额外 npm 依赖，无自动安装。保留现有脱敏、去重、存储和上传设置。每个 logger 使用独立的插件实例。

```ts
import { initAemeath, SubmissionPlugin, type AemeathInitOptions } from 'aemeath-js';

export function start(options: AemeathInitOptions) {
  const logger = initAemeath(options);
  const submissions = new SubmissionPlugin({ maxPending: 256, timeoutMs: 60_000 });
  logger.use(submissions);
  return submissions;
}

export async function send(submissions: SubmissionPlugin, value: number) {
  const ticket = submissions.submit('track', 'sensor.sample', { context: { value } });
  const initial = ticket.getSnapshot();
  const result = await ticket.done;
  return { initial, result, confirmed: result.stage === 'delivered' };
}
```

手动组装也用 `logger.use(submissions)`。可从 `aemeath-js/plugins/SubmissionPlugin` 单独导入。浏览器全局入口提供 `AemeathJs.SubmissionPlugin`，小程序使用同版本小程序包的同名导出。`submit(level, message, options?)` 使用现有日志级别和 `LogOptions`，包括 `options.error`。销毁 logger 会结束观察。只卸载插件用 `logger.uninstall('submission')`。

脚本全局入口沿用原有规则，只有安装整包编码插件时才读取初始化参数中的 `beforeSend`。未启用编码时，可通过显式安装的过滤插件拦截日志。

### 过滤、熔断与旧调用

- `submit` 遇到 `beforeSend` 抛错、异步或非法返回值会拒收。处理期间安装或卸载插件可能改变脱敏链，SDK 会中止本次提交。正常过滤仍返回 `filtered`。
- 为保证已过滤或拒收的内容不会被延后重放，`submit` 保留 SafeGuard 的递归保护、频率统计和熔断，跳过它的延时合并与回收站。上传队列仍执行配置的去重策略。高频采样应评估实际请求量。
- 旧的普通调用沿用原有保护规则。未启用整包编码时，`strict` 模式可能在 `beforeSend` 之前把被熔断的普通调用存到本地。请在调用 SDK 前移除敏感字段。

## 怎么判断结果

每次调用在执行钩子前分配独立的 `ticket.id`，只用于关联本次观察。`logIds` 列出通过检查的最终日志 ID。单条记录可通过 `ownerLogId` 定位实际上传者。`ticket.getSnapshot()` 同步读取当前不可变快照，`ticket.subscribe(fn)` 立即回放最新快照，后续变化在微任务中通知，返回取消订阅函数。`ticket.done` 返回只兑现一次的 Promise，`final` 表示本次观察结束。订阅和等待都不触发重发。

| state | 含义及建议 |
| --- | --- |
| `pending` | 尚未确认整组接管，或内存被淘汰后仍在等待离线存储接管。保留原件。 |
| `accepted` | 所有成员达到表下所述的 `stage`。只在内存中仍可能被淘汰。 |
| `merged` | `custom` 已核实内容相同并找到实际上传者。与上传者共享后续结果。 |
| `filtered` | `reason` 给出拦截插件名，例如 `before-send`、`safe-guard`。按默认内容合并而移除时为 `deduplicated`，无法据此推断已送达。 |
| `rejected` | 读取 `reason` 和 `retryable`。可能是未接管、上传失败或观察中断。检查最后确认的 `stage`。 |

`none` 尚未确认。`memory` 表示整组已入队。`persisted` 表示尚未送达的成员已由离线插件确认写入 IndexedDB 或 localStorage，普通上传缓存不提供这一保证。持久副本仍受配额和过期策略约束。`delivered` 表示上传回调已按协议确认整组成功。如果需要接收端确认，请只在接收端确认后返回成功。要求确认才可删除原件时，只认 `delivered`。

- 新入口先按本次所需的全部队列位置检查容量，即使可能共享也先检查。容量 200、已有 199 条且暂停上传时，三个独立单条提交中第一条入队，其余两条返回 `queue-overflow`，不挤掉旧条目。这个检查不预留位置。重入期间仍可能发生淘汰或离线接管。旧入口保持原优先级和淘汰规则。
- `retryable: true` 仅表示在进入上传队列前被拒，可在释放容量、结束其他观察或安装插件后重试。对应 `queue-overflow`、`pending-limit`、`upload-unavailable`、`unavailable`。队列已经接管后再被淘汰，即使原因同样是 `queue-overflow` 也不要盲目重发。
- `group-too-large` 表示整组大于队列上限。`payload-sanitize`、`pipeline-failed` 或 `invalid-identity` 需要检查大小、钩子和分片身份。只支持一条原始 ID 或完整的 SDK 字段分片。请勿在钩子或日志监听器中改写身份。压缩后按字节分片只占一个逻辑位置，仍需 [`completedGroup`](./14-payload-codec.md)。
- 每个插件默认同时观察 256 次，最多 4096 次。默认超时 60000 毫秒，上限一天。无效值使用默认值。计时从提交开始，依赖宿主定时器。超时、卸载或销毁会释放观察，不会撤销已发请求。`timeout`、`uninstalled`、`upload-uninstalled` 不能证明请求失败。重启后旧票据不会恢复，使用原有离线补传和接收端幂等机制。

## 每组如何计数

```ts
logger.on('delivery:group', group => {
  if (group.state === 'delivered') {
    recordTotal(group.ownerLogId, group.count, group.mergedCount);
  }
});
```

`recordTotal` 由应用提供。这个事件来自 [`custom` 策略](./13-deduplication.md)，无需安装回执插件。尽早监听，按 `ownerLogId` 使用最新快照，不要把多次状态相加。在一次投递中，首条加九次共享得到 `count = 10`、`mergedCount = 9`。单次票据中的数字也是该组的总量。独立投递计 1，字段分片仍计一次提交。不同内容、独立错误证据、重试和已封存后的新调用不会增加原组人数。

在途请求仍可能加入成员，送达时才能读到成功组的最终数字。离线存储封存后停止接收新成员，重启时按已保存的有效成员恢复。事件不保存历史，回调内同步重入产生的同类组事件会被抑制。`getDeduplicationStats()` 仍是实例累计值。请求体没有新增字段，跨进程精确统计需要接收端按实际投递身份做幂等处理。若每条都必须到达接收端，按所需级别选 `logId`。
