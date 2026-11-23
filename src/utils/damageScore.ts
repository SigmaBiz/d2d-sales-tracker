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

import { impactEnergyJoules } from './hailPhysics';
import {
  residualResistance, countSubSevere, ShingleType, ResistanceResult,
} from './roofResistance';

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

// ── Physics-based susceptibility ─────────────────────────────────────────────

export interface SusceptibilityInput {
  /** Every hail size recorded over this address, inches. */
  hailSizesInches: number[];
  roofAgeYears: number | null;
  roofAgeIsEstimate: boolean;
  shingleType: ShingleType;
  markedNewRoof?: boolean;
}

export interface Susceptibility {
  /** 0–100. NOT a percentage or a probability — a relative ranking only. */
  index: number;
  band: DamageBand;
  worstInches: number | null;
  worstJoules: number;
  resistance: ResistanceResult;
  subSevereCount: number;
  /** Hail diameter ÷ modelled resistance diameter. >1 = threshold exceeded. */
  ratio: number;
  reasons: string[];
  hasEstimate: boolean;
}

/**
 * Map a DIAMETER ratio → 0–100 index. Exactly at threshold ⇒ 50.
 *
 * Deliberately diameter, not energy. Energy scales as D⁴, so energy ratios
 * explode: a 2.5" stone on an aged 3-tab roof is ~48× the onset ENERGY, which
 * saturated the index at 100 for anything meaningfully over threshold and
 * destroyed its ability to rank one door against another — the index's whole
 * purpose. In diameter space the same case is ~2.6×, which discriminates.
 * Diameter is also how roofers and adjusters actually talk about hail.
 *
 * 1 - 2^(-ratio): ratio 1 → 50, 2 → 75, 3 → 87. Bounded, smooth, no cliff.
 */
export function ratioToIndex(diameterRatio: number): number {
  if (diameterRatio <= 0) return 0;
  return Math.round(100 * (1 - Math.pow(2, -diameterRatio)));
}

/**
 * Physics-informed susceptibility for one address.
 *
 * The BAND still comes from the matrix below, not from the index: the matrix
 * encodes the domain nuance that severe hail on a NEW roof is a worse lead
 * (already claimed and replaced). The index adds resolution for ranking.
 *
 * ⚠️ `index` is NOT a probability. Coefficients are plausible, not calibrated.
 * See the calibration plan — a percentage requires fitting against recorded
 * inspection outcomes, which is why damage_observations exists.
 */
export function assessSusceptibility(input: SusceptibilityInput): Susceptibility {
  const sizes = input.hailSizesInches.filter(s => s > 0);
  const worstInches = sizes.length ? Math.max(...sizes) : null;
  const worstJoules = worstInches ? impactEnergyJoules(worstInches) : 0;
  const subSevereCount = countSubSevere(sizes);

  const resistance = residualResistance({
    shingleType: input.shingleType,
    roofAgeYears: input.roofAgeYears,
    subSevereCount,
  });

  // Diameter ratio, not energy ratio — see ratioToIndex.
  const ratio = resistance.equivalentInches > 0 && worstInches
    ? worstInches / resistance.equivalentInches
    : 0;

  // Band from the matrix — preserves the already-claimed new-roof logic.
  const base = assessDamage({
    maxSizeInches: worstInches,
    roofAgeYears: input.roofAgeYears,
    roofAgeIsEstimate: input.roofAgeIsEstimate,
    markedNewRoof: input.markedNewRoof,
  });

  const reasons: string[] = [];
  if (worstInches) {
    // Lead with inches — the unit roofers and adjusters use. Joules second, so
    // the physics is visible without being the headline.
    reasons.push(`${worstInches.toFixed(2)}" hail (${worstJoules.toFixed(0)} J)`);
    reasons.push(`roof holds ~${resistance.equivalentInches.toFixed(2)}"`);
  } else {
    reasons.push('no hail on record');
  }
  if (input.markedNewRoof) {
    reasons.push('marked New Roof');
  } else if (input.roofAgeYears !== null) {
    reasons.push(`roof ~${Math.round(input.roofAgeYears)} yr${input.roofAgeIsEstimate ? ' (est.)' : ''}`);
  } else {
    reasons.push('roof age unknown');
  }
  if (resistance.typeAssumed) reasons.push('shingle type assumed');
  if (subSevereCount > 0) {
    reasons.push(`${subSevereCount} prior sub-severe impact${subSevereCount === 1 ? '' : 's'}`);
  }

  return {
    index: ratioToIndex(ratio),
    band: base.band,
    worstInches,
    worstJoules,
    resistance,
    subSevereCount,
    ratio,
    reasons,
    hasEstimate: base.hasEstimate || resistance.typeAssumed,
  };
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
