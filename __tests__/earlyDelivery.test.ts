import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getEarlyErrorCaptureScript } from '../src/build-plugins/early-error-script';
import { initAemeath, getAemeath, resetAemeath } from '../src/singleton';
import { gzipJson } from '../src/payload-codec';
import type { UploadPlugin } from '../src/plugins/UploadPlugin';
import type { AemeathLogger } from '../src/core/Logger';
import type { LogEntry } from '../src/types';

const win = window as unknown as {
  __EARLY_ERRORS__: unknown[];
  __LOGGER_INITIALIZED__: boolean;
  __flushEarlyErrors__: (receive: (batch: unknown[]) => void) => void;
};
const base = {
  enableConsole: false, browserApiErrors: false, errorCapture: false,
  cache: { enabled: false }, network: { enabled: false }, offlinePersistence: false,
} as const;
const sent: LogEntry[] = [];
const upload = async (log: LogEntry) => { sent.push(log); return { success: true }; };
function inject() {
  new Function(getEarlyErrorCaptureScript({
    checkCompatibility: false, autoRefreshOnChunkError: false,
  }))();
}
function capture(message: string) {
  window.dispatchEvent(new ErrorEvent('error', { message, error: new Error(message) }));
}
async function drain(logger: AemeathLogger) {
  const queue = logger.getPluginInstance('upload') as UploadPlugin;
  await queue.flush();
}
beforeEach(() => {
  resetAemeath();
  sent.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { resetAemeath(); vi.restoreAllMocks(); });

describe('first initialization with the injected early script', () => {
  it.each(['empty', 'allowed', 'filtered', 'excluded'] as const)('hands off once when %s', async mode => {
    inject();
    if (mode !== 'empty') capture('startup');
    expect(win.__EARLY_ERRORS__).toHaveLength(mode === 'empty' ? 0 : 1);
    const flush = vi.spyOn(win, '__flushEarlyErrors__');
    const seen: string[] = [];
    const options = {
      ...base, upload, routeMatch: mode === 'excluded' ? { excludeRoutes: [() => true] } : undefined,
      beforeSend(log: LogEntry) {
        if (log.tags?.source === 'early-error') {
          seen.push(log.error!.value);
          if (mode === 'filtered') return null;
        }
        return log;
      },
    };
    const logger = initAemeath(options);
    expect(initAemeath(options)).toBe(logger);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(win.__EARLY_ERRORS__).toHaveLength(0);
    expect(win.__LOGGER_INITIALIZED__).toBe(true);
    logger.info('control');
    await drain(logger);
    expect(seen).toEqual(mode === 'allowed' || mode === 'filtered' ? ['startup'] : []);
    expect(sent.filter(log => log.tags?.source === 'early-error')).toHaveLength(mode === 'allowed' ? 1 : 0);
    expect(sent.filter(log => log.message === 'control')).toHaveLength(1);
  });

  it('publishes the configured instance before an encoding hook reenters', async () => {
    inject(); capture('first'); capture('second');
    const nested: AemeathLogger[] = [];
    const logger = initAemeath({
      ...base, upload, deduplication: { strategy: 'logId', levels: ['error'] },
      payloadCodec: { codec: gzipJson(), levels: ['error'] },
      beforeSend(log) {
        nested.push(getAemeath(), initAemeath());
        log.context = { sample: true };
        return log;
      },
    });
    try {
      await drain(logger);
      expect(nested).toHaveLength(4);
      expect(nested.every(value => value === logger)).toBe(true);
      expect(sent.map(log => log.error?.value)).toEqual(['first', 'second']);
      expect(sent.every(log => log.payloadMode === 'whole-v1')).toBe(true);
    } finally {
      for (const other of new Set(nested)) if (other !== logger) other.destroy();
    }
  });

  it.each([false, true])('observes one dispatch across reentrant startup (filtered=%s)', async filtered => {
    // Vitest's bound window facade does not dispatch through its onerror property.
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    vi.stubGlobal('window', frame.contentWindow);
    inject();
    const previous = window.onerror;
    const host = vi.fn(() => true);
    window.onerror = host;
    let logger: AemeathLogger | undefined;
    const observed: string[] = [];
    const reason = {
      name: 'Error',
      get message() {
        logger ??= initAemeath({
          ...base, errorCapture: true, upload,
          deduplication: { strategy: 'logId', levels: ['error'] },
          beforeSend(log) {
            observed.push(log.error!.type);
            return filtered && log.tags?.source === 'early-error' ? null : log;
          },
        });
        return 'reentrant';
      },
    };
    const dispatch = () => window.dispatchEvent(new window.ErrorEvent('error', {
      cancelable: true, error: reason, message: 'reentrant',
    }));
    try {
      expect(dispatch()).toBe(false);
      expect(observed).toEqual(['error']);
      // Reusing the same reason for another occurrence is still a new error.
      expect(dispatch()).toBe(false);
      await drain(logger!);
      expect(host).toHaveBeenCalledTimes(2);
      expect(host.mock.contexts.every(receiver => receiver === window)).toBe(true);
      expect(observed).toEqual(['error', 'global']);
      expect(sent.map(log => log.error?.type)).toEqual(filtered ? ['global'] : ['error', 'global']);
    } finally {
      resetAemeath();
      window.onerror = previous;
      vi.unstubAllGlobals();
      frame.remove();
    }
  });

  it('keeps the replacement singleton when beforeSend resets the host', async () => {
    inject(); capture('first'); capture('stale');
    let replacement: AemeathLogger | undefined;
    let count = 0;
    const returned = initAemeath({ ...base, upload, beforeSend() {
      count++;
      resetAemeath();
      replacement = initAemeath({ ...base, upload });
      return null;
    } });
    expect(count).toBe(1);
    expect(getAemeath()).toBe(replacement);
    expect(returned).toBe(replacement);
    replacement!.info('replacement');
    await drain(replacement!);
    expect(sent.map(log => log.message)).toEqual(['replacement']);
  });

  it('does not replay records already consumed by a fallback logger', async () => {
    inject(); capture('before configuration');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const fallback = getAemeath();
    expect(fallback.hasPlugin('upload')).toBe(false);
    expect(win.__EARLY_ERRORS__).toHaveLength(0);
    expect(initAemeath({ ...base, upload })).toBe(fallback);
    await drain(fallback);
    expect(sent).toEqual([]);
  });

  it('ignores an unreadable script hook without breaking startup', async () => {
    Object.defineProperty(win, '__flushEarlyErrors__', {
      configurable: true, get() { throw Error('unavailable'); },
    });
    const logger = initAemeath({ ...base, upload });
    logger.info('control');
    await drain(logger);
    expect(sent.map(log => log.message)).toEqual(['control']);
  });
});
