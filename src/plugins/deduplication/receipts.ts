import type { SubmissionRegistry } from '../submission/registry';
import type { AemeathInterface, DeduplicationDecision, DeduplicationStats, DeliveryReceipt, LogEntry } from '../../types';
import { identify, sameContent, snapshot, type CustomIdentity } from './custom';
import type { Policy } from './policy';
import type { DeduplicationItem } from './queue';

/** A narrow storage port shared even when plugins come from different bundles. */
export const RECEIPTS: unique symbol = Symbol.for('aemeath.delivery.receipts.v1');

interface Group {
  ids: string[];
  isolated?: boolean;
  identity?: CustomIdentity;
  epoch?: number;
  state: DeliveryReceipt['state'];
}

interface Selection {
  event: DeduplicationDecision;
  group: Group;
}

const MAX_MEMBERS = 128;
const validId = (id: unknown): id is string => typeof id === 'string' && !!id.trim() && id.length <= 256;
const states = new Map<string, DeliveryReceipt['state']>([
  ['upload:enqueued', 'queued'], ['upload:attempt', 'attempt'], ['upload:retry-scheduled', 'retry-scheduled'],
  ['upload:parked', 'parked'], ['upload:unparked', 'unparked'], ['upload:success', 'delivered'], ['upload:drop', 'dropped'],
]);

function notify(host: AemeathInterface, receipt: DeliveryReceipt): void {
  try { host.emit('delivery:receipt', Object.freeze(receipt)); } catch { /* custom host */ }
}

/**
 * One queue item owns the request. Only logical IDs travel with its stored
 * copy. No second queue, retry timer, cross-tab lease or replay callback.
 */
export class ReceiptLedger {
  subscriptions?: SubmissionRegistry;
  private readonly groups = new WeakMap<LogEntry, Group>();
  private readonly stats = { shared: 0, conflicts: 0, fallbacks: 0 };
  private selecting = false;
  private announcing = false;
  private publishing = false;
  private hasAliases = false;

  private publishGroup(host: AemeathInterface, ownerLogId: string, state: DeliveryReceipt['state'], count: number): void {
    if (this.publishing) return;
    this.publishing = true;
    try { host.emit('delivery:group', Object.freeze({ ownerLogId, state, count, mergedCount: count - 1 })); }
    catch { /* custom host */ }
    finally { this.publishing = false; }
  }

  getStats(): DeduplicationStats { return { ...this.stats }; }

  prepare(
    item: DeduplicationItem, policy: Policy, scope: string, epoch: number,
    owners: () => Iterable<DeduplicationItem>, active: () => boolean,
  ): Selection | undefined {
    const logId = item.log.logId;
    let identity: CustomIdentity | undefined;
    if (!this.selecting && validId(logId)) {
      this.selecting = true;
      try { identity = identify(item.log, policy, scope); }
      catch { /* selector and snapshot failures never discard a log */ }
      finally { this.selecting = false; }
    }
    if (!active()) return undefined;
    let decision: DeduplicationDecision | undefined;
    if (identity) {
      item.log = identity.log;
      for (const owner of owners()) {
        const group = this.groups.get(owner.log);
        const previous = group?.identity;
        if (!group || !previous || group.epoch !== epoch || previous.policy !== policy || previous.scope !== scope || previous.key !== identity.key) continue;
        if (!sameContent(previous.log, identity.log)) {
          decision = { decision: 'conflict', logId, ownerLogId: previous.log.logId };
          continue;
        }
        if (group.ids.length >= MAX_MEMBERS) {
          identity = undefined;
          break;
        }
        group.ids.push(logId);
        this.hasAliases = true;
        this.stats.shared++;
        return { event: { decision: 'shared', logId, ownerLogId: previous.log.logId }, group };
      }
    }
    if (!identity) {
      this.stats.fallbacks++;
      decision = { decision: 'fallback', logId };
    } else if (decision) this.stats.conflicts++;
    const group: Group = { ids: [logId], identity, epoch, isolated: !!identity, state: 'queued' };
    this.groups.set(item.log, group);
    return decision && { event: decision, group };
  }

