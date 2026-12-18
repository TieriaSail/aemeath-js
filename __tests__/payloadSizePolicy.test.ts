import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AemeathLogger } from '../src/core/Logger';
import { createNoopAdapter } from '../src/platform/noop';
import { PayloadSanitizePlugin } from '../src/plugins/PayloadSanitizePlugin';
import { UploadPlugin } from '../src/plugins/UploadPlugin';
import { initAemeath, resetAemeath } from '../src/singleton';
import { LogLevel, type LogEntry } from '../src/types';
import { sanitizeLogEntry } from '../src/utils/payloadSanitize';

const cleanOnly = { maxBytes: false } as const;
const dataURL = 'data:image/png;base64,' + 'A'.repeat(900);
const large = '汉🙂'.repeat(6_000);
const quiet = {
  platform: createNoopAdapter(), enableConsole: false, browserApiErrors: false,
  errorCapture: false, network: { enabled: false }, offlinePersistence: false as const,
};

function entry(context: LogEntry['context']): LogEntry {
  return { logId: 'report-id', timestamp: 1, level: LogLevel.TRACK, message: 'report', context };
}

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  resetAemeath();
  vi.restoreAllMocks();
});

describe('payloadSanitize.maxBytes', () => {
  it.each([
    { name: 'one large field', context: { body: 'x'.repeat(1024 * 1024) }, original: 'rejected' },
    { name: 'several fields', context: { left: large, right: large }, original: 'split' },
  ])('keeps $name together with accurate bytes and original identity', ({ context, original }) => {
    const input = entry(context);
    expect(sanitizeLogEntry(input).status).toBe(original);
    const result = sanitizeLogEntry(input, cleanOnly);
    expect(result.status).toBe('ok');
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]).toBe(input);
    expect(result.bytes).toBe(Buffer.byteLength(JSON.stringify(input)));
    expect(input.tags).toBeUndefined();
  });

  it('preserves the 59,744-byte default boundary and numeric fallback rules', () => {
    const limit = 59_744;
    const base = Buffer.byteLength(JSON.stringify(entry({ body: '' })));
    const exact = entry({ body: 'x'.repeat(limit - base) });
    const over = entry({ body: 'x'.repeat(limit - base + 1) });
    for (const maxBytes of [undefined, 60_000, 60_000.9, 0, -1, 1023, NaN, Infinity]) {
      expect(sanitizeLogEntry(exact, { maxBytes }).status).toBe('ok');
      expect(sanitizeLogEntry(over, { maxBytes }).status).toBe('rejected');
    }
    for (const invalid of ['false', '', true, null]) {
      expect(sanitizeLogEntry(over, { maxBytes: invalid as unknown as number }).status).toBe('rejected');
    }
    expect(sanitizeLogEntry(over, { maxBytes: Number.MAX_SAFE_INTEGER }).status).toBe('ok');
    expect(sanitizeLogEntry(over, cleanOnly).status).toBe('ok');
  });

  it('keeps cleaning attachments, cycles, getters, serialization failures and deep graphs', () => {
    let reads = 0;
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    let deep: object = {};
    for (let i = 0; i < 15; i++) deep = { deep };
    const input = entry({
      body: large + large, loop, deep, blob: new Blob(['secret']), binary: new Uint8Array(16),
      get image() { reads++; return dataURL; },
      broken: { toJSON() { throw new Error('broken'); } }, amount: BigInt(22),
    });
    const result = sanitizeLogEntry(input, cleanOnly);
    expect(result.status).toBe('ok');
    expect(result.bytes).toBe(Buffer.byteLength(JSON.stringify(result.entries[0])));
    expect(reads).toBe(1);
    expect(result.entries[0]?.context?.body).toBe(large + large);
    expect(result.entries[0]?.logId).toBe(input.logId);
    expect(JSON.stringify(result.entries)).not.toContain(dataURL);
    expect(result.strips.map(strip => strip.kind)).toEqual(expect.arrayContaining([
      'data-url', 'binary', 'circular', 'depth', 'unserializable',
    ]));
    expect(result.strips.filter(strip => strip.kind === 'binary')).toHaveLength(2);
  });

  it('retains the traversal budget on large object arrays', () => {
    const result = sanitizeLogEntry(entry({ items: Array.from({ length: 50_001 }, () => ({})) }), cleanOnly);
    expect(result.status).toBe('ok');
    expect(result.strips.some(strip => strip.kind === 'budget')).toBe(true);
  });

  it('rejects an irreparable envelope without reporting a size overflow or forwarding raw data', () => {
    const plugin = new PayloadSanitizePlugin(cleanOnly);
    const logger = new AemeathLogger({ platform: createNoopAdapter(), enableConsole: false });
    try {
      logger.use(plugin);
      const dropped = vi.fn();
      const sizeRejected = vi.fn();
      logger.on('upload:drop', dropped);
      logger.on('payload:rejected', sizeRejected);
      const bad = { ...entry({ image: dataURL }), extra: BigInt(1) };
      expect(sanitizeLogEntry(bad, cleanOnly).status).toBe('rejected');
      expect(plugin.afterLog(bad)).toBe(false);
      expect(plugin.getStats().rejected).toBe(1);
      expect(sizeRejected).not.toHaveBeenCalled();
      expect(dropped).toHaveBeenCalledWith(expect.objectContaining({ reason: 'no-retry' }));
    } finally { logger.destroy(); }
  });

  it('passes one sanitized entry through beforeSend, filtering and delivery without size events', async () => {
    const seen: LogEntry[] = [];
    const sent: LogEntry[] = [];
    const event = vi.fn();
    const logger = initAemeath({
      ...quiet, payloadSanitize: cleanOnly,
      beforeSend: log => {
        seen.push(log);
        if (log.message === 'private') return null;
        return { ...log, context: { ...log.context, token: '[redacted]' } };
      },
      upload: async log => { sent.push(log); return { success: true }; },
      onDrop: event,
    });
    const plugin = logger.getPluginInstance('payload-sanitize') as PayloadSanitizePlugin;
    expect(plugin).toBeInstanceOf(PayloadSanitizePlugin);
    logger.on('payload:split', event);
    logger.on('payload:rejected', event);
    logger.on('upload:drop', event);
    const context = { left: large, right: large, image: dataURL, token: 'private-token' };
    logger.track('report', { context });
    logger.info('private', { context });
    await (logger.getPluginInstance('upload') as UploadPlugin).flush();
    expect(seen.map(log => log.message)).toEqual(['report', 'private']);
    expect(seen[0]?.context?.image).toContain('[omitted:data-url');
    expect(sent).toHaveLength(1);
    expect(sent[0]?.logId).toBe(seen[0]?.logId);
    expect(sent[0]?.context).toMatchObject({ left: large, right: large, token: '[redacted]' });
    expect(sent[0]?.tags?.splitId).toBeUndefined();
    expect(context.image).toBe(dataURL);
    expect(event).not.toHaveBeenCalled();
    expect(plugin.getStats()).toEqual({ processed: 2, sanitized: 2, split: 0, splitChunks: 0, rejected: 0 });
  });

  it('honors incremental installation without changing a running instance on repeated init', () => {
    const logger = initAemeath({ ...quiet, payloadSanitize: false });
    expect(logger.hasPlugin('payload-sanitize')).toBe(false);
    initAemeath({ payloadSanitize: cleanOnly });
    const plugin = logger.getPluginInstance('payload-sanitize') as PayloadSanitizePlugin;
    initAemeath({ payloadSanitize: { maxBytes: 1024 } });
    expect(logger.getPluginInstance('payload-sanitize')).toBe(plugin);
    logger.info('large', { context: { body: large + large } });
    expect(plugin.getStats()).toMatchObject({ processed: 1, rejected: 0, split: 0 });
  });
});

