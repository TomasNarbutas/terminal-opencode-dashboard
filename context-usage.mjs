export const usageEvents = new Set([
  'session.step.ended', 'session.step.failed', 'session.compaction.ended',
  'session.revert.staged', 'session.revert.cleared', 'session.revert.committed',
]);

function total(tokens) {
  const fields = [tokens?.input, tokens?.output, tokens?.reasoning, tokens?.cache?.read, tokens?.cache?.write];
  if (!fields.every(n => Number.isSafeInteger(n) && n >= 0)) return;
  const sum = fields.reduce((a, b) => a + b);
  if (Number.isSafeInteger(sum) && sum > 0) return sum;
}

function fromPage(messages, boundary) {
  if (!Array.isArray(messages)) return;
  for (const message of messages) {
    if (typeof message?.type !== 'string') return;
    if (boundary !== undefined) {
      if (message.id === boundary) boundary = undefined;
      continue;
    }
    if (message.type === 'compaction' && message.status === 'completed') return;
    if (message.type === 'assistant' && message.tokens !== undefined) return total(message.tokens);
  }
}

function boundaryOf(revert) {
  if (revert == null) return;
  return typeof revert.messageID === 'string' && revert.messageID ? revert.messageID : null;
}

export function createContextUsage(load, signal) {
  const entries = new Map(), queue = new Map(), reverts = new Map();
  let sessions = new Map(), active = 0, revision = 0;

  function invalidate(id) {
    entries.delete(id);
    queue.delete(id);
  }

  async function seed(id, entry) {
    active++;
    try {
      const page = await load(id);
      // Events replace entries, so a late response can only modify its own seed.
      entry.value = fromPage(page?.data, entry.boundary);
    } catch {
      // Keep unknown cached; renders must not retry a failed request.
    } finally {
      active--;
      drain();
    }
  }

  function drain() {
    while (active < 3 && queue.size && !signal.aborted) {
      const [id, entry] = queue.entries().next().value;
      queue.delete(id);
      void seed(id, entry);
    }
  }

  function boundary(id) {
    return reverts.has(id) ? reverts.get(id).boundary : boundaryOf(sessions.get(id)?.revert);
  }

  return {
    get revision() { return revision; },
    sync(rows, startedAt) {
      sessions = rows;
      // A list begun before a revert cannot supersede the streamed boundary.
      for (const [id, change] of reverts) {
        if (change.revision <= startedAt) reverts.delete(id);
      }
      for (const [id, entry] of entries) {
        if (!rows.has(id) || rows.get(id).parentID || entry.boundary !== boundary(id)) invalidate(id);
      }
    },
    contextTokens(id, seed = true) {
      if (signal.aborted || !sessions.has(id) || sessions.get(id).parentID) return;
      if (entries.has(id)) return entries.get(id).value;
      if (!seed) return;
      const entry = { boundary: boundary(id) };
      if (entry.boundary === null) return;
      entries.set(id, entry);
      queue.set(id, entry);
      drain();
    },
    event({ type, data, durable }) {
      const id = data?.sessionID ?? durable?.aggregateID;
      if (typeof id !== 'string' || !id) return;
      if (type.startsWith('session.revert.')) {
        const boundary = type === 'session.revert.staged' ? boundaryOf(data?.revert) ?? null : undefined;
        reverts.set(id, { revision: ++revision, boundary });
        invalidate(id);
        return;
      }
      if (!sessions.has(id) || sessions.get(id).parentID || boundary(id) !== undefined) return;
      if (type === 'session.step.failed' && (data?.cost == null || data?.tokens == null)) return;
      queue.delete(id);
      entries.set(id, { value: type === 'session.compaction.ended' ? undefined : total(data?.tokens) });
    },
  };
}
