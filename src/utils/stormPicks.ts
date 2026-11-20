/**
 * Storm picks — which date of loss should we file for THIS address?
 *
 * Pure, no I/O (same pattern as analytics.ts / pacing.ts / labelRules.ts). The
 * ranking lives here rather than in the screen specifically so it can be
 * exercised directly: every subtle bug this project has shipped lived in logic
 * nothing could run outside the app.
 *
 * The decision being modelled: an inbound caller gives an address. Several
 * storms may have hit it. The right date of loss balances
 *   - severity AT THAT ADDRESS (a bigger stone over their roof is a stronger
 *     claim than a bigger storm that only clipped them), and
 *   - recency (carriers impose a filing window; fresher argues better).
 * Owner's rule (2026-11-20): rank by biggest hail at the address.
 *
 * Deliberately NO opaque score. Every pick carries its date, size and distance
 * so the owner can justify it to an adjuster. Explainability beats cleverness.
 */

/** One storm's effect at a single address — mirrors storms_for_point(). */
export interface StormAtPoint {
  date: string;            // YYYY-MM-DD
  maxSizeInches: number;
  nearestMiles: number;
  hitCount?: number;
}

/**
 * Half a MESH cell. The grid is 0.01° ≈ 0.69 mi lat / 0.56 mi lng (measured),
 * so within ~0.4 mi of a grid point the address sits under that cell — "where
 * the hail map cast its shadow". The previous 1.0 mi default reached ~1.5 cells
 * and reported hits for addresses plainly outside the swath.
 */
export const DIRECT_HIT_MILES = 0.4;

/** Queried radius. Beyond DIRECT_HIT_MILES it is context ("nearest was X mi"). */
export const CONTEXT_RADIUS_MILES = 3;

export type PickWindow = 'fresh' | 'recent' | 'claimable' | 'expired';

interface WindowDef {
  key: PickWindow;
  months: number;
  label: string;
  blurb: string;
}

/** Newest-first; `expired` is the implicit remainder. */
export const WINDOWS: WindowDef[] = [
  { key: 'fresh',     months: 3,  label: 'Fresh',     blurb: 'within 3 months' },
  { key: 'recent',    months: 6,  label: 'Recent',    blurb: 'within 6 months' },
  { key: 'claimable', months: 18, label: 'Claimable', blurb: 'within 18 months' },
];

export const EXPIRED_LABEL = 'Likely past filing window';

export interface RankedStorm extends StormAtPoint {
  monthsAgo: number;
  window: PickWindow;
  windowLabel: string;
  /** Under the swath, vs merely nearby. */
  direct: boolean;
}

export interface AddressStormReport {
  /** Everything found, newest first — direct hits and near misses alike. */
  all: RankedStorm[];
  /** Storms actually under the swath, biggest-first. */
  directHits: RankedStorm[];
  /** Up to 3 distinct recommendations, best first. */
  picks: Array<RankedStorm & { why: string }>;
  /** When there are no direct hits: the closest storm, for context on the call. */
  nearestMiss: RankedStorm | null;
}

/** Whole months between two dates (calendar-based, not 30-day arithmetic). */
export function monthsBetween(from: Date, to: Date): number {
  let m = (to.getFullYear() - from.getFullYear()) * 12 + (to.getMonth() - from.getMonth());
  if (to.getDate() < from.getDate()) m -= 1;   // not a full month yet
  return Math.max(0, m);
}

function windowFor(monthsAgo: number): WindowDef | null {
  return WINDOWS.find(w => monthsAgo < w.months) ?? null;
}

/**
 * Rank the storms that touched an address and recommend dates of loss.
 *
 * `now` is injectable so the windows can be tested deterministically.
 */
export function rankStormsForAddress(
  storms: StormAtPoint[],
  now: Date = new Date()
): AddressStormReport {
  const ranked: RankedStorm[] = storms.map(s => {
    const monthsAgo = monthsBetween(new Date(s.date + 'T00:00:00'), now);
    const w = windowFor(monthsAgo);
    return {
      ...s,
      monthsAgo,
      window: w ? w.key : 'expired',
      windowLabel: w ? w.label : EXPIRED_LABEL,
      direct: s.nearestMiles <= DIRECT_HIT_MILES,
    };
  });

  ranked.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));

  const directHits = ranked
    .filter(s => s.direct)
    .sort((a, b) =>
      b.maxSizeInches - a.maxSizeInches ||          // biggest at this address
      (a.date < b.date ? 1 : -1)                    // tie-break: newer
    );

  // Picks come only from direct hits — recommending a date of loss for a roof
  // the swath never covered would not survive an adjuster.
  const picks: Array<RankedStorm & { why: string }> = [];
  const taken = new Set<string>();

  const bestWithin = (months: number) =>
    directHits.find(s => s.monthsAgo < months && !taken.has(s.date));

  // 1. Strongest claimable — the lead recommendation.
  const best = bestWithin(18);
  if (best) {
    taken.add(best.date);
    picks.push({ ...best, why: 'Biggest hail at this address within 18 months' });
  }

  // 2. Biggest in a TIGHTER window, when that isn't already the lead. A
  //    newer-but-smaller storm is often the easier conversation, and a shorter
  //    gap leaves less room to argue about intervening weather.
  //    NB these are "biggest within N months", not "most recent" — the labels
  //    say so exactly, because the owner reads them to an adjuster.
  const fresh3 = bestWithin(3);
  const fresh6 = fresh3 ? null : bestWithin(6);
  const fresher = fresh3 ?? fresh6;
  if (fresher) {
    taken.add(fresher.date);
    picks.push({
      ...fresher,
      why: `Biggest within ${fresh3 ? 3 : 6} months (${fresher.monthsAgo === 0 ? 'this month' : `${fresher.monthsAgo} mo ago`})`,
    });
  }

  // 3. Backup, if the lead gets challenged.
  const backup = bestWithin(18);
  if (backup) {
    taken.add(backup.date);
    picks.push({ ...backup, why: 'Next best within 18 months — backup date of loss' });
  }

  const nearestMiss = directHits.length
    ? null
    : ranked.slice().sort((a, b) => a.nearestMiles - b.nearestMiles)[0] ?? null;

  return { all: ranked, directHits, picks, nearestMiss };
}

/** "May 8, 2026" from a YYYY-MM-DD, without UTC shifting the day. */
export function formatStormDate(date: string): string {
  return new Date(date + 'T00:00:00').toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
  });
}
