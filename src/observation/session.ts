import { Budget, type ObservationBudget } from './budget';
import { attachEarly } from './early';
import { isPreparingObservation } from '../core/observation';
import type { AemeathInterface, AemeathPlugin, LogEntry } from '../types';
import { generateId } from '../utils/generateId';
import { readLink, validId, type LinkV1, type ResourceObservation } from './link';

export type Mode = 'off' | 'local' | 'send';
export type Outcome = 'success' | 'failure' | 'cancelled' | 'unknown';
export interface Grant {
  mode: Mode;
  policyVersion: string;
  bodies?: boolean;
}
export interface ObservationOptions {
  scope: string;
  identityEpoch: number;
  grant?: Grant;
  budget?: ObservationBudget;
  /** Names the host may supply from an automatic event adapter. */
  automaticActions?: readonly string[];
  sampleRate?: number;
  /**
   * Opt into automatic rotation after foreground inactivity (e.g. 30 * 60 * 1000).
   * Omit for manual session ownership. Background logs and callbacks never extend this window.
   */
  idleTimeoutMs?: number;
  /** Optional deterministic inputs for native clocks and tests. */
  wall?: () => number;
  monotonic?: () => number;
  random?: () => number;
  id?: () => string;
}
export interface ViewStats {
  actions: number;
  ended: number;
  failed: number;
  durations: number;
  resources: number;
  completed: number;
}
export interface Measurement {
  readonly view?: Readonly<ViewStats>;
  readonly sampleId: string;
  readonly kind: 'view' | 'action' | 'duration';
  readonly name: string;
  readonly link: LinkV1;
  readonly outcome: Outcome;
  readonly durationMs?: number;
}
export interface Span {
  readonly link: LinkV1;
  end(outcome?: Outcome): Measurement | undefined;
  request(): ResourceObservation | undefined;
}
type Snapshot = Pick<LinkV1, 'occurredAtMs' | 'elapsedMs' | 'clockEpoch' | 'clockQuality'>;

class Clock {
  private anchor?: { wall: number; tick: number };
  private last = 0;
  private epoch = 0;
  constructor(private readonly options: ObservationOptions) {}

  get tick(): number { return this.last; }
  reanchor(): void { this.epoch++; this.anchor = undefined; }

  sample(current: () => boolean): Snapshot | undefined {
    try {
      const wall = Math.floor((this.options.wall ?? Date.now)());
      if (!current()) return;
      const source = this.options.monotonic ??
        (typeof performance !== 'undefined' && performance.now ? () => performance.now() : undefined);
      if (!current()) return;
      const tick = source ? Math.floor(source()) : wall;
      if (!current() || ![wall, tick].every(x => Number.isSafeInteger(x) && x >= 0)) return;
      const reset = !!this.anchor && (tick < this.last ||
        Math.abs(wall - this.anchor.wall - (tick - this.anchor.tick)) > 2000);
      if (reset) this.epoch++;
      if (reset || !this.anchor) this.anchor = { wall, tick };
      this.last = tick;
      return { occurredAtMs: wall, elapsedMs: tick - this.anchor.tick, clockEpoch: this.epoch,
        clockQuality: reset ? 'discontinuous' : source ? 'monotonic' : 'estimated' };
    } catch { return; }
  }
}

// Kept handles must retain only the link after retirement. Construct them
// outside the session so their closures cannot capture its clock or options.
function spanHandle(link: LinkV1, callbacks: Omit<Span, 'link'> | undefined) {
  const retire = () => { callbacks = undefined; };
  const span: Span = Object.freeze({
    link,
    end: (outcome?: Outcome) => {
      const current = callbacks;
      retire();
      return current?.end(outcome);
    },
    request: () => callbacks?.request(),
  });
  return { span, retire };
}

type Generation = {
  resources: {
    active(): boolean;
    allowsBody(): boolean;
    observe(stats?: ViewStats): string | undefined;
  } | undefined;
};

// There may be many in-flight resources. Revoke all of them through a single
// generation without keeping a collection of every request in the session.
function resourceHandle(token: Generation, link: LinkV1, stats?: ViewStats): ResourceObservation {
  let completed: LinkV1 | undefined;
  const active = () => token.resources?.active() === true;
  return Object.freeze({
    link, active,
    allowsBody: () => active() && token.resources?.allowsBody() === true,
    completion: () => {
      if (!active() || !token.resources) return;
      if (completed) return completed;
      const observedViewId = token.resources.observe(stats);
      completed = observedViewId ? Object.freeze({ ...link, observedViewId }) : link;
      return completed;
    },
  });
}

