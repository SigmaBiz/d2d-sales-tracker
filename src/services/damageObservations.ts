/**
 * Damage observations — the dataset that turns the susceptibility INDEX into a
 * real PROBABILITY, eventually.
 *
 * Physics can rank roofs. It cannot tell you that 72 out of 100 roofs like this
 * one are actually damaged — only inspections can. Every inspection recorded
 * here is one row of that evidence.
 *
 * Two design points that matter for the eventual fit:
 *
 * 1. NEGATIVES ARE RECORDED TOO. A `no_damage` label is as valuable as a found
 *    claim. A dataset of only damaged roofs can only learn "damage is likely",
 *    which is useless — the model would never say no.
 *
 * 2. FEATURES ARE SNAPSHOTTED at observation time, not recomputed later. If the
 *    model's coefficients change, history must not silently change with them,
 *    or the calibration set becomes circular and the fit meaningless.
 */

import { supabase } from './supabaseClient';
import { SupabaseService } from './supabaseService';
import { Susceptibility } from '../utils/damageScore';
import { ShingleType } from '../utils/roofResistance';

export interface ObservationInput {
  knockId: string;
  susceptibility: Susceptibility;
  shingleType: ShingleType;
  roofAgeYears: number | null;
  roofAgeIsEstimate: boolean;
  /** The outcome: was damage actually found? */
  damageFound: boolean;
  notes?: string;
}

export class DamageObservations {
  /**
   * Record one inspection. Best-effort by design — this is research data, and
   * failing to log it must never block the field workflow or lose the knock.
   */
  static async record(input: ObservationInput): Promise<{ ok: boolean; error?: string }> {
    try {
      const s = input.susceptibility;
      const { error } = await supabase.from('damage_observations').insert({
        knock_id: input.knockId,
        user_id: SupabaseService.getUserId() ?? undefined,
        team_id: SupabaseService.getTeamId() ?? undefined,
        roof_age_years: input.roofAgeYears,
        roof_age_is_estimate: input.roofAgeIsEstimate,
        shingle_type: input.shingleType,
        worst_hail_inches: s.worstInches,
        worst_hail_joules: s.worstJoules,
        sub_severe_count: s.subSevereCount,
        modelled_index: s.index,
        modelled_band: s.band,
        damage_found: input.damageFound,
        notes: input.notes,
      });
      if (error) {
        console.warn('[DamageObs] insert failed:', error.message);
        return { ok: false, error: error.message };
      }
      return { ok: true };
    } catch (err: any) {
      console.warn('[DamageObs] insert threw:', err?.message);
      return { ok: false, error: err?.message };
    }
  }

  /**
   * Progress toward being able to show a real probability.
   * Reports BOTH classes — a lopsided set cannot calibrate however large it is.
   */
  static async calibrationProgress(): Promise<{
    total: number; damaged: number; undamaged: number; ready: boolean;
  }> {
    const { data, error } = await supabase
      .from('damage_observations')
      .select('damage_found');
    if (error || !data) return { total: 0, damaged: 0, undamaged: 0, ready: false };

    const damaged = data.filter((r: any) => r.damage_found).length;
    const undamaged = data.length - damaged;
    return {
      total: data.length,
      damaged,
      undamaged,
      // ~200 total AND at least 50 of each class before a logistic fit is
      // worth attempting. Fewer, or a lopsided split, produces a confident-
      // looking curve with nothing behind it.
      ready: data.length >= 200 && damaged >= 50 && undamaged >= 50,
    };
  }
}
