/**
 * Roof takeoff — on-demand roof measurements for one door.
 *
 *   GET  ?knock_id=…              → latest takeoff for the door, or { takeoff: null }. Never spends.
 *   POST { knock_id, force? }     → order one. Returns the stored result unless `force`.
 *   (Authorization: Bearer <supabase jwt> on both)
 *
 * Each order costs ~10¢ in Google Solar calls, so it only ever runs on an explicit
 * POST, is capped at DAILY_CAP orders per team per rolling 24 h, and is recorded in
 * roof_takeoffs (one row per order: running → ok | no_building | error).
 *
 * The engine is the vendored bundle of ~/dev/roof-takeoff (api/_lib/roof-takeoff,
 * regenerated with `npm run vendor` there — do not edit it here). The Google key
 * (GOOGLE_SOLAR_API_KEY) stays server-side.
 *
 * Writes use the service-role client; the same-team guard is enforced here.
 * Limits (60 s, 1 GB) live in vercel.json.
 */

import type { VercelRequest, VercelResponse } from '@vercel/node';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getServiceClient, getAuthedActor, ActorContext } from '../_lib/auth';
import { takeoff, ENGINE_VERSION } from '../_lib/roof-takeoff';

const DAILY_CAP = 50;               // orders per team (or per solo user) per rolling 24 h ≈ $5
const STALE_RUNNING_MS = 2 * 60_000; // function hard limit is 60 s; a `running` row older than this died
const ENGINE_BUDGET_MS = 15_000;     // fit budget; network fetches come on top

const COLUMNS = 'id, knock_id, status, grade, squares, pitch, result, error, engine_version, imagery_date, created_at, finished_at';

type Row = { id: string; status: string; created_at: string; [k: string]: unknown };

/** A `running` row past the hard limit is reported as the failure it is. */
function present(row: Row | null): Row | null {
  if (!row) return null;
  if (row.status === 'running' && Date.now() - new Date(row.created_at).getTime() > STALE_RUNNING_MS) {
    return { ...row, status: 'error', error: 'The measurement did not finish. Try again.' };
  }
  return row;
}

async function latest(supabase: SupabaseClient, knockId: string): Promise<Row | null> {
  const { data, error } = await supabase
    .from('roof_takeoffs').select(COLUMNS)
    .eq('knock_id', knockId)
    .order('created_at', { ascending: false })
    .limit(1).maybeSingle();
  if (error) throw error;
  return (data as Row | null) ?? null;
}

type KnockRow = { id: string; user_id: string | null; team_id: string | null; address: string | null; latitude: number; longitude: number };

async function loadKnock(supabase: SupabaseClient, knockId: string, actor: ActorContext): Promise<{ knock: KnockRow } | { status: number; error: string }> {
  const { data: knock, error } = await supabase
    .from('knocks').select('id, user_id, team_id, address, latitude, longitude')
    .eq('id', knockId).maybeSingle();
  if (error) return { status: 500, error: 'Failed to load door' };
  if (!knock) return { status: 404, error: 'Door not found — sync it first' };
  const sameTeam = knock.team_id && actor.teamId && knock.team_id === actor.teamId;
  if (knock.user_id !== actor.userId && !sameTeam) return { status: 403, error: 'Door belongs to another team' };
  return { knock: knock as KnockRow };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const supabase = getServiceClient();
  const actor = await getAuthedActor(req, supabase);
  if (!actor) return res.status(401).json({ error: 'Unauthorized' });

  const body = (req.method === 'POST' ? req.body : req.query) as { knock_id?: string; force?: boolean };
  const knockId = typeof body?.knock_id === 'string' ? body.knock_id : undefined;
  if (!knockId) return res.status(400).json({ error: 'Missing knock_id' });

  const loaded = await loadKnock(supabase, knockId, actor);
  if ('error' in loaded) return res.status(loaded.status).json({ error: loaded.error });
  const { knock } = loaded;

  let prev: Row | null;
  try { prev = present(await latest(supabase, knockId)); }
  catch (e) { console.error('[RoofTakeoff] load error:', e); return res.status(500).json({ error: 'Failed to load takeoff' }); }

  if (req.method === 'GET') return res.status(200).json({ takeoff: prev });

  // ── POST: order ──────────────────────────────────────────────────────────────
  if (prev?.status === 'running') return res.status(202).json({ takeoff: prev }); // one at a time per door
  if (prev && !body.force && (prev.status === 'ok' || prev.status === 'no_building')) {
    return res.status(200).json({ takeoff: prev, cached: true });
  }

  const apiKey = process.env.GOOGLE_SOLAR_API_KEY;
  if (!apiKey) return res.status(503).json({ error: 'Roof takeoffs are not configured on the server yet' });

  // Daily cap: the whole team shares it; a rep with no team has their own.
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  let capQ = supabase.from('roof_takeoffs').select('id', { count: 'exact', head: true }).gte('created_at', since);
  capQ = actor.teamId ? capQ.eq('team_id', actor.teamId) : capQ.eq('user_id', actor.userId);
  const { count, error: capErr } = await capQ;
  if (capErr) { console.error('[RoofTakeoff] cap error:', capErr); return res.status(500).json({ error: 'Failed to check the daily limit' }); }
  if ((count ?? 0) >= DAILY_CAP) {
    return res.status(429).json({ error: `Daily limit reached (${DAILY_CAP} roof takeoffs in 24 h). Try again later.` });
  }

  const { data: row, error: insErr } = await supabase
    .from('roof_takeoffs')
    .insert({ knock_id: knockId, user_id: actor.userId, team_id: knock.team_id ?? actor.teamId, status: 'running', engine_version: ENGINE_VERSION })
    .select('id').single();
  if (insErr || !row) { console.error('[RoofTakeoff] insert error:', insErr); return res.status(500).json({ error: 'Failed to start the takeoff' }); }

  let update: Record<string, unknown>;
  try {
    const r = await takeoff(
      { address: knock.address || undefined, lat: knock.latitude, lng: knock.longitude, knockId },
      { apiKey },
      { maxMs: ENGINE_BUDGET_MS },
    );
    update = {
      status: 'ok', grade: r.confidence.grade, squares: r.totals.squares, pitch: r.totals.pitch,
      result: r, engine_version: r.engineVersion, imagery_date: r.solar.imageryDate || null,
    };
  } catch (e: any) {
    if (e?.code === 'NO_BUILDING') {
      update = { status: 'no_building', error: 'Google has no roof data at this address.' };
    } else {
      console.error('[RoofTakeoff] engine error:', e);
      const msg = e?.code === 'GEOCODE_ZERO' ? 'Could not find this address.' : `Measurement failed: ${e?.message ?? e}`;
      update = { status: 'error', error: msg };
    }
  }

  const { data: done, error: updErr } = await supabase
    .from('roof_takeoffs')
    .update({ ...update, finished_at: new Date().toISOString() })
    .eq('id', row.id).select(COLUMNS).single();
  if (updErr || !done) { console.error('[RoofTakeoff] update error:', updErr); return res.status(500).json({ error: 'Measured, but failed to save the result' }); }

  return res.status(200).json({ takeoff: done });
}
