# 同名采样事件 / Same-title samples

目标版本为 `aemeath-js@2.14.0-beta.0`。升级默认保留按内容合并的行为，无需单独安装 npm 包。
若两次同名调用代表两份数据，建议只对承载它们的级别启用 `logId`。
[中文安装指南](../../docs/zh/13-deduplication.md) · [English setup guide](../../docs/en/13-deduplication.md)

- [basic.ts](./basic.ts) 展示两种接法。单例项目在首次启动时调用 `initSampleLogs` 并传入现有选项。手动组装的项目参考 `createSampleLogger`。二选一，调用 `sendSamples(logger, series)` 发送两次采样。
- [compare.mjs](./compare.mjs) 仅在内存中收集上传回调。它使用独立适配器，不发请求，也不读写业务缓存。
- [custom.mjs](./custom.mjs) 展示同键同内容共享、同键冲突和缺少自定义键时的处理。四次调用产生三次上传和四条成功回执。

在已装好开发依赖的 dev 仓库根目录执行。已有当前版本的构建产物时可以跳过构建。

```sh
npm run build
node examples/12-deduplication/compare.mjs
node examples/12-deduplication/custom.mjs
```

```text
default {"track":[1],"info":[1]}
logId {"track":[1,2],"info":[1]}
custom {"uploads":3,"receipts":4,"shared":1,"conflicts":1,"fallbacks":1}
```

这里让两次采样在同一轮排队。实际请求时序不同，默认策略也可能发出两次采样。
`info` 是未选中的对照组。返回成功仅表示本例记录了回调，生产环境需要核对服务端回执。

The plugin ships with the SDK. Choose one setup in [basic.ts](./basic.ts). Run the commands
above from a built dev checkout to compare two samples queued together. Only `track` opts in.
The in-memory callback demonstrates queue behavior without network access or storage.
The [custom example](./custom.mjs) demonstrates identical samples, conflicting values and a missing key. Four calls receive four confirmations from three uploads.
Production uploads still require server acknowledgments and idempotency.
