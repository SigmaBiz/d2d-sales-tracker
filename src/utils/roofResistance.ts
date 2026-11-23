/**
 * Roof impact resistance — pure, no I/O.
 *
 * The RESISTANCE side of the damage model. Deliberately empirical rather than
 * derived: shingle failure under hail is a messy composite problem (mat
 * tearing, granule embedment, substrate support, temperature), so published
 * damage-ONSET DIAMETERS are a far better anchor than a first-principles
 * strength calculation would be. Those diameters are converted to joules with
 * the same physics used for the impact, so the comparison is like-for-like.
 *
 * Degradation follows IBHS / Frontiers in Materials (2025):
 *  - weathered shingles that had taken SUB-SEVERE impacts were ~10× more
 *    susceptible to later severe hail;
 *  - average performance degradation ~47% vs new;
 *  - granule loss is the critical mode — it exposes asphalt to UV, which
 *    embrittles it, which compounds. Cumulative small-hail granule loss
 *    exceeded that of a single 2" impact.
 * That last point is why prior sub-severe exposure is modelled separately from
 * peak hail: it is a different mechanism, not simply "more energy".
 *
 * ⚠️ These coefficients are PLAUSIBLE, NOT CALIBRATED. They encode published
 * direction and rough magnitude. The output is a susceptibility INDEX, never a
 * probability — see damageScore.ts and the calibration plan in STATE.md.
 */

import { impactEnergyJoules } from './hailPhysics';

export type ShingleType = '3tab' | 'architectural' | 'class4' | 'unknown';

export const SHINGLE_LABEL: Record<ShingleType, string> = {
  '3tab': '3-Tab',
  architectural: 'Architectural',
  class4: 'Class 4 (impact-resistant)',
  unknown: 'Unknown',
};

/**
 * Hail diameter (inches) at which functional damage begins on a NEW roof of
 * each type. ~1–1.25" is the commonly cited onset for asphalt composition;
 * Class 4 is rated against the 2" steel-ball test and resists appreciably more
 * real hail (though 2.5"+ can still damage it).
 *
 * `unknown` assumes architectural — the most common modern install — and the
 * assumption is surfaced to the user rather than hidden.
 */
const ONSET_DIAMETER_IN: Record<ShingleType, number> = {
  '3tab': 1.15,
  architectural: 1.50,
  class4: 2.00,
  unknown: 1.50,
};

/** Typical asphalt shingle service life, for the age ramp. */
export const SERVICE_LIFE_YEARS = 20;

/** Residual fraction at end of service life (IBHS ~47% degradation ⇒ ~0.55). */
const AGE_FLOOR = 0.55;

/** Sub-severe band: big enough to strip granules, small enough to rarely be
 *  claimed at the time — exactly the exposure that sets a roof up to fail. */
export const SUB_SEVERE_MIN_IN = 0.75;
export const SUB_SEVERE_MAX_IN = 1.25;

/** Per-event degradation from prior sub-severe impacts, and its floor. */
const PER_IMPACT_PENALTY = 0.07;
const IMPACT_FLOOR = 0.60;

export interface ResistanceInput {
  shingleType: ShingleType;
  /** Years. null = unknown; treated as mid-life rather than new. */
  roofAgeYears: number | null;
  /** Prior impacts in the sub-severe band at this address. */
  subSevereCount: number;
}

export interface ResistanceResult {
  /** Residual resistance in joules — directly comparable to impact energy. */
  joules: number;
  /** Same thing as a hail diameter, which is how roofers talk. */
  equivalentInches: number;
  baseJoules: number;
  ageFactor: number;
  impactFactor: number;
  /** True when shingle type was assumed rather than known. */
  typeAssumed: boolean;
}

/**
 * Linear decline from new to AGE_FLOOR across the service life, flat after.
 * Linear, not exponential: the published data supports direction and rough
 * magnitude, not a specific curve shape — a fancier curve would imply
 * precision the evidence does not carry.
 */
export function ageFactor(roofAgeYears: number | null): number {
  // Unknown age ⇒ assume mid-life. Assuming NEW would flatter every unknown
  // roof and systematically under-predict damage on the oldest housing stock.
  const age = roofAgeYears === null ? SERVICE_LIFE_YEARS / 2 : Math.max(0, roofAgeYears);
  const t = Math.min(age / SERVICE_LIFE_YEARS, 1);
  return 1 - (1 - AGE_FLOOR) * t;
}

/** Each prior sub-severe impact degrades further, bounded. */
export function impactFactor(subSevereCount: number): number {
  const n = Math.max(0, subSevereCount);
  return Math.max(IMPACT_FLOOR, 1 - PER_IMPACT_PENALTY * n);
}

export function residualResistance(input: ResistanceInput): ResistanceResult {
  const baseJoules = impactEnergyJoules(ONSET_DIAMETER_IN[input.shingleType]);
  const af = ageFactor(input.roofAgeYears);
  const inf = impactFactor(input.subSevereCount);
  const joules = baseJoules * af * inf;

  // Express back as a diameter. KE ∝ D⁴ ⇒ D ∝ KE^(1/4).
  const onset = ONSET_DIAMETER_IN[input.shingleType];
  const equivalentInches = onset * Math.pow(af * inf, 0.25);

  return {
    joules,
    equivalentInches,
    baseJoules,
    ageFactor: af,
    impactFactor: inf,
    typeAssumed: input.shingleType === 'unknown',
  };
}

/** Count storms in the sub-severe band — the granule-loss mechanism. */
export function countSubSevere(sizesInches: number[]): number {
  return sizesInches.filter(s => s >= SUB_SEVERE_MIN_IN && s <= SUB_SEVERE_MAX_IN).length;
}
