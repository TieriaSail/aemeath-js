# 14. 用 PayloadCodecPlugin 整包压缩报告

目标版本为 `2.14.0-beta.0`。**旧用户升级无需改配置。** 默认不安装编码插件，原有清洗、按字段拆分和去重逻辑保持不变。一般监控继续用默认设置。只需关闭大小判断时，用[仅清洗模式](./10-payload-sanitize.md)。

## 何时启用

先让接收端、导出工具和诊断脚本支持 `whole-v1`，然后用合成数据验证还原、请求体限制、失败回执和存储配额。需要整份还原的报告才适合整包编码。压缩可逆，敏感字段仍须在业务侧及 `beforeSend` 中删除。避免将秘密放在标题、标签或可检索字段中。

请把 `payloadCodec` 直接写在初始化配置上。继承的同名字段不会启用编码。主入口和小程序入口允许在 `getAemeath()` 创建的兜底实例上补装插件。已有上传器后，重复调用初始化函数会忽略新增的编码和去重设置，避免改变正在使用的上传格式。浏览器直引始终以首次初始化为准。

首次初始化时保留已有的上传与脱敏函数。仅选择承载独立报告的级别。例如只有埋点要逐条统计时，把下面的 `levels` 改为 `['track']`。同标题报告需要[按 logId 独立投递](./13-deduplication.md)，编码插件不会替你改去重策略。多次业务调用各有新 `logId`，业务重投沿用相同归属和 `sampleId`，由接收端做幂等处理。

```ts
import { initAemeath, type AemeathInitOptions } from 'aemeath-js';
import { gzipJson } from 'aemeath-js/payload-codec';

export function initReports(options: AemeathInitOptions) {
  const levels = ['track', 'info'] as const;
  return initAemeath({
    ...options,
    deduplication: { strategy: 'logId', levels },
    payloadSanitize: { maxBytes: false },
    payloadCodec: {
      levels, codec: gzipJson({ level: 1 }), split: false,
      keepContextKeys: ['sampleId'],
    },
  });
}
```

插件和 gzip 随 SDK 提供，无需再安装 npm 包。仅从 `aemeath-js/payload-codec` 导入 gzip，根入口不会加载压缩库。手动组装时，先装需要的去重和安全保护插件，再装 `new PayloadSanitizePlugin({ maxBytes: false })`、`new BeforeSendPlugin({ beforeSend })`、`new PayloadCodecPlugin(payloadCodec)` 和上传插件。类也可从 `aemeath-js/plugins/PayloadCodecPlugin` 导入。浏览器直引和小程序单文件需由应用提供符合接口的 codec 对象，单文件内无 gzip 工厂。直引入口只在启用编码时接入这里的 `beforeSend`。

## 发送契约

| 设置 | 行为 |
| --- | --- |
| `payloadCodec` 省略或为 `false` | 新实例沿用原管道。重复初始化不会热替换已安装的编码插件 |
| `levels` | 必填且非空。选中级别的整个 `context` 编为一份 JSON，未选级别保留明文 |
| `payloadSanitize` | 启用编码时省略大小配置会自动切换为仅清洗，对全部级别生效。显式关闭清洗或传入数值上限会阻止发送 |
| `split` | 省略或传 `false`。显式传 `{ maxBytes, maxParts? }` 可在编码后分片。拒绝 `true`、普通钩子多条扇出和重复封装 |
| `keepContextKeys` | 默认空数组。仅复制脱敏后的一层标量，例如 `sampleId`，正文仍保留这些字段。对象、数组或保留键 `$ap` 不可作索引 |
| `codec` | 必填。内置 `gzipJson()` 默认等级 1。自定义实现须提供版本化名称、同步 `encode` 和 `decode`，格式见 `PayloadCodec` 类型 |

清洗先处理长 Data URL、二进制和循环引用。选中级别如果触及深度上限 12 或遍历预算 50,000，导致子树无法继续检查，SDK 会在编码前拒绝该条记录，发出 `payload:codec-error` 和一次 `upload:drop`，不会将占位符当成完整正文入队。该判断使用实际遍历结果，用户输入的同名文本不受影响。未选择的级别沿用原清洗规则。

普通 `afterLog` 和同步 `beforeSend` 均处理明文。返回 `null` 可在编码前过滤。不要在后续插件重新加入敏感字段。默认的整包模式下，所有普通钩子结束后，插件保留日志头，写入 `payloadMode: 'whole-v1'`，并以 `context.$ap` 携带 `{ v: 1, codec: 'gzip-json@1', rawBytes, data }`。`rawBytes` 为正文 JSON 的 UTF-8 字节数，`data` 是单个 gzip 成员的 Base64。监听器、缓存和上传看到编码结果。每次请求只新增尝试信息，`logId` 和正文保持稳定。