/** One per runtime. No timers, storage, upload or implicit global action. */
export class ObservationSession {
  private readonly clock: Clock;
  private readonly scope: string;
  private readonly idle?: number;
  private lastActivity?: { tick: number; wall: number };
  private paused = false;
  private sampling = false;
  private sources = new WeakMap<object, { name: string; span: Span }>();
  private readonly rate: number;
  private readonly makeId: () => string;
  private readonly draw: () => number;
  private epoch: number;
  private generation: Generation = { resources: undefined };
  private grant?: Readonly<Grant>;
  private runtime?: string;
  private session?: string;
  private selected = false;
  private destroyed = false;
  private view?: Span;
  private readonly open = new Map<Span, () => void>();
  private dropped = 0;
  private readonly budget: Budget;
  private readonly automatic: Set<string>;
  private stats?: ViewStats;
  private previousView?: Measurement;
  private detach?: () => void;

  constructor(options: ObservationOptions) {
    this.budget = new Budget(options.budget);
    this.automatic = new Set(options.automaticActions?.filter(validId));
    this.clock = new Clock(options);
    this.scope = options.scope;
    this.epoch = options.identityEpoch;
    this.idle = options.idleTimeoutMs;
    this.rate = options.sampleRate ?? 1;
    this.makeId = options.id ?? generateId;
    this.draw = options.random ?? Math.random;
    if (options.grant) this.authorize(options.grant);
  }

  private invalidateHandles(): void {
    this.generation.resources = undefined;
    this.generation = { resources: undefined };
    this.sources = new WeakMap();
    this.view = undefined;
    this.stats = undefined;
    this.previousView = undefined;
    for (const retire of this.open.values()) retire();
    this.open.clear();
  }

  private reset(): void {
    this.invalidateHandles();
    this.paused = false;
    this.grant = undefined;
    this.budget.reset();
    this.session = undefined;
    this.lastActivity = undefined;
    this.selected = false;
  }

  authorize(grant: Grant): boolean {
    this.reset();
    if (this.destroyed) return false;
    try {
      const token = this.generation;
      // A grant is data, not a callback or a prototype default.
      const props = Object.getOwnPropertyDescriptors(grant);
      const mode = props.mode?.value;
      const policyVersion = props.policyVersion?.value;
      const bodies = props.bodies?.value;
      if (props.bodies && !('value' in props.bodies)) return false;
      if (token !== this.generation) return false;
      if (mode === 'off') return true;
      if (!this.budget.valid || (mode !== 'local' && mode !== 'send') || !validId(policyVersion) || !validId(this.scope) ||
          !Number.isSafeInteger(this.epoch) || this.epoch < 0 || !Number.isFinite(this.rate) ||
          (this.idle !== undefined && (!Number.isSafeInteger(this.idle) || this.idle <= 0)) ||
          this.rate < 0 || this.rate > 1) return false;
      const runtime = this.runtime ?? this.makeId();
      if (!validId(runtime) || token !== this.generation) return false;
      const session = this.makeId();
      if (!validId(session) || token !== this.generation) return false;
      const sample = this.rate > 0 && this.rate < 1 ? this.draw() : 0;
      if (token !== this.generation || !Number.isFinite(sample) || sample < 0 || sample >= 1) return false;
      this.runtime = runtime;
      this.session = session;
      this.selected = sample < this.rate;
      this.grant = Object.freeze({ mode, policyVersion, bodies: bodies === true });
      return true;
    } catch { return false; }
  }

  /** Changing identity closes the old grant. Only the host can grant the new one. */
  changeIdentity(epoch: number): boolean {
    if (this.destroyed || !Number.isSafeInteger(epoch) || epoch <= this.epoch) return false;
    this.reset();
    this.epoch = epoch;
    return true;
  }
  revoke(): void { this.reset(); }
  destroy(): void { this.destroyed = true; this.reset(); this.detach?.(); }
  lastView(): Measurement | undefined {
    if (!this.previousView || !this.stamp(false)) return;
    return this.previousView;
  }

  /** Install before early events. Only one owner may bridge a given window. */
  attachEarly(): () => void {
    if (this.destroyed) return () => {};
    this.detach?.();
    const detach = attachEarly(() => {
      const snapshot = this.forLog();
      if (!snapshot) return;
      const token = this.generation;
      return () => token === this.generation && this.stamp(false) && token === this.generation
        ? snapshot : undefined;
    });
    this.detach = detach;
    return detach;
  }

