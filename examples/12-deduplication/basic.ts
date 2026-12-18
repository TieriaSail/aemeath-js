import {
  AemeathLogger,
  PayloadSanitizePlugin,
  SafeGuardPlugin,
  UploadPlugin,
  initAemeath,
  type AemeathInitOptions,
  type DeduplicationOptions,
  type UploadCallback,
} from 'aemeath-js';
import { DeduplicationPlugin } from 'aemeath-js/plugins/DeduplicationPlugin';

// These samples use track. Add 'info' only if it also carries independent events.
const samplePolicy: DeduplicationOptions = { strategy: 'logId', levels: ['track'] };

// Option A. Call once at startup with your existing transport and privacy settings.
export function initSampleLogs(options: AemeathInitOptions) {
  return initAemeath({ ...options, deduplication: samplePolicy });
}

// Option B. Minimal manual pipeline for a dedicated logger. Keep any existing
// privacy and persistence plugins in your app. Destroy the logger at teardown.
export function createSampleLogger(onUpload: UploadCallback) {
  const logger = new AemeathLogger({ enableConsole: false });
  logger.use(new DeduplicationPlugin(samplePolicy));
  logger.use(new SafeGuardPlugin());
  logger.use(new PayloadSanitizePlugin());
  logger.use(new UploadPlugin({ onUpload }));
  return logger;
}

// Each sample gets its own SDK delivery ID, even within the same series.
export function sendSamples(logger: AemeathLogger, series: string) {
  for (const sequence of [1, 2]) {
    logger.track('metric.sample', { context: { series, sequence } });
  }
}
