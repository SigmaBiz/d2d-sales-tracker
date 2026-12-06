/**
 * Hail impact physics — pure, no I/O.
 *
 * Gives the ENERGY side of the damage model. The resistance side is empirical
 * (see roofResistance.ts), deliberately:
 *
 * ⚠️ UL 2218 energies are NOT interchangeable with hail energies. The Class 4
 * test drops a 2" STEEL ball 20 ft, delivering ~32.2 J, while a 1.75" hailstone
 * at terminal velocity — the size that test is conventionally said to represent
 * — delivers ~15.8 J. Both figures are computed by this file's own formulas.
 * Steel does not deform; ice shatters and sheds energy into fragmentation. So
 * we use physics for the impact and published damage-onset DIAMETERS for the
 * resistance, rather than equating the two energies (which would make the model
 * quietly under-predict damage).
 *
 * Validated against published values: 1" → 48 mph / 7.3 g; 2" → 68 mph / 58 g.
 */

const G = 9.81;              // m/s²
const RHO_AIR = 1.225;       // kg/m³ at sea level
/** Hail is porous/rimed, lighter than solid ice (917). 850 is the usual value. */
const RHO_HAIL = 850;        // kg/m³
/** Sphere drag in the relevant Reynolds regime. The dominant uncertainty here. */
const DRAG_COEFF = 0.5;
const IN_TO_M = 0.0254;

/** Terminal velocity (m/s) from the drag/gravity balance. ∝ √diameter. */
export function terminalVelocityMs(diameterInches: number): number {
  if (diameterInches <= 0) return 0;
  const d = diameterInches * IN_TO_M;
  return Math.sqrt((4 * G * RHO_HAIL * d) / (3 * DRAG_COEFF * RHO_AIR));
}

export function terminalVelocityMph(diameterInches: number): number {
  return terminalVelocityMs(diameterInches) * 2.23694;
}

/** Mass (kg) of a spherical hailstone. ∝ diameter³. */
export function hailMassKg(diameterInches: number): number {
  if (diameterInches <= 0) return 0;
  const d = diameterInches * IN_TO_M;
  return RHO_HAIL * Math.PI * d ** 3 / 6;
}

export function hailMassGrams(diameterInches: number): number {
  return hailMassKg(diameterInches) * 1000;
}

/**
 * Impact kinetic energy (joules) at terminal velocity.
 *
 * Scales as diameter⁴ — mass ∝ D³, v² ∝ D. This is why hail size matters so
 * disproportionately: a 2" stone carries ~16× the energy of a 1" stone, not 2×.
 * It is also why a cumulative count of small impacts is a separate mechanism
 * (granule loss) rather than simply "more energy".
 */
export function impactEnergyJoules(diameterInches: number): number {
  if (diameterInches <= 0) return 0;
  const v = terminalVelocityMs(diameterInches);
  return 0.5 * hailMassKg(diameterInches) * v * v;
}

/** Inverse: the hail diameter that would deliver this energy. Used to express
 *  a modelled resistance back in inches, which is how roofers actually talk. */
export function diameterForEnergy(joules: number): number {
  if (joules <= 0) return 0;
  // KE = k·D⁴ ⇒ D = (KE/k)^(1/4), with k from a unit-diameter evaluation.
  const k = impactEnergyJoules(1);
  return Math.pow(joules / k, 0.25);
}

/** Compact "2.75″ · 41 J · 76 mph" for showing the model's workings. */
export function describeImpact(diameterInches: number): string {
  return `${diameterInches.toFixed(2)}" · ${impactEnergyJoules(diameterInches).toFixed(0)} J · ${terminalVelocityMph(diameterInches).toFixed(0)} mph`;
}