  autoAction(name: string, source: object): Span | undefined {
    if (!source || !this.automatic.has(name)) return;
    return this.startAction(name, source);
  }
  status() {
    return { budget: this.budget.status(), paused: this.paused, idle: !!this.grant && !this.session, mode: this.grant?.mode ?? 'off', identityEpoch: this.epoch, sampled: this.selected,
      sampleRate: this.rate, open: this.open.size, dropped: this.dropped, destroyed: this.destroyed };
  }

  pause(): void {
    if (!this.grant || this.paused) return;
    this.paused = true;
    this.invalidateHandles();
  }

  resume(): void {
    if (!this.grant || !this.paused) return;
    this.paused = false;
    this.clock.reanchor();
  }

  /** Expire lazily, even when a late body read is the first operation after idle.
   * Only explicit foreground activity may start a new sampling window. */
  private stamp(activity: boolean): Snapshot | undefined {
    if (!this.grant || this.paused || this.sampling || (!activity && !this.session)) return;
    this.sampling = true;
    try {
      const token = this.generation;
      const previousTick = this.clock.tick;
      const now = this.clock.sample(() => token === this.generation);
      if (token !== this.generation) return;
      const tick = this.clock.tick;
      const last = this.lastActivity;
      // Unreadable clocks, backwards ticks and timeout all close the same
      // sampling window. The monotonic source can stop during sleep.
      if (this.idle !== undefined && (!now || (last && (tick < previousTick || tick < last.tick ||
          tick - last.tick >= this.idle || now.occurredAtMs - last.wall >= this.idle)))) {
        this.invalidateHandles();
        this.session = undefined;
        this.selected = false;
        this.lastActivity = undefined;
      }
      if (!now) return;
      if (activity && !this.session && !this.authorize(this.grant)) return;
      if (!this.session || !this.runtime || !this.grant) return;
      if (this.idle !== undefined && (activity || !last)) {
        this.lastActivity = { tick, wall: now.occurredAtMs };
      }
      return this.selected ? now : undefined;
    } finally { this.sampling = false; }
  }

  private observe(activity: boolean): LinkV1 | undefined {
    const now = this.stamp(activity);
    if (!now || !this.session || !this.runtime || !this.grant) return;
    return Object.freeze({ version: 1, scope: this.scope, identityEpoch: this.epoch,
      sessionId: this.session, runtimeId: this.runtime, policyVersion: this.grant.policyVersion,
      sampleRate: this.rate, ...now, ...(this.view ? { viewId: this.view.link.viewId } : {}) });
  }

  snapshot = (): LinkV1 | undefined => this.observe(false);

  /** A host interaction for which no action measurement is required. */
  markActivity(): void { this.stamp(true); }

  /** Only send-mode snapshots may be injected into an existing delivery pipeline. */
  forLog = (): LinkV1 | undefined => {
    if (this.grant?.mode !== 'send') return;
    const link = this.snapshot();
    return link && this.reserve('logs', link) ? link : undefined;
  };

  private reserve(kind: 'logs' | 'resources' | 'samples', link: LinkV1, extra = 0): boolean {
    try {
      // The flat, SDK-owned link must not inherit a host toJSON hook.
      const fields = Object.assign(Object.create(null), link);
      if (this.budget.take(kind, this.clock.tick, JSON.stringify(fields).length + extra)) return true;
    } catch { /* decline if the size cannot be measured */ }
    this.dropped++;
    return false;
  }

  startView(name: string): Span | undefined {
    if (!validId(name) || this.sampling) return;
    const grant = this.grant, token = this.generation;
    this.view?.end();
    // Ending the old view reads the host clock. Only normal idle expiration
    // may rotate this same grant into a new session on this navigation.
    if (grant !== this.grant || (token !== this.generation && this.session)) return;
    return this.start('view', name);
  }
  /** Optional event identity, shared by automatic and manual observers of one interaction. */
  startAction(name: string, source?: object) { return this.start('action', name, source); }
  startDuration(name: string) { return this.start('duration', name); }

