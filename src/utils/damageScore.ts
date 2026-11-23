/**
 * Damage likelihood — a targeting aid, pure and no I/O.
 *
 * WHAT THIS IS AND IS NOT
 * It is a BAND (Low / Moderate / High) with the inputs that produced it. It is
 * deliberately NOT a percentage. Half the inputs are measured (hail size over
 * this address, from hail_grid); the other half is a heuristic about roof age.
 * Nothing in that mix supports a calibrated probability, so emitting "87%"
 * would be inventing precision — and would be indefensible the moment a
 * homeowner or adjuster asked where the number came from. A band plus its
 * reasons can be defended; a fabricated percentage cannot. The word
 * "probability" is avoided in the output for the same reason.
 *
 * Combined as a small MATRIX rather than a weighted sum. A sum would let a
 * very old roof with no hail drift upward, and would miss the domain fact that
 * big hail on a NEW roof is usually a WORSE lead — it often means the roof was
 * already claimed and replaced because of that very storm, which is exactly
 * what the 🆕 New Roof label records.
 */

export type DamageBand = 'low' | 'moderate' | 'high' | 'unknown';

export const BAND_LABEL: Record<DamageBand, string> = {
  low: 'LOW',
  moderate: 'MODERATE',
  high: 'HIGH',
  unknown: 'UNKNOWN',
};

export const BAND_COLOR: Record<DamageBand, string> = {
  low: '#16a34a',
  moderate: '#d97706',
  high: '#dc2626',
  unknown: '#9ca3af',
};

/** Asphalt shingles lose impact resistance with age against a ~15–20 yr
 *  service life; the owner's model treats 15 as the inflection. */
export const ROOF_AGE_INFLECTION = 15;

export interface DamageInput {
  /** Biggest hail recorded over this address, inches. null = none on record. */
  maxSizeInches: number | null;
  /** Age in years. null when unknown. */
  roofAgeYears: number | null;
  /** True when roofAgeYears came from house year-built, not a known roof date. */
  roofAgeIsEstimate: boolean;
  /** The 🆕 New Roof label — a direct observation that beats any estimate. */
  markedNewRoof?: boolean;
}

export interface DamageAssessment {
  band: DamageBand;
  /** Short, human-readable inputs — rendered beside the band. */
  reasons: string[];
  /** True when any input was inferred rather than known. */
  hasEstimate: boolean;
}

type HailTier = 'none' | 'marginal' | 'significant' | 'severe';
type RoofTier = 'new' | 'mid' | 'aging' | 'old' | 'unknown';

function hailTier(maxInches: number | null): HailTier {
  if (maxInches === null || maxInches <= 0) return 'none';
  if (maxInches >= 1.75) return 'severe';
  if (maxInches >= 1.0) return 'significant';
  return 'marginal';           // 0.75–1.0": real but often argued
}

function roofTier(age: number | null, markedNew?: boolean): RoofTier {
  if (markedNew) return 'new';  // observed, outranks any estimate
  if (age === null) return 'unknown';
  if (age < 5) return 'new';
  if (age < 10) return 'mid';
  if (age < ROOF_AGE_INFLECTION) return 'aging';
  return 'old';
}

/**
 * The matrix. Rows = hail over this address; columns = roof susceptibility.
 *
 * Note the deliberate asymmetry in the `new` column: even severe hail on a new
 * roof is only moderate, because a new roof in a hail corridor was very likely
 * just replaced on a claim for that storm.
 */
const MATRIX: Record<HailTier, Record<RoofTier, DamageBand>> = {
  none:        { new: 'low',      mid: 'low',      aging: 'low',      old: 'low',      unknown: 'low' },
  marginal:    { new: 'low',      mid: 'low',      aging: 'moderate', old: 'moderate', unknown: 'low' },
  significant: { new: 'low',      mid: 'moderate', aging: 'high',     old: 'high',     unknown: 'moderate' },
  severe:      { new: 'moderate', mid: 'high',     aging: 'high',     old: 'high',     unknown: 'moderate' },
};

export function assessDamage(input: DamageInput): DamageAssessment {
  const h = hailTier(input.maxSizeInches);
  const r = roofTier(input.roofAgeYears, input.markedNewRoof);

  const reasons: string[] = [];

  reasons.push(
    input.maxSizeInches && input.maxSizeInches > 0
      ? `${input.maxSizeInches.toFixed(2)}" hail on record`
      : 'no hail on record'
  );

  if (input.markedNewRoof) {
    reasons.push('marked New Roof');
  } else if (input.roofAgeYears !== null) {
    reasons.push(
      `roof ~${Math.round(input.roofAgeYears)} yr${input.roofAgeIsEstimate ? ' (est.)' : ''}`
    );
  } else {
    reasons.push('roof age unknown');
  }

  // Hail is measured; roof age is not. With no hail data AND no roof age there
  // is nothing to assess — say so rather than defaulting to "low", which would
  // read as "checked, and it's fine".
  const band: DamageBand =
    h === 'none' && r === 'unknown' ? 'unknown' : MATRIX[h][r];

  return {
    band,
    reasons,
    hasEstimate: Boolean(input.roofAgeIsEstimate && !input.markedNewRoof),
  };
}

/**
 * Roof age from whatever is known, flagging when it is inferred.
 * House year-built is a POOR proxy — roofs get replaced, and in hail country
 * they get replaced often — so it is always returned as an estimate.
 */
export function deriveRoofAge(
  roofReplacedYear: number | null | undefined,
  houseYearBuilt: number | null | undefined,
  now: Date = new Date(),
): { years: number | null; isEstimate: boolean } {
  const y = now.getFullYear();
  if (roofReplacedYear) return { years: Math.max(0, y - roofReplacedYear), isEstimate: false };
  if (houseYearBuilt) return { years: Math.max(0, y - houseYearBuilt), isEstimate: true };
  return { years: null, isEstimate: false };
}
