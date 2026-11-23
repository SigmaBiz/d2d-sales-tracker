/**
 * Per-address hail statistics — pure, no I/O (same pattern as stormPicks.ts).
 *
 * Computed from the rows `storms_for_point` already returns, so this costs no
 * extra round trip. Bounded by the number of processed storm dates (~300 at
 * full depth), which is why client-side aggregation is fine here.
 *
 * HONESTY CONSTRAINT, deliberately baked in:
 * These are OBSERVED FREQUENCIES over a known window, not probabilities. The
 * window is carried through every result so the UI can say "since May 2021"
 * instead of implying all-time. Two reasons that matters:
 *   1. The backfill only covers dates SPC flagged as having reported hail. MESH
 *      sees hail on days nobody called in (proven: 2026-10-13, SPC 1.55" vs
 *      MESH 4.33"), so even inside the window this is a floor.
 *   2. A handful of years cannot support the word "probability" for a tail
 *      event like 1.75"+ hail. Reporting "2 events in 5.5 years" is defensible;
 *      "36% chance" is not.
 */

import { StormAtPoint, DIRECT_HIT_MILES } from './stormPicks';

/** Industry damage thresholds. 1" is the common shingle-damage floor; 1.75"
 *  is where carriers rarely argue. */
export const SIGNIFICANT_INCHES = 1.0;
export const SEVERE_INCHES = 1.75;

/**
 * Earliest date the hail_grid backfill covers. Update when the backfill
 * deepens — a stale value understates the window and inflates the annual rate.
 * Callers that know the real value (e.g. from hail_grid_dates) should pass it.
 */
export const DEFAULT_COVERAGE_START = '2021-05-01';

export interface AddressHailStats {
  /** Storms whose swath actually covered this address. */
  directHits: number;
  significantEvents: number;   // >= 1.0"
  severeEvents: number;        // >= 1.75"
  maxSizeInches: number | null;
  maxSizeDate: string | null;
  mostRecentSignificant: string | null;
  /** Significant events per year over the covered window. */
  significantPerYear: number | null;
  coverageStart: string;
  coverageYears: number;
}

export function computeAddressStats(
  storms: StormAtPoint[],
  now: Date = new Date(),
  coverageStart: string = DEFAULT_COVERAGE_START,
): AddressHailStats {
  // Only storms that were actually overhead count toward this address's
  // history — a swath 2 miles away did not hit this roof.
  const hits = storms.filter(s => s.nearestMiles <= DIRECT_HIT_MILES);

  const significant = hits.filter(s => s.maxSizeInches >= SIGNIFICANT_INCHES);
  const severe = hits.filter(s => s.maxSizeInches >= SEVERE_INCHES);

  let maxSizeInches: number | null = null;
  let maxSizeDate: string | null = null;
  for (const s of hits) {
    if (maxSizeInches === null || s.maxSizeInches > maxSizeInches) {
      maxSizeInches = s.maxSizeInches;
      maxSizeDate = s.date;
    }
  }

  const mostRecentSignificant = significant.length
    ? significant.reduce((a, b) => (a.date > b.date ? a : b)).date
    : null;

  const startMs = new Date(coverageStart + 'T00:00:00').getTime();
  const coverageYears = Math.max(0, (now.getTime() - startMs) / (365.25 * 86_400_000));

  return {
    directHits: hits.length,
    significantEvents: significant.length,
    severeEvents: severe.length,
    maxSizeInches,
    maxSizeDate,
    mostRecentSignificant,
    // Guard the divisor: a near-zero window would produce a nonsense rate.
    significantPerYear: coverageYears >= 0.5
      ? significant.length / coverageYears
      : null,
    coverageStart,
    coverageYears,
  };
}

/** "May 2021" — for stating the window without implying a precise start. */
export function formatCoverageStart(coverageStart: string): string {
  return new Date(coverageStart + 'T00:00:00').toLocaleDateString('en-US', {
    month: 'long', year: 'numeric',
  });
}

/**
 * One-line summary for the detail sheet. Phrased as counts over a stated
 * window — never as a probability.
 */
export function summarizeStats(s: AddressHailStats): string {
  if (s.directHits === 0) {
    return `No hail recorded on this address since ${formatCoverageStart(s.coverageStart)}`;
  }
  const parts = [
    `${s.significantEvents} event${s.significantEvents === 1 ? '' : 's'} ≥${SIGNIFICANT_INCHES}"`,
    `since ${formatCoverageStart(s.coverageStart)}`,
  ];
  if (s.severeEvents > 0) {
    parts.push(`· ${s.severeEvents} ≥${SEVERE_INCHES}"`);
  }
  if (s.maxSizeInches !== null) {
    parts.push(`· worst ${s.maxSizeInches.toFixed(2)}"`);
  }
  return parts.join(' ');
}