describe('explicit opt-in and diagnostic isolation', () => {
  it('does not disable size limits through inherited false values', () => {
    const inherited = Object.create({ maxBytes: false });
    const input = entry({ body: large + large });
    expect(sanitizeLogEntry(input, inherited).status).toBe('rejected');
    expect(new PayloadSanitizePlugin(inherited).afterLog(input)).toBe(false);
  });

  it('does not restore an unclean body when the diagnostic console throws', () => {
    vi.spyOn(console, 'info').mockImplementation(() => { throw Error('console unavailable'); });
    const logger = new AemeathLogger({ platform: createNoopAdapter(), enableConsole: false });
    try {
      logger.use(new PayloadSanitizePlugin(cleanOnly));
      const received: LogEntry[] = [];
      logger.on('log', log => { received.push(log); });
      logger.info('test', { context: { image: dataURL } });
      expect(received).toHaveLength(1);
      expect(received[0]?.context?.image).toContain('[omitted:data-url');
    } finally { logger.destroy(); }
  });

  it('never sends the original body to the uploader or drop diagnostics after a failed snapshot', async () => {
    const onDrop = vi.fn();
    const sent = vi.fn(async () => ({ success: true }));
    const logger = initAemeath({ ...quiet, upload: sent, onDrop, payloadSanitize: cleanOnly });
    logger.use({
      name: 'invalid-envelope', install() {},
      afterLog(log) { return { ...log, extra: BigInt(1) }; },
    });
    logger.info('sensitive', { context: { token: 'private', body: large + large } });
    await (logger.getPluginInstance('upload') as UploadPlugin).flush();
    expect(sent).not.toHaveBeenCalled();
    expect(onDrop).toHaveBeenCalledOnce();
    expect(onDrop).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'info', message: '[omitted:unserializable]' }),
      expect.objectContaining({ reason: 'no-retry' }),
    );
    expect(JSON.stringify(onDrop.mock.calls)).not.toMatch(/sensitive|private/);
  });

  it('keeps previously ignored IIFE options inert even when a getter throws', async () => {
    const sdk = await import('../src/browser');
    const read = vi.fn(() => { throw Error('legacy getter'); });
    try {
      const logger = sdk.init({
        enableConsole: false, errorCapture: false, browserApiErrors: false,
        payloadSanitize: Object.defineProperty({}, 'maxBytes', { get: read }) as { maxBytes: false },
      });
      expect(read).not.toHaveBeenCalled();
      const plugin = logger.getPluginInstance('payload-sanitize') as PayloadSanitizePlugin;
      expect(plugin.afterLog(entry({ body: large + large }))).toBe(false);
    } finally { sdk.destroy(); }
  });
});

