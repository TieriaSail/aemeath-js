/**
 * Shared helpers for the instrumentation layer.
 */

export function safeParseJSON(text: string): unknown {
  try {
    return JSON.parse(text, (key, value) => {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') return undefined;
      return value;
    });
  } catch {
    return text;
  }
}

export function extractBusinessInfo(data: unknown): { code?: number | string; message?: string } {
  if (!data || typeof data !== 'object') return {};
  const obj = data as Record<string, unknown>;
  const rawMsg = obj['message'] ?? obj['msg'] ?? obj['error'];
  return {
    code: obj['code'] as number | string | undefined,
    message: typeof rawMsg === 'string' ? rawMsg : undefined,
  };
}

/**
 * Safely serialize a request body for logging.
 * Works for both Fetch BodyInit and XHR send() parameter types.
 */
export function captureRequestBody(body: unknown): unknown {
  if (body == null) return undefined;
  try {
    if (typeof body === 'string') return safeParseJSON(body);
    if (typeof FormData !== 'undefined' && body instanceof FormData) return '[FormData]';
    if (typeof Blob !== 'undefined' && body instanceof Blob) {
      const size = Object.getOwnPropertyDescriptor(Blob.prototype, 'size')?.get?.call(body);
      return size === undefined ? '[Blob]' : `[Blob size=${size}]`;
    }
    if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer) {
      const size = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get?.call(body);
      return size === undefined ? '[ArrayBuffer]' : `[ArrayBuffer size=${size}]`;
    }
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
      // A subclass or instance converter can have side effects or redact data.
      if (Object.getPrototypeOf(body) !== URLSearchParams.prototype ||
          Object.prototype.hasOwnProperty.call(body, 'toString')) return '[URLSearchParams]';
      return URLSearchParams.prototype.toString.call(body);
    }
    if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) return '[ReadableStream]';
    if (typeof Document !== 'undefined' && body instanceof Document) return '[Document]';
    return '[Non-string body]';
  } catch {
    return '[Unable to parse request body]';
  }
}