启用整包编码后，SafeGuard 在熔断时会丢弃被拦截的调用，包括 `cautious` 和 `strict` 模式，避免保存尚未脱敏、编码的原文。此规则覆盖同一实例的所有级别。已交给上传队列的记录仍由原有重试和离线机制管理。

显式启用后，配置冲突会给出警告并阻止该实例的新日志向下游传递。可检查 `logger.getPluginInstance('payload-codec')` 的 `getStatus().ready`。钩子抛错、异步脱敏、跨编码范围改级别、改写日志身份或编码失败时，不会回退到原文。监听 `payload:codec-error` 获取阶段及已有的 `logId`，在 `onDrop` / `upload:drop` 处理已建日志的终止结果。清洗失败沿用清洗插件的丢弃通知。处理错误时避免在相同记录器上递归记日志。

## 压缩后按字节分片

如果整包可以直接上传，保留 `split: false` 即可。只有在接收端能存放分片、重组校验并确认整组时才开启。无需安装其他插件。已有上传回调必须先支持下表中的两种请求格式。

```ts
import { initAemeath, type AemeathInitOptions, type UploadCallback } from 'aemeath-js';
import { gzipJson } from 'aemeath-js/payload-codec';

export function initSamples(options: AemeathInitOptions, upload: UploadCallback) {
  const levels = ['track'] as const;
  return initAemeath({
    ...options, upload,
    deduplication: { strategy: 'logId', levels },
    payloadSanitize: { maxBytes: false },
    payloadCodec: {
      levels, codec: gzipJson(), split: { maxBytes: 48_000, maxParts: 32 },
    },
  });
}
```

`maxBytes` 是上传回调拿到的单条日志经过 `JSON.stringify` 后的 UTF-8 字节预算，必须是正安全整数。上例的 48,000 仅演示用法。SDK 计算日志头、索引字段、分片元数据和 Base64 长度，并为请求 ID、重试和补传字段预留空间。接入方另加的包装、加密、表单编码和 HTTP 头需自行留预算。达到预算前也可能因预留空间提前分片。

| 上传回调收到的 `payloadMode` | 如何接收 | 成功回调返回值 |
| --- | --- | --- |
| `whole-v1` | 在预算内，沿用整包读取器 | `{ success: true }` |
| `chunk-v1` | 读取 `context.$ap`，按发送方、`groupId` 和 `index` 幂等保存 | 中间片持久化后返回 `{ success: true }`。最后一片必须等接收端确认整组后返回 `{ success: true, completedGroup: 已确认的组ID }` |

**不能直接把请求里的组 ID 填回成功结果。** 只有接收端已完整校验、保存并返回确认，才能报告成功。如果接收端需要稍后再试，返回 `{ success: false, retryReason: 'server' }`。最后一片只返回成功、缺少正确的 `completedGroup`，SDK 会触发一次 `no-retry` 丢弃，避免错误确认和持续重发。没有启用分片的调用无需新增确认字段。

### 身份、恢复和上限

- 清洗、脱敏和压缩各执行一次。需要分片时，监听器、队列与缓存看到一份 `chunked-v1` 记录，保存完整编码结果和分片位置。一次投递尝试按索引顺序调用上传回调，全部分片共享现有 30 秒超时。请求的 `logId` 是原 ID 加 `-序号`，`requestId` 每次重新生成。原 ID 保存在 `context.$ap.groupId`。
- 每次重试或重启补传都从第一片开始，切分位置保持不变。接收端要能处理重复片和确认响应丢失，并定期清理未完成分组。中间片失败会停止本轮后续请求。SDK 的成功、丢弃、持久化、去重和待发数按整组处理。用 `logId` 保留独立同名记录，或在一次确认足够时选择 `custom`。默认内容合并规则不变。
- 分片之间暂停或更换上传回调时，SDK 会停止使用旧回调，恢复后从首片重发，保留重试次数。上传回调自己返回的取消或失败仍按正常重试规则处理。
- `maxParts` 默认 32，上限 128。分片器最多处理 20 MiB 编码后二进制数据。头部放不下、分片超限或嵌套 SDK 字段分片时，编码阶段拒绝整组，不发送残片或原文。不会因 HTTP 413 自动切换策略。
- 回退配置时保留接收能力及原存储键。新日志可停止分片，队列中已有的计划仍按原格式发送。降级到不支持此协议的旧版 SDK 前先排空队列。离线配额必须能存放完整编码记录。

### 独立重组和解压

接收端把各请求的 `context.$ap` 按组收集后交给以下 API。无需初始化 logger，也无需引入上传插件。

```ts
import { decodePayloadChunks } from 'aemeath-js/payload-codec';

export async function readSamples(parts: unknown[], signal?: AbortSignal) {
  const result = await decodePayloadChunks(parts, { signal });
  if (result.status === 'incomplete') return { missing: result.missing };
  if (result.status !== 'ok') throw new Error(result.status);
  return { groupId: result.groupId, value: result.value };
}
```