  private start(kind: Measurement['kind'], name: string, source?: object): Span | undefined {
    if (!validId(name) || (source !== undefined && (!source || typeof source !== 'object'))) return;
    const base = this.observe(kind !== 'duration');
    if (!base) return;
    const token = this.generation;
    const view = this.view;
    const previous = source && this.sources.get(source);
    if (previous && previous.span.link.viewId === base.viewId) {
      return previous.name === name && this.open.has(previous.span) ? previous.span : undefined;
    }
    if (this.open.size >= 128) { this.dropped++; return; }
    let id: string;
    try { id = this.makeId(); } catch { return; }
    // The host ID factory can navigate, finish a span or record this same
    // interaction. Check the owner and capacity before spending the budget.
    if (!validId(id) || token !== this.generation || view !== this.view) return;
    const nested = source && this.sources.get(source);
    if (nested && nested !== previous) {
      return nested.name === name && this.open.has(nested.span) ? nested.span : undefined;
    }
    if (this.open.size >= 128) { this.dropped++; return; }
    const link = kind === 'duration' ? base :
      Object.freeze({ ...base, ...(kind === 'view' ? { viewId: id } : { actionId: id }) });
    // Reserve room for the final outcome up front. End never competes with a new resource.
    if (!this.reserve('samples', link, name.length + id.length + 256) || token !== this.generation) return;
    if (kind === 'view') {
      this.stats = { actions: 0, ended: 0, failed: 0, durations: 0, resources: 0, completed: 0 };
    }
    const stats = this.stats;
    if (stats && kind === 'action') stats.actions++;
    if (stats && kind === 'duration') stats.durations++;
    const { span, retire } = spanHandle(link, {
      end: (outcome: Outcome = 'unknown'): Measurement | undefined => {
        if (!this.open.delete(span)) return;
        if (this.view === span) {
          this.view = undefined;
          this.stats = undefined;
        }
        const end = this.stamp(false);
        if (token !== this.generation) return;
        const measured = end && end.clockEpoch === base.clockEpoch
          ? { durationMs: end.elapsedMs - base.elapsedMs } : {};
        if (stats && stats === this.stats && kind === 'action') {
          stats.ended++;
          if (outcome === 'failure') stats.failed++;
        }
        const result: Measurement = Object.freeze({ sampleId: id, kind, name, link, ...measured,
          ...(stats && kind === 'view' ? { view: Object.freeze({ ...stats }) } : {}),
          outcome: ['success', 'failure', 'cancelled'].includes(outcome) ? outcome : 'unknown' });
        if (kind === 'view') this.previousView = result;
        return result;
      },
      request: (): ResourceObservation | undefined => this.resource(span),
    });
    if (kind === 'view') this.view = span;
    if (source) this.sources.set(source, { name, span });
    this.open.set(span, retire);
    return span;
  }

  startResource = (): ResourceObservation | undefined => this.resource();

  private resource(owner?: Span): ResourceObservation | undefined {
    const token = this.generation, view = this.view;
    const current = () => token === this.generation && view === this.view && (!owner || this.open.has(owner));
    const now = this.grant?.mode === 'send' ? this.snapshot() : undefined;
    if (!now || !current() || (owner && owner.link.viewId !== now.viewId)) return;
    let resourceId: string;
    try { resourceId = this.makeId(); } catch { return; }
    if (!current() || !validId(resourceId)) return;
    const link = Object.freeze({ ...now, resourceId, ...(owner?.link.actionId ? { actionId: owner.link.actionId } : {}) });
    if (!this.reserve('resources', link, 160) || token !== this.generation) return;
    const stats = this.stats;
    if (stats) stats.resources++;
    token.resources ??= {
      active: () => this.idle === undefined || !!this.stamp(false),
      allowsBody: () => this.grant?.bodies === true,
      observe: original => {
        if (original && original === this.stats) original.completed++;
        return this.view?.link.viewId;
      },
    };
    return resourceHandle(token, link, stats);
  }
}

/** Optional synchronous injection; never replace a caller's context or replay a late request as current. */
export class ObservationPlugin implements AemeathPlugin {
  readonly name = 'observation';
  readonly priority = -400;
  private logger?: AemeathInterface;
  private conflicts = 0;
  private unavailable = 0;
  constructor(private readonly provider?: () => LinkV1 | undefined) {}
  install(logger: AemeathInterface): void { this.logger = logger; }
  uninstall(): void { this.logger = undefined; }
  status() { return { conflicts: this.conflicts, unavailable: this.unavailable }; }
  afterLog(entry: LogEntry): LogEntry | undefined {
    if (!this.logger || !this.provider || isPreparingObservation()) return;
    // Never infer an earlier occurrence's owner from the account at handoff.
    if (entry.tags?.errorCategory === 'http' || entry.tags?.errorCategory === 'early' ||
        entry.tags?.source === 'early-error' || entry.tags?.offlineReplay === true) return;
    try {
      if (entry.context && 'link' in entry.context) { this.conflicts++; return; }
      const logger = this.logger;
      const value = this.provider();
      const link = readLink(value);
      if (!link && value) {
        // Consume only native rejected promises, without invoking an arbitrary then getter.
        try { void Promise.prototype.then.call(value, undefined, () => {}); } catch { /* non-promise */ }
      }
      if (link && this.logger === logger) return { ...entry, context: { ...entry.context, link } };
    } catch { /* observation failures must not fail business logging */ }
    this.unavailable++;
    return undefined;
  }
}
