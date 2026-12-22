// Run the same unpacked modules in Node/fake-indexeddb and native browser CI.
// The upload callback simulates an unreachable endpoint. Storage stays real.
export async function runPayloadDeliveryContract({ loadModule = ref => import(ref), format = 'js' } = {}) {
  const { SubmissionPlugin } = await loadModule('/candidate/dist/plugins/SubmissionPlugin.' + format);
  const { ObservationSession, ObservationPlugin, eventTransport } =
    await loadModule('/candidate/dist/observation.' + format);
  const sdk = await loadModule('/candidate/dist/singleton.' + format);
  const { decodePayload, decodePayloadChunks, gzipJson } = await loadModule('/candidate/dist/payload-codec.' + format);
  const requireState = (condition, message) => { if (!condition) throw new Error(message); };
  async function until(predicate, label) {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > 6000) throw new Error('Timed out waiting for ' + label);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }
  const dbName = 'aemeath-delivery-' + format + '-' + Math.random().toString(36).slice(2);
  const base = {
    errorCapture: false, browserApiErrors: false, enableConsole: false, network: { enabled: false },
    cache: { enabled: false }, offlinePersistence: { storage: 'indexeddb', dbName, key: dbName },
    queue: { suspectedOfflineThreshold: 1, concurrency: 1 },
  };
  const queued = new Map(), persisted = new Set(), sent = [], delivered = [], failures = [], drops = [];
  const observe = logger => {
    logger.on('delivery:delivered', ({ log }) => delivered.push(log.logId));
    logger.on('delivery:dropped', ({ log, reason }) => drops.push([log.logId, reason]));
  };
  const codec = gzipJson();
  const levels = ['track'];
  let encoded = 0, prepared = 0;
  const text = 'Unicode 🙂'.repeat(9000);
  try {
    const first = sdk.initAemeath({
      ...base, deduplication: { strategy: 'logId', levels },
      payloadCodec: { levels, codec: { ...codec, encode(bytes) { encoded++; return codec.encode(bytes); } } },
      beforeSend(log) { prepared++; delete log.context.secret; return log; },
      upload: async log => {
        failures.push({ logId: log.logId, requestId: log.requestId });
        return { success: false, retryReason: 'network' };
      },
    });
    const grant = { mode: 'send', policyVersion: 'p1' };
    const session = new ObservationSession({ scope: 'example', identityEpoch: 1, grant });
    const view = session.startView('first');
    first.use(new ObservationPlugin(session.forLog));
    observe(first);
    const offline = first.getPluginInstance('offline-persistence');
    await offline.whenReady();
    requireState(offline.getStatus().backend === 'indexeddb', 'IndexedDB unavailable');
    requireState(first.getPluginInstance('payload-codec')?.getStatus().ready, 'Missing codec');
    first.on('delivery:queued', ({ log }) => queued.set(log.logId, log.context.$ap));
    first.on('delivery:persisted', event => {
      if (event.backend === 'indexeddb') persisted.add(event.logId);
    });
    for (const sequence of [1, 2]) first.track('same', { context: { sequence, text, secret: 'removed' } });
    requireState(queued.size === 2 && encoded === 2 && prepared === 2, 'Synchronous admission or codec count');
    requireState(!delivered.length && !failures.length, 'Admission was mistaken for a delivery');
    await until(() => persisted.size === 2 && offline.getStatus().pending === 2, 'two durable receipts');
    requireState([...queued.keys()].every(id => persisted.has(id)), 'Persistence changed identity');
    requireState(failures.length === 1 && !drops.length && !delivered.length, 'Network failure became terminal');
    sdk.resetAemeath();

    session.changeIdentity(2);
    session.authorize(grant);
    session.startView('second');
    // Roll back both the writer and the identity policy. Keep the SDK queue and
    // independent reader. A new beforeSend must never rewrite a stored envelope.
    const restored = sdk.initAemeath({
      ...base, beforeSend(log) { prepared++; return log; },
      upload: eventTransport(async ({ batchId, events: [log] }) => {
        sent.push(log);
        return { status: 200, body: { version: 1, batchId,
          results: [{ logId: log.logId, status: 'duplicate', sameContent: true, durable: true }] } };
      }),
    });
    restored.use(new ObservationPlugin(session.forLog));
    observe(restored);
    const replay = restored.getPluginInstance('offline-persistence');
    await replay.whenReady();
    requireState(!restored.hasPlugin('payload-codec') && !restored.hasPlugin('deduplication'), 'Rollback enabled an optional plugin');
    requireState(replay.getStatus().backend === 'indexeddb', 'Recovery switched storage');
    await until(() => delivered.length >= 2 && replay.getStatus().pending === 0, 'confirmed replay');
    requireState(prepared === 2 && encoded === 2 && sent.length === 2 && new Set(delivered).size === 2,
      'Re-encoding, re-filtering or repeated acknowledgement');
    const sequences = [];
    for (const log of sent) {
      requireState(log.payloadMode === 'whole-v1' && log.tags.offlineReplay && !log.tags.splitId, 'Replay protocol changed');
      requireState(delivered.includes(log.logId) && queued.has(log.logId), 'Unknown replay identity');
      requireState(log.requestId && log.requestId !== failures[0].requestId, 'Attempt ID reused');
      requireState(JSON.stringify(log.context.$ap) === JSON.stringify(queued.get(log.logId)), 'Envelope changed');
      const decoded = await decodePayload(log.context.$ap);
      requireState(decoded.status === 'ok' && decoded.value.text === text && !('secret' in decoded.value), 'Invalid replay body');
      const link = decoded.value.link;
      requireState(link?.viewId === view.link.viewId && link.sessionId === view.link.sessionId &&
        link.runtimeId === view.link.runtimeId && link.identityEpoch === 1,
        'Recovered snapshot was lost or rebound to another identity');
      sequences.push(decoded.value.sequence);
    }
    requireState(sequences.sort().join(',') === '1,2' && !drops.length, 'Missing or duplicated content');
    restored.track('new', { context: { plain: true } });
    await until(() => delivered.length >= 3, 'new plain log');
    requireState(sent.length === 3 && prepared === 3 && !sent[2].payloadMode && sent[2].context.plain === true,
      'Rollback changed the legacy path');
    requireState(sent[2].context.link?.identityEpoch === 2, 'New observations used the old identity');
    sdk.resetAemeath();

    // One physical record must carry both logical IDs across storage, even
    // when the next startup has neither a selector nor an encoder.
    const calls = [], completed = [], replayed = [];
    let selected = 0;
    const grouped = sdk.initAemeath({
      ...base, payloadCodec: { levels, codec, keepContextKeys: ['series'] },
      deduplication: { strategy: 'custom', levels, getKey(log) {
        selected++;
        return log.context.series === 'demo' && log.context.$ap ? 'local-only-key' : undefined;
      } },
      upload: async () => ({ success: false, retryReason: 'network' }),
    });
    const storage = grouped.getPluginInstance('offline-persistence');
    await storage.whenReady();
    grouped.on('log', log => calls.push(log.logId));
    const submissions = new SubmissionPlugin();
    grouped.use(submissions);
    grouped.track('sample', { context: { series: 'demo', value: 42 } });
    const ticket = submissions.submit('track', 'sample', { context: { series: 'demo', value: 42 } });
    requireState(ticket.getSnapshot().state === 'merged' && ticket.getSnapshot().count === 2, 'Missing live alias');
    await until(() => storage.getStatus().pending === 1, 'shared record on disk');
    requireState(ticket.getSnapshot().stage === 'persisted' && !ticket.getSnapshot().final, 'Missing durable alias');
    requireState(selected === 2 && new Set(calls).size === 2, 'Selector or logical ID count');
    requireState(grouped.getPluginInstance('upload').getDeduplicationStats().shared === 1, 'Coalescing failed');
    sdk.resetAemeath();
    const interrupted = await ticket.done;
    requireState(interrupted.stage === 'persisted' && interrupted.state === 'rejected', 'Ticket survived reset');
    const totals = [];
    const drain = sdk.initAemeath({
      ...base, upload: async log => { replayed.push(log); return { success: true }; },
    });
    drain.on('delivery:group', group => { if (group.state === 'delivered') totals.push(group); });
    drain.on('delivery:receipt', event => { if (event.state === 'delivered') completed.push(event); });
    const remainder = drain.getPluginInstance('offline-persistence');
    await remainder.whenReady();
    await until(() => completed.length >= 2 && !remainder.getStatus().pending, 'both logical receipts');
    requireState(completed.length === 2 && completed.every((r, i) => r.logId === calls[i] && r.ownerLogId === calls[0]),
      'Logical receipt ownership changed');
    requireState(replayed.length === 1 && replayed[0].logId === calls[0] && selected === 2 &&
      !JSON.stringify(replayed).includes('local-only-key') && !('sharedIds' in replayed[0]), 'Shared replay leaked metadata');
    requireState(totals.length === 1 && totals[0].ownerLogId === calls[0] && totals[0].count === 2 &&
      totals[0].mergedCount === 1 && ticket.getSnapshot() === interrupted, 'Wrong shared group after restart');
    const restoredBody = await decodePayload(replayed[0].context.$ap);
    requireState(restoredBody.status === 'ok' && restoredBody.value.value === 42, 'Shared payload changed');
    sdk.resetAemeath();

    // Stop after the second request. Recover one owner and replay the exact
    // same byte ranges without depending on the original codec configuration.
    const partial = [], recovered = [], finalIds = [];
    const chunkText = 'sample-🙂'.repeat(400);
    const maxBytes = 1200;
    const writer = sdk.initAemeath({
      ...base, payloadCodec: { levels, codec: gzipJson({ level: 0 }), split: { maxBytes } },
      upload: async log => {
        partial.push(log);
        return partial.length === 1 ? { success: true } : { success: false, retryReason: 'network' };
      },
    });
    writer.on('delivery:delivered', ({ log }) => finalIds.push(log.logId));
    const disk = writer.getPluginInstance('offline-persistence');
    await disk.whenReady();
    writer.track('metric.sample', { context: { text: chunkText } });
    await until(() => disk.getStatus().pending === 1, 'one interrupted chunk group on disk');
    requireState(partial.length === 2 && !finalIds.length, 'Partial delivery incorrectly settled');
    sdk.resetAemeath();

    const resume = sdk.initAemeath({
      ...base,
      upload: async log => {
        recovered.push(log);
        const part = log.context.$ap;
        return part.index === part.total ? { success: true, completedGroup: part.groupId } : { success: true };
      },
    });
    resume.on('delivery:delivered', ({ log }) => finalIds.push(log.logId));
    const remaining = resume.getPluginInstance('offline-persistence');
    await remaining.whenReady();
    await until(() => finalIds.length && !remaining.getStatus().pending, 'confirmed assembly');
    const parts = recovered.map(log => log.context.$ap);
    requireState(recovered.length > 2 && parts.length === parts[0].total && finalIds.length === 1
      && finalIds[0] === parts[0].groupId, 'Group ownership changed');
    requireState(recovered.every(log => log.payloadMode === 'chunk-v1' && log.tags.offlineReplay
      && new TextEncoder().encode(JSON.stringify(log)).length <= maxBytes), 'Recovered request exceeds the byte budget');
    requireState(partial.every((log, i) => log.logId === recovered[i].logId && log.requestId !== recovered[i].requestId
      && JSON.stringify(log.context.$ap) === JSON.stringify(parts[i])), 'Chunk cut or identity changed');
    const decodedChunks = await decodePayloadChunks([...parts].reverse().concat(parts[0]));
    requireState(decodedChunks.status === 'ok' && decodedChunks.value.text === chunkText, 'Recovered chunks incomplete');
    return { queued: queued.size, persisted: persisted.size, replayed: sequences.length, plain: 1, shared: completed.length, groups: finalIds.length };
  } finally {
    sdk.resetAemeath();
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(dbName);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Payload delivery left IndexedDB open'));
    });
  }
}