- `splitPayload(envelope, { groupId, maxBytes, maxParts? })` 接收 `encodePayload` 的返回值。独立调用的预算只覆盖每个分片对象的 JSON，不含外层日志头。它返回分片数组，数据或预算不合法时抛错。插件自动分片时不必手动调用。
- 每片含 `kind: 'chunk-v1'`、`groupId`、从 1 开始的 `index`、`total`、`codec`、`rawBytes`、`encodedBytes`、`crc32` 和 `data`。非末片是等宽的完整 Base64 四字符组，仅末片允许填充。CRC-32 覆盖全部编码后二进制字节，用于发现损坏。接收端仍需验证发送者身份和访问权限。
- `reassemblePayload(parts, limits?)` 支持乱序、完全相同的重复片。成功时返回 `{ status: 'ok', groupId, envelope }`。缺片返回 `incomplete` 和缺失序号，空数组返回空缺片列表。同序号不同数据或组信息冲突返回 `conflict`。其他失败包括 `corrupt`、`unsupported-version`、`resource-limit`、`aborted`。
- `decodePayloadChunks(parts, options?)` 先重组再调用整包解码器，沿用解码限制和自定义 codec。成功时返回组 ID 和 `value`，失败时保留输入 `evidence`，可能含敏感信息。每次重组最多接收 512 项（含重复），累计 Base64 长度最多为编码字节上限对应长度的四倍。接收端还应限制并发分组数和存放时间。

仓库示例 `examples/13-payload-codec/chunks.mjs` 使用合成数据在内存中演示收发和整组确认。

## 独立解码与回退

先判断外层 `payloadMode`，仅把整包的 `context.$ap` 传给下列函数。无需初始化 SDK。明文、自定义编码和旧分片继续走原读取器。SDK 只保留顶层 `payloadMode` 和 `context.$ap` 作为整包标记。自定义字段由应用解释，已经编码过的内容请在接入前按协议分流。遇到未知或损坏数据，保留原始证据并停止该条处理。

```ts
import { decodePayload } from 'aemeath-js/payload-codec';

export async function readWhole(envelope: unknown, signal?: AbortSignal) {
  const result = await decodePayload(envelope, { signal });
  if (result.status === 'ok') return result.value;
  throw new Error('Cannot decode whole-v1 (' + result.status + ')');
}
```

`encodePayload(value, codec?)` 可在本地生成封装。[固定样本](../fixtures/whole-v1.json)包含有效、CRC 损坏和未知版本数据。解码校验版本、规范 Base64、单成员、CRC32、ISIZE、实际字节数、严格 UTF-8 和 JSON。失败结果含 `evidence` 以及 `unsupported-version`、`unsupported-codec`、`corrupt`、`resource-limit` 或 `aborted`。默认二进制输入上限为 20 MiB，展开上限为 16 MiB，按读取环境调整 `maxEncodedBytes` 和 `maxBytes`。自定义解码器需显式传入 `{ codec }`，自行限制分配并响应中止。内置 gzip 分块解压并支持中止，Base64 处理和 JSON 解析仍同步执行。

## 投递状态与灰度验证

同一条日志用 `logId` 跟踪，`requestId` 只关联单次尝试。重试沿用原编码结果。接收端应按稳定身份处理重试，尤其是响应丢失的情况。

| 事件 | 可以确认的状态 |
| --- | --- |
| `delivery:queued` | 内存队列已接收。后续仍可能被去重或淘汰 |
| `delivery:persisted` | 离线存储已写入。受配额和过期时间限制 |
| `delivery:delivered` | 上传回调返回成功，实际存储语义由接收端约定 |
| `delivery:dropped` | 本次投递终止。按 `reason` 区分拒绝、超额和去重 |

先用少量实例验证。断网后核对持久化事件，关闭新写入并重启，检查旧整包只解码一次、正文与身份相符，新日志恢复原格式。切换时保留原存储键。单独确认离线配额足以容纳编码后的记录。队列接收不保证落盘，应用也不应把日志方法返回当作最终确认。

编码也是同步操作。上线前在目标设备实测耗时、内存、封装字节数及含外层包装的完整请求。HTTP 413 可用 `classifyHttpUploadResponse` 分类，终止该次投递并在业务侧保留未送达状态。即使有 `Retry-After`，413 的默认分类也不改变。若服务端明确约定临时限制，可在上传回调中用 `parseRetryAfter` 验证等待时间，再返回 `{ success: false, shouldRetry: true, retryReason: 'server', retryAfterMs }`。保留服务端失败的重试预算。网络重试、缓存恢复和离线补传复用原文档格式。回退时在下一次启动关闭编码，保留读取器直至已编码队列排空。
