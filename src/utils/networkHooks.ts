// Only wrap writable data methods. Leave host accessors and locked APIs alone.
export function readMethod<T extends object, K extends keyof T>(host: T, key: K): T[K] | undefined {
  try {
    for (let owner: object | null = host; owner; owner = Object.getPrototypeOf(owner)) {
      const property = Object.getOwnPropertyDescriptor(owner, key);
      if (property) return property.writable && typeof property.value === 'function'
        ? property.value : undefined;
    }
  } catch { /* unavailable host API */ }
  return undefined;
}

// Another logger can still be delegating to a detached instance.
const retired = new WeakMap<object, () => void>();

export function wrapMethod<T extends object, K extends keyof T>(
  host: T, key: K, original: T[K] & object, wrapper: T[K] & object,
): (() => void) | undefined {
  try {
    const own = Object.prototype.hasOwnProperty.call(host, key);
    if (readMethod(host, key) !== original || !Reflect.set(host, key, wrapper)) return;
    const restore = () => {
      if (readMethod(host, key) !== wrapper) return;
      if (own) Reflect.set(host, key, original);
      else Reflect.deleteProperty(host, key);
      retired.get(original)?.();
    };
    return () => {
      retired.set(wrapper, restore);
      try { restore(); } catch { /* host replaced or locked the method */ }
    };
  } catch { return; }
}

// Do not consume conversion hooks or getters before the host reads its arguments.
export function plainNetworkInput(input: RequestInfo | URL): boolean {
  if (typeof input === 'string') return true;
  const proto = Object.getPrototypeOf(input);
  if (typeof URL !== 'undefined' && proto === URL.prototype) {
    // A custom string conversion can send the host somewhere other than href.
    // Evaluating it here would consume a second conversion.
    return !['href', 'toString', Symbol.toPrimitive].some(key =>
      Object.prototype.hasOwnProperty.call(input, key));
  }
  return typeof Request !== 'undefined' && proto === Request.prototype &&
    !['url', 'method', 'body'].some(key => Object.prototype.hasOwnProperty.call(input, key));
}

// A chained promise would drop host extensions such as abort(), and
// consulting a custom then can alter a valid host call synchronously.
export function observeFetchResult(
  pending: Promise<Response>,
  success: (response: Response) => void,
  failure: (error: unknown) => void,
): Promise<Response> {
  try {
    if (Object.getPrototypeOf(pending) !== Promise.prototype ||
        Reflect.ownKeys(pending).length) return pending;
    return pending.then(
      response => {
        try { success(response); } catch { /* isolate diagnostics */ }
        return response;
      },
      error => {
        try { failure(error); } catch { /* preserve the original rejection */ }
        throw error;
      },
    );
  } catch {
    // The request already started. Never dispatch a second time.
    return pending;
  }
}

// These policies are synchronous. An accidental promise must neither opt in
// nor cause an unhandled rejection in the application.
export function allowsCapture(decision: unknown): boolean {
  if (decision === true) return true;
  if (decision && (typeof decision === 'object' || typeof decision === 'function')) {
    void Promise.resolve(decision).catch(() => {});
  }
  return false;
}

// Observe in-flight requests without keeping an abandoned XHR alive.
// On older hosts removal still happens on the next event or open().
type Detach = (onlyInactive?: boolean) => void;
type DetachRef = { deref(): Detach | undefined };

export function pendingXHRListeners() {
  const pending = new Set<DetachRef>();
  let sweepAt = 64;
  return {
    track(detach: Detach): (() => void) | undefined {
      try {
        const Ref = (globalThis as { WeakRef?: new (fn: Detach) => DetachRef }).WeakRef;
        if (!Ref) return;
        if (pending.size >= sweepAt) {
          for (const ref of pending) if (!ref.deref()) pending.delete(ref);
          sweepAt = Math.max(64, pending.size * 2);
        }
        const ref = new Ref(detach);
        pending.add(ref);
        return () => { pending.delete(ref); };
      } catch { return; }
    },
    prune(): void {
      for (const ref of Array.from(pending)) {
        try {
          const detach = ref.deref();
          if (detach) detach(true);
          else pending.delete(ref);
        } catch { /* an unavailable observer must not prevent teardown */ }
      }
    },
  };
}
