import type { DeliveryReceipt, LogEntry } from '../../types';

export const WATCH: unique symbol = Symbol.for('aemeath.submission.watch.v1');
export const PERSISTED: unique symbol = Symbol.for('aemeath.submission.persisted.v1');

export type Progress = DeliveryReceipt['state'] | 'persisted' | 'memory-only' | 'remote-delivered' | 'uninstalled';
export type Observer = (id: string, owner: string, state: Progress, count: number, reason?: string) => void;
export interface SubmissionUpload {
  [WATCH](ids: readonly string[], splitId: string | undefined, observer: Observer): (() => void) | string;
}

interface Member { id: string; owner: string; observer: Observer }

/**
 * A bounded index of active subscriptions only. The queue and offline store
 * remain the sole owners of entries. No log body or selector key is retained.
 */
export class SubmissionRegistry {
  private readonly members = new Map<string, Member>();
  private readonly owners = new Map<string, Set<Member>>();
  private readonly deferred = new WeakMap<LogEntry, 'deferred' | 'memory-only'>();

  has(id: string): boolean { return this.owners.has(id) || this.members.has(id); }

  watch(ids: readonly string[], observer: Observer): () => void {
    const members = ids.map(id => ({ id, owner: id, observer }));
    for (const member of members) {
      this.members.set(member.id, member);
      this.owners.set(member.id, new Set([member]));
    }
    return () => {
      for (const member of members) {
        if (this.members.get(member.id) !== member) continue;
        this.members.delete(member.id);
        const group = this.owners.get(member.owner);
        group?.delete(member);
        if (!group?.size) this.owners.delete(member.owner);
      }
    };
  }

  share(id: string, owner: string, count: number): void {
    const member = this.members.get(id);
    if (member) {
      this.owners.delete(id);
      member.owner = owner;
      const group = this.owners.get(owner);
      if (group) group.add(member);
      else this.owners.set(owner, new Set([member]));
    }
    this.update(owner, 'queued', count);
  }

  defer(log: LogEntry, memoryOnly: boolean): void {
    this.deferred.set(log, memoryOnly ? 'memory-only' : 'deferred');
  }

  transition(log: LogEntry, state: DeliveryReceipt['state'], count: number, reason?: string): (() => void) | undefined {
    if (!this.owners.size) return;
    const owner = log.logId;
    const group = this.owners.get(owner);
    if (!group) return;
    // Commit known outcomes before any public listener can evict, uninstall
    // or destroy the host. Public ticket callbacks run in a later microtask.
    if (state !== 'dropped') {
      this.update(owner, state, count, reason);
      return;
    }
    this.deferred.delete(log);
    // Drop handlers can synchronously claim the record for offline replay.
    return () => {
      if (this.owners.get(owner) !== group) return;
      this.update(owner, this.deferred.get(log) ?? state, count, reason);
    };
  }

  update(owner: string, state: Progress, count = 0, reason?: string): void {
    const group = this.owners.get(owner);
    if (!group) return;
    for (const member of group) member.observer(member.id, owner, state, count, reason);
  }

  stop(): void {
    for (const member of this.members.values()) member.observer(member.id, member.owner, 'uninstalled', 0);
    this.members.clear();
    this.owners.clear();
  }
}
