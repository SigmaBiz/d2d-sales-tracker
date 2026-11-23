/**
 * Local knock storage — pure helpers, no I/O (same pattern as analytics.ts /
 * stormPicks.ts, so the merge and dedupe logic can be exercised directly).
 *
 * WHY THIS EXISTS
 * Saving a knock used to branch on connectivity at the moment of the tap:
 *   if (net.isConnected) { insert; if (error) throw }  else { queue }
 * `NetInfo.isConnected` only means the radio is associated — not that anything
 * is reachable. One bar at a door, a timeout, a Supabase hiccup all took the
 * online branch, threw, and the knock was never queued. A door with NO signal
 * queued correctly; a door with BAD signal lost the knock — and bad signal is
 * the normal field condition.
 *
 * ζ: Z₁ (write depends on connectivity) → Z₂ (write is always local; sync is a
 * separate, retrying concern that cannot lose data).
 */

import { Knock } from '../types';

/**
 * RFC-4122 v4 shape, generated on-device.
 *
 * Math.random, not crypto: this needs no unpredictability, only uniqueness, and
 * avoiding expo-crypto keeps the whole change OTA-deliverable (a native module
 * would force a TestFlight build). Collision risk at a few hundred knocks a day
 * is negligible.
 *
 * The client-generated id is also what makes sync IDEMPOTENT — see
 * `mergeKnocks`. It is the fix for the duplicate-lead bug (two `lead` rows at
 * the same address): an insert that COMMITS but whose response is lost used to
 * be re-queued and inserted a second time. Same id ⇒ the retry upserts.
 */
export function newKnockId(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

/**
 * A queued knock plus the follow-ups that depend on it existing server-side.
 *
 * `contacts` has a FOREIGN KEY to `knocks`, so a contact can only be written
 * after its knock lands. Queueing them separately would fail with an FK
 * violation offline; queueing them together lets sync apply them in order.
 * Property details are bundled for the same reason (an UPDATE offline would
 * match zero rows and be silently lost).
 */
export interface QueuedKnock {
  knock: Knock;
  contact?: {
    name?: string;
    phone?: string;
    email?: string;
    insurance_carrier?: string;
  };
  property?: {
    year_built?: number; sqft?: number;
    roof_replaced_year?: number; shingle_type?: string;
  };
}

/**
 * Queue entries were bare Knock objects before follow-ups were bundled.
 * Normalise so an app updated mid-shift doesn't drop whatever was already
 * queued — that data is unsynced by definition, so losing it is losing field work.
 */
export function normalizeQueueEntry(raw: any): QueuedKnock {
  if (raw && typeof raw === 'object' && 'knock' in raw) {
    return { ...raw, knock: reviveKnock(raw.knock) };
  }
  return { knock: reviveKnock(raw) };      // legacy shape
}

export function normalizeQueue(raw: any[]): QueuedKnock[] {
  return (raw ?? []).map(normalizeQueueEntry);
}

/** A knock awaiting upload. `syncStatus: 'pending'` marks it in the UI. */
export type PendingKnock = Knock & { syncStatus: 'pending' };

export function isPending(k: Knock): boolean {
  return k.syncStatus === 'pending';
}

/**
 * Server knocks ∪ local pending knocks, newest first, de-duped by id.
 *
 * The SERVER row wins on conflict: once a knock has synced, the server copy is
 * authoritative (it may carry server-side changes such as a lifecycle status
 * mirrored onto the label). The local copy only fills gaps.
 */
export function mergeKnocks(server: Knock[], pending: Knock[]): Knock[] {
  const byId = new Map<string, Knock>();
  for (const k of pending) byId.set(k.id, k);
  for (const k of server) byId.set(k.id, k);   // server overwrites pending
  return [...byId.values()].sort((a, b) => {
    const ta = a.knocked_at instanceof Date ? a.knocked_at.getTime() : new Date(a.knocked_at).getTime();
    const tb = b.knocked_at instanceof Date ? b.knocked_at.getTime() : new Date(b.knocked_at).getTime();
    return tb - ta;
  });
}

/**
 * Drop from the queue everything the server has confirmed.
 * Compared by id, so a knock that synced under a lost response is still
 * removed — it is present on the server, which is the only thing that matters.
 */
export function removeSynced(queue: Knock[], syncedIds: string[]): Knock[] {
  const done = new Set(syncedIds);
  return queue.filter(k => !done.has(k.id));
}

/** Knocks are stored as JSON; `knocked_at` must come back as a Date. */
export function reviveKnock(raw: any): Knock {
  return { ...raw, knocked_at: new Date(raw.knocked_at) };
}

export function reviveKnocks(raw: any[]): Knock[] {
  return (raw ?? []).map(reviveKnock);
}

/**
 * Cap the offline read-cache. Bounds AsyncStorage growth — a statewide swath is
 * already ~1MB and Android's default AsyncStorage budget is 6MB, so an
 * unbounded knock cache is a real risk rather than a theoretical one.
 * Newest-first input assumed.
 */
export const CACHE_LIMIT = 2000;

export function capCache(knocks: Knock[], limit: number = CACHE_LIMIT): Knock[] {
  return knocks.slice(0, limit);
}
