# 模块 2　早期错误捕获

在主包执行前，HTML 中的脚本把启动错误暂存在页面内存中。主包启动后，由运行时接管。构建和运行时的插件均随 `aemeath-js` 提供。

## 1. 在构建时注入脚本

```typescript
// rsbuild.config.ts
import { defineConfig } from '@rsbuild/core';
import { ameathEarlyErrorPlugin } from 'aemeath-js/build-plugins/rsbuild';

export default defineConfig({
  plugins: [ameathEarlyErrorPlugin({ enabled: true })],
});
```

使用其他构建工具时，参考 [Vite、Webpack 及可选的兜底配置](./with-build-plugin.ts)。升级早期脚本时需要重新构建 HTML。使用独立脚本的项目需同步替换脚本文件。

## 2. 选择一种运行时用法

- **推荐单例**。在入口模块首次调用 [initAemeath({ upload })](./with-build-plugin.ts)。已有上传配置时无需手动安装早期插件。需要过滤、脱敏或持久化时，在同一次初始化中配置。
- **手动组装**。参见 [basic.ts](./basic.ts)。先安装清洗、上传及所需的其他处理插件，最后安装 `EarlyErrorCapturePlugin`。它会在安装时同步消费缓存。

如果先调用 `getAemeath()` 创建了没有上传配置的实例，之后设置上传回调不会补发已经消费的记录。

## 3. 检查交接结果

在测试页的早期脚本之后、SDK 初始化之前，触发一条合成错误。

```js
window.dispatchEvent(new ErrorEvent('error', {
  message: 'startup probe',
  error: new Error('startup probe'),
}));
```

确保路由允许、容量充足，并让上传回调返回成功。正常放行时，模块入口的 `beforeSend` 与上传回调各收到一条带有 `tags.source === 'early-error'` 的日志。若 `beforeSend` 返回 `null`，应能观察到一次过滤且没有对应的上传。

清空缓存只说明完成交接。空缓存和禁采路由也会停止早期监听和兜底定时器。主包未启动且配置了 `fallbackEndpoint` 时，早期脚本会尝试独立发送缓存数据，默认超时 30 秒。兜底通道不执行运行时的过滤和重试逻辑。

[早期捕获指南](../../docs/zh/2-early-error-capture.md) · [上传插件](../../docs/zh/4-upload-plugin.md)