describe('sanitizer integration boundaries', () => {
  it('retains the default limit if a proxy makes the explicit opt-in unverifiable', () => {
    const options = new Proxy({ maxBytes: false } as const, {
      getOwnPropertyDescriptor() { throw new Error('descriptor unavailable'); },
    });
    const logger = initAemeath({ ...quiet, payloadSanitize: options });
    const plugin = logger.getPluginInstance('payload-sanitize') as PayloadSanitizePlugin;
    logger.info('large', { context: { body: large + large } });
    expect(plugin.getStats().rejected).toBe(1);
    expect(sanitizeLogEntry(entry({ body: large + large }), options).status).toBe('rejected');
  });

  it.each(['info', 'warn', 'error'] as const)(
    'keeps cleaning, splitting and rejection independent of a throwing console.%s',
    async method => {
      vi.spyOn(console, method).mockImplementation(() => { throw new Error('unavailable bridge'); });
      const received: LogEntry[] = [];
      const drops: string[] = [];
      const logger = initAemeath({
        ...quiet,
        upload: async log => { received.push(log); return { success: true }; },
        onDrop: (_, info) => drops.push(info.reason),
      });
      logger.track('image', { context: { image: dataURL } });
      logger.track('multiple', { context: { left: large, right: large } });
      logger.track('oversized', { context: { body: large + large } });
      await (logger.getPluginInstance('upload') as UploadPlugin).flush();
      const split = received.filter(log => log.message === 'multiple');
      expect(split.map(log => log.tags?.splitIndex)).toEqual([1, 2]);
      expect(received.find(log => log.message === 'image')?.context?.image).toContain('[omitted:data-url');
      expect(received.some(log => log.message === 'oversized')).toBe(false);
      expect(drops).toEqual(['payload-too-large']);
    },
  );

  it('does not recapture a rejection as an application error', async () => {
    const { ErrorCapturePlugin } = await import('../src/plugins/ErrorCapturePlugin');
    const logger = new AemeathLogger({ platform: createNoopAdapter(), enableConsole: false });
    const original = console.error;
    try {
      const messages: string[] = [];
      logger.on('log', log => { messages.push(log.message); });
      logger.use(new ErrorCapturePlugin({ captureConsoleError: true }));
      logger.use(new PayloadSanitizePlugin());
      expect(console.error).not.toBe(original);
      logger.info('large', { context: { body: large + large } });
      expect(messages).toEqual([]);
      const control = new Error('application control');
      control.stack = 'Error: application control\n    at render (https://app.test/client.js:2:3)';
      console.error(control);
      expect(messages).toHaveLength(1);
      expect(original).toHaveBeenCalledWith(control);
    } finally { logger.destroy(); }
    expect(console.error).toBe(original);
  });

  it('prevents an envelope serializer from reintroducing a raw body after cleaning and redaction', async () => {
    const upload = vi.fn(async (_log: LogEntry) => ({ success: true }));
    const onDrop = vi.fn();
    const serializer = vi.fn(() => ({ image: dataURL, token: 'private-token' }));
    const logger = initAemeath({
      ...quiet, upload, onDrop, payloadSanitize: cleanOnly,
      beforeSend: log => ({ ...log, context: { token: '[redacted]' } }),
    });
    logger.use({
      name: 'custom-envelope', install() {},
      afterLog(log) { return { ...log, toJSON: serializer }; },
    });
    logger.track('private', { context: { image: dataURL, token: 'private-token' } });
    await (logger.getPluginInstance('upload') as UploadPlugin).flush();
    expect(upload).not.toHaveBeenCalled();
    expect(serializer).not.toHaveBeenCalled();
    expect(onDrop).toHaveBeenCalledOnce();
    expect(onDrop.mock.calls[0]?.[1].reason).toBe('no-retry');
    expect(JSON.stringify(onDrop.mock.calls)).not.toContain('private-token');
  });

  it('bounds prototype inspection when a proxy cycles back to itself', () => {
    let visits = 0;
    const log: LogEntry = new Proxy(entry({ image: dataURL }), {
      getPrototypeOf() {
        // The trap has its own stop so a regression fails instead of hanging the test process.
        if (++visits > 64) throw Error('unbounded prototype walk');
        return log;
      },
    });
    const result = sanitizeLogEntry(log, cleanOnly);
    expect(visits).toBeLessThanOrEqual(64);
    expect(result.status).toBe('ok');
    expect(result.entries[0]?.context?.image).toContain('[omitted:data-url');
  });

  it('never forwards an uninspected envelope after a transient ownKeys failure', () => {
    let enumerations = 0;
    const log = new Proxy(entry({ image: dataURL }), {
      ownKeys(target) {
        if (++enumerations === 1) throw Error('snapshot unavailable');
        return Reflect.ownKeys(target);
      },
    });
    const result = sanitizeLogEntry(log, cleanOnly);
    expect(result.status).toBe('rejected');
    expect(result.entries).toEqual([]);
  });

  it('isolates an unreadable nested object rather than re-enumerating it at upload', () => {
    let enumerations = 0;
    const preview = new Proxy({ image: dataURL }, {
      ownKeys(target) {
        if (++enumerations === 1) throw Error('preview unavailable');
        return Reflect.ownKeys(target);
      },
    });
    const result = sanitizeLogEntry(entry({ preview, body: 'keep' }), cleanOnly);
    expect(result.entries[0]?.context).toEqual({ preview: '[omitted:unserializable]', body: 'keep' });
    expect(enumerations).toBe(1);
  });

  it('continues to clean nested toJSON results once and retains plain toJSON fields', () => {
    const serializer = vi.fn(() => ({ cover: dataURL }));
    const input = { ...entry({ preview: { toJSON: serializer } }), toJSON: 'metadata' };
    const result = sanitizeLogEntry(input, cleanOnly);
    expect(result.status).toBe('ok');
    expect(serializer).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(result.entries[0])).not.toContain(dataURL);
    expect(result.entries[0]).toHaveProperty('toJSON', 'metadata');
  });
});
