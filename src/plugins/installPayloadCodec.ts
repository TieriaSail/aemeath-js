import type { AemeathInterface, BeforeSendHook } from '../types';
import type { PayloadSanitizeOptions } from '../utils/payloadSanitize';
import { BeforeSendPlugin } from './BeforeSendPlugin';
import { PayloadCodecPlugin, type PayloadCodecPluginOptions } from './PayloadCodecPlugin';
import { PayloadSanitizePlugin } from './PayloadSanitizePlugin';

interface PayloadOptions {
  payloadCodec?: PayloadCodecPluginOptions | false;
  payloadSanitize?: boolean | PayloadSanitizeOptions<number | false>;
  beforeSend?: BeforeSendHook;
}

// Resolve accessors once. A broken explicit opt-in must still install a blocking boundary.
export function readPayloadCodec(options: PayloadOptions): PayloadCodecPluginOptions | undefined {
  try {
    if (!options || !Object.prototype.hasOwnProperty.call(options, 'payloadCodec')) return undefined;
    const supplied = options.payloadCodec;
    if (supplied === undefined || supplied === false) return undefined;
    if (supplied && typeof supplied === 'object') return supplied;
  } catch { /* block malformed settings without propagating host accessors */ }
  return {} as PayloadCodecPluginOptions;
}

/** Install before capture/upload can publish a fresh log, including late getAemeath initialization. */
export function installPayloadCodec(
  logger: AemeathInterface, options: PayloadOptions, codec: PayloadCodecPluginOptions,
): boolean {
  let sanitize: PayloadOptions['payloadSanitize'];
  let beforeSend: BeforeSendHook | undefined;
  try {
    sanitize = options.payloadSanitize;
    // Resolve a lazy redactor once, even if a fallback logger already owns
    // BeforeSendPlugin. An unreadable hook must block the entire configuration.
    beforeSend = options.beforeSend;
    const filter = logger.getPluginInstance('before-send') as BeforeSendPlugin | undefined;
    if (filter && beforeSend !== undefined) filter.setHook(beforeSend);
  } catch { sanitize = false; }
  const existing = logger.getPluginInstance('payload-sanitize') as PayloadSanitizePlugin | undefined;
  let cleanOnly = sanitize === undefined || sanitize === true;
  if (sanitize && typeof sanitize === 'object') {
    try {
      const limit = sanitize.maxBytes;
      cleanOnly = limit === undefined || limit === false;
    } catch { /* keep the incompatible policy blocked */ }
  }
  if (existing && (!cleanOnly || !existing.isCleanOnly?.())) logger.uninstall('payload-sanitize');
  if (sanitize !== false && !logger.hasPlugin('payload-sanitize')) {
    logger.use(new PayloadSanitizePlugin(cleanOnly ? { maxBytes: false } : {}));
  }
  if (!logger.hasPlugin('before-send')) logger.use(new BeforeSendPlugin({ beforeSend }));
  logger.use(new PayloadCodecPlugin(codec));
  return beforeSend !== undefined;
}
