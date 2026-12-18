import {
  AemeathLogger, BeforeSendPlugin, DeduplicationPlugin, PayloadSanitizePlugin,
  SafeGuardPlugin, UploadPlugin, initAemeath,
  type AemeathInitOptions, type BeforeSendHook, type UploadCallback,
} from 'aemeath-js';
import { PayloadCodecPlugin } from 'aemeath-js/plugins/PayloadCodecPlugin';
import { decodePayload, gzipJson } from 'aemeath-js/payload-codec';

// Select only the levels that carry independent business reports.
const levels = ['track', 'info'] as const;
const payloadCodec = {
  levels, codec: gzipJson({ level: 1 }), split: false, keepContextKeys: ['sampleId'],
} as const;

// Use this on the first init only after your receiver can read whole-v1.
export function initReports(options: AemeathInitOptions) {
  return initAemeath({
    ...options,
    deduplication: { strategy: 'logId', levels },
    payloadSanitize: { maxBytes: false },
    payloadCodec,
  });
}

// Alternative for a dedicated logger. Keep the app's redaction and upload hooks.
export function createReportLogger(beforeSend: BeforeSendHook, onUpload: UploadCallback) {
  const logger = new AemeathLogger({ enableConsole: false });
  logger.use(new DeduplicationPlugin({ strategy: 'logId', levels }));
  logger.use(new SafeGuardPlugin());
  logger.use(new PayloadSanitizePlugin({ maxBytes: false }));
  logger.use(new BeforeSendPlugin({ beforeSend }));
  logger.use(new PayloadCodecPlugin(payloadCodec));
  logger.use(new UploadPlugin({ onUpload }));
  return logger; // destroy at teardown
}

export async function readReport(envelope: unknown, signal?: AbortSignal) {
  const result = await decodePayload(envelope, { signal });
  if (result.status === 'ok') return result.value;
  // Keep the original evidence in authorized storage, outside the normal log path.
  throw new Error('Report decoding failed (' + result.status + ')');
}
