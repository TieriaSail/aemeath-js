/**
 * 手动组装。先在 HTML 中注入早期脚本，再在入口模块配置处理链。
 * 与 with-build-plugin.ts 中的单例用法二选一。
 */
import {
  AemeathLogger, EarlyErrorCapturePlugin, PayloadSanitizePlugin,
  UploadPlugin, classifyHttpUploadResponse,
} from 'aemeath-js';

const logger = new AemeathLogger();
logger.use(new PayloadSanitizePlugin());
logger.use(new UploadPlugin({
  onUpload: async log => {
    const response = await fetch('/api/logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(log),
    });
    return classifyHttpUploadResponse(response.status, response.headers.get('Retry-After'));
  },
}));

// 安装时立即消费缓存。过滤、离线持久化等可选插件也应在此之前装好。
logger.use(new EarlyErrorCapturePlugin());

export default logger;
