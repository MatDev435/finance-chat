import { randomUUID } from 'node:crypto';

export const CONTEXT_TTL_MS = 15 * 60 * 1000;
export const EXCHANGE_TTL_MS = 5 * 60 * 1000;
const EXCHANGE_USER_MAX = 300;
const EXCHANGE_ASSISTANT_MAX = 500;

const clip = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * Short-lived, structured conversation context, kept in memory per user and
 * account (one chat), like the pending previews. Two independent kinds:
 *
 * - draft: transactions interpreted by the AI that still miss data (a
 *   category, an amount). Nothing is written while it exists; it becomes a
 *   normal preview once complete.
 * - query: the filters (never the results) of the last search, so a follow-up
 *   ("e no total?") can reuse them.
 *
 * - exchange: the last message and the text of its answer (clipped), for 5
 *   minutes, so a short reply ("sim", "essa", "e a de viagem?") can be read
 *   by the AI in context.
 *
 * Instead of the chat history, only these compact structures are ever sent
 * to the model. Both expire, and a restart simply forgets them.
 */
export function createConversationStore({ now = Date.now, ttlMs = CONTEXT_TTL_MS, exchangeTtlMs = EXCHANGE_TTL_MS } = {}) {
  const slots = new Map();
  const slotOf = (userId, accountId) => `${userId}\u0000${accountId}`;

  function prune() {
    const time = now();
    for (const [key, slot] of slots) {
      if (slot.draft && slot.draft.expiresAt <= time) slot.draft = null;
      if (slot.query && slot.query.expiresAt <= time) slot.query = null;
      if (slot.exchange && slot.exchange.expiresAt <= time) slot.exchange = null;
      if (!slot.draft && !slot.query && !slot.exchange) slots.delete(key);
    }
  }

  function slot(userId, accountId, create = false) {
    prune();
    const key = slotOf(userId, accountId);
    let current = slots.get(key);
    if (!current && create) {
      current = { draft: null, query: null, exchange: null };
      slots.set(key, current);
    }
    return current || null;
  }

  return {
    /** { id, items, missing, contextKey, expiresAt } or null. */
    getDraft(userId, accountId) {
      return slot(userId, accountId)?.draft ?? null;
    },

    /** Replaces the chat's draft (a new one gets a new id: buttons of an older draft stop working). */
    putDraft(userId, accountId, { items, missing = [], contextKey, id = randomUUID() }) {
      const draft = { id, items, missing, contextKey, expiresAt: now() + ttlMs };
      slot(userId, accountId, true).draft = draft;
      return draft;
    },

    clearDraft(userId, accountId) {
      const current = slot(userId, accountId);
      if (current) current.draft = null;
    },

    getQuery(userId, accountId) {
      return slot(userId, accountId)?.query?.filters ?? null;
    },

    putQuery(userId, accountId, filters) {
      slot(userId, accountId, true).query = { filters, expiresAt: now() + ttlMs };
    },

    clearQuery(userId, accountId) {
      const current = slot(userId, accountId);
      if (current) current.query = null;
    },

    /** { user, assistant } of the last message of this chat (5 minutes), or null. */
    getExchange(userId, accountId) {
      const exchange = slot(userId, accountId)?.exchange;
      return exchange ? { user: exchange.user, assistant: exchange.assistant } : null;
    },

    putExchange(userId, accountId, { user, assistant }) {
      const entry = { user: clip(user, EXCHANGE_USER_MAX), assistant: clip(assistant, EXCHANGE_ASSISTANT_MAX) };
      if (!entry.user || !entry.assistant) return;
      slot(userId, accountId, true).exchange = { ...entry, expiresAt: now() + exchangeTtlMs };
    },

    get size() {
      prune();
      return slots.size;
    },
  };
}
