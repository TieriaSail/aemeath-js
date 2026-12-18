/**
 * 模块2：早期错误捕获 - 构建插件配置
 *
 * 在构建时自动注入早期错误监控脚本
 */

// ==================== Rsbuild 配置 ====================

/*
// rsbuild.config.ts
import { defineConfig } from '@rsbuild/core';
import { ameathEarlyErrorPlugin } from 'aemeath-js/build-plugins/rsbuild';

export default defineConfig({
  plugins: [
    ameathEarlyErrorPlugin({
      enabled: process.env.NODE_ENV === 'production',
    })
  ],
  
  output: {
    sourceMap: process.env.NODE_ENV === 'production'
      ? { js: 'hidden-source-map', css: false }
      : { js: 'cheap-module-source-map', css: true }
  }
});
*/

// ==================== Webpack 配置 ====================

/*
// webpack.config.js
const { AemeathEarlyErrorWebpackPlugin } = require('aemeath-js/build-plugins/webpack');

module.exports = {
  plugins: [
    new AemeathEarlyErrorWebpackPlugin({
      enabled: process.env.NODE_ENV === 'production',
      // mode: 'auto' - 自动检测，有 html-webpack-plugin 则注入，否则输出文件
      // mode: 'inject' - 强制注入（需要 html-webpack-plugin 4+）
      // mode: 'file' - 强制输出独立 JS 文件
    })
  ]
};
*/

// ==================== Vite 配置 ====================

/*
// vite.config.ts
import { defineConfig } from 'vite';
import { ameathEarlyErrorPlugin } from 'aemeath-js/build-plugins/vite';

export default defineConfig({
  plugins: [
    ameathEarlyErrorPlugin({
      enabled: process.env.NODE_ENV === 'production',
    })
  ]
});
*/

// ==================== 带 Fallback 的构建配置 ====================

/*
// vite.config.ts — 自定义 fallback 上报
import { defineConfig } from 'vite';
import { ameathEarlyErrorPlugin } from 'aemeath-js/build-plugins/vite';

export default defineConfig({
  plugins: [
    ameathEarlyErrorPlugin({
      enabled: process.env.NODE_ENV === 'production',
      fallbackEndpoint: '/api/logs/early',
      fallbackTimeout: 10000,
      fallbackTransport: 'xhr',
    })
  ]
});
*/

// ==================== 运行时配置 ====================

import { initAemeath, classifyHttpUploadResponse } from 'aemeath-js';

// 在首次调用 getAemeath() 之前初始化。已注入脚本时，单例自动接管早期错误。
const logger = initAemeath({
  upload: async log => {
    const response = await fetch('/api/logs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(log),
    });
    return classifyHttpUploadResponse(response.status, response.headers.get('Retry-After'));
  },
});

export default logger;

// 启动成功时，早期错误与普通日志共用上面的上传回调。
// 若选用带兜底的构建配置且主包未启动，脚本会在超时后尝试独立发送。
// 兜底请求使用早期脚本的格式，详见 docs/zh/2-early-error-capture.md。