  announce(host: AemeathInterface, { event: decision, group }: Selection): void {
    if (decision.decision === 'shared' && decision.ownerLogId) {
      const count = group.ids.length;
      this.subscriptions?.share(decision.logId, decision.ownerLogId, count);
      // The alias starts at queued, but the physical request can already be in flight.
      this.publishGroup(host, decision.ownerLogId, group.state, count);
      notify(host, { logId: decision.logId, ownerLogId: decision.ownerLogId, state: 'queued' });
    }
    // A diagnostic listener may itself use this logger. Keep that delivery,
    // but never feed its diagnostic back into the same synchronous callback.
    if (this.announcing) return;
    this.announcing = true;
    try { host.emit('deduplication:decision', Object.freeze(decision)); }
    catch { /* custom host */ }
    finally { this.announcing = false; }
  }

  // Preserve a mutable transport copy without exposing the immutable owner
  // to mutations from an upload callback or a retry.
  forAttempt(log: LogEntry): LogEntry {
    if (!this.groups.get(log)?.isolated) return log;
    try { return snapshot(log, false); }
    catch {
      // A restored, independently admitted log can exceed selector limits.
      // Keep its original transport path instead of failing every retry.
      return log;
    }
  }

  owns(items: Iterable<DeduplicationItem>, id: string): boolean {
    if (this.hasAliases) {
      for (const item of items) if (this.groups.get(item.log)?.ids.includes(id, 1)) return true;
    }
    return false;
  }

  // The physical queue can release a record that the persistence plugin
  // still owns. Its synchronous drop listener confirms the handoff.
  defer(log: LogEntry, memoryOnly = false): void {
    this.subscriptions?.defer(log, memoryOnly);
    const group = this.groups.get(log);
    if (group?.state === 'dropped') group.state = 'deferred';
  }

  // Capture recipients before invoking observers. A listener can synchronously
  // enqueue another sample, replace a plugin or settle a different request.
  transition(event: string, payload: unknown): ((host: AemeathInterface) => void) | undefined {
    const next = states.get(event);
    if (!next) return;
    const { log, reason, retryCount, source } = payload as {
      log: LogEntry; reason?: string; retryCount?: number; source?: string;
    };
    // The short-lived upload cache can expire before a longer-lived offline
    // copy even starts hydrating. Only the mirror's expiry is known here.
    const state = next === 'dropped' && source === 'upload-cache' && reason === 'cache-expired'
      ? 'cache-expired' : next;
    const group = this.groups.get(log);
    if (!group) return this.subscriptions?.transition(log, state, 1, reason);
    if (group.state === 'delivered' || group.state === 'dropped') return;
    const update = this.subscriptions?.transition(log, state, group.ids.length, reason);
    group.state = state;
    if (state === 'delivered' || state === 'dropped') group.identity = undefined;
    const ids = group.ids.slice();
    const ownerLogId = ids[0]!;
    return host => {
      const outcome = state === 'dropped' && group.state === 'deferred' ? 'deferred' : state;
      update?.();
      // A listener may have admitted more members or completed the group.
      if (group.state === outcome && ids.length === group.ids.length) this.publishGroup(host, ownerLogId, outcome, ids.length);
      for (const logId of ids) notify(host, { logId, ownerLogId, state: outcome, reason, retryCount });
    };
  }

  // Durable records must be self-contained. After the first offline snapshot
  // no later call may attach an ID that is missing from the committed record.
  snapshot(log: LogEntry, seal = false): string[] | undefined {
    const group = this.groups.get(log);
    if (!group) return;
    if (seal) group.identity = undefined;
    return group.ids.slice();
  }

  restore(
    log: LogEntry, ids: unknown, reserved: { has(id: string): boolean },
  ): readonly string[] | undefined {
    if (!Array.isArray(ids) || !ids.length || ids.length > MAX_MEMBERS || ids[0] !== log.logId ||
        !ids.every(validId) || new Set(ids).size !== ids.length) return;
    // Storage can be edited or partially restored. An alias must never
    // suppress a real queued record or claim another owner's receipt.
    const members = ids.filter((id, index) => index === 0 || !reserved.has(id));
    if (members.length > 1) this.hasAliases = true;
    this.groups.set(log, { ids: members, state: 'queued', isolated: true });
    return members;
  }
}
