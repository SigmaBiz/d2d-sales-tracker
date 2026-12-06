/**
 * Supabase Service — Primary data layer for canvassing knocks.
 *
 * Architecture:
 * - Supabase is the source of truth for all knock data.
 * - AsyncStorage is used as an offline queue only — knocks saved while offline
 *   are synced to Supabase when connectivity is restored.
 * - Anonymous auth is used on first launch and persists via AsyncStorage session.
 */

import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { supabase, SupabaseKnock, SupabaseKnockHistory, SupabaseContact } from './supabaseClient';
import { Knock, KnockContact, KnockOutcome, AppNotification, RoofTakeoff } from '../types';
import {
  newKnockId, mergeKnocks, removeSynced, reviveKnocks, capCache,
  QueuedKnock, normalizeQueue,
} from '../utils/localKnocks';

const OFFLINE_QUEUE_KEY = '@knock_offline_queue';
const KNOCKS_CACHE_KEY = '@knocks_cache';
const REKNOCK_QUEUE_KEY = '@reknock_queue';
const PENDING_EDITS_KEY = '@pending_edits';

/**
 * Edits to an EXISTING knock that could not reach the server.
 *
 * Separate from the new-knock queue because these are targeted field updates,
 * not whole rows. Re-upserting the entire knock would be simpler but would
 * clobber server-side state the device may not know about (lifecycle status,
 * attempt_count changed on another device) — this codebase has been bitten by
 * that shape of bug before, so the edits stay surgical.
 *
 * Replayed in recorded order so label→contact→property on one door lands the
 * way the user entered it.
 */
type PendingEdit =
  | { kind: 'label'; knockId: string; previousLabel: string; newLabel: string;
      notes?: string; at: string }
  | { kind: 'contact'; knockId: string;
      data: { name?: string; phone?: string; email?: string; insurance_carrier?: string };
      at: string }
  | { kind: 'property'; knockId: string;
      data: { year_built?: number; sqft?: number; roof_replaced_year?: number; shingle_type?: string };
      at: string };
const TEAM_ID_KEY = '@team_id';
const TEAM_SETUP_DONE_KEY = '@team_setup_done';
const MAX_HISTORY_PER_KNOCK = 10;
const API_BASE = 'https://d2d-sales-tracker-tau.vercel.app';

export interface TeamInfo {
  id: string;
  name: string;
  invite_code: string;
  role: 'owner' | 'member';
  member_count?: number;
}

export class SupabaseService {
  private static userId: string | null = null;
  private static teamId: string | null = null;
  private static role: 'owner' | 'member' | null = null;
  private static defaultDateOfLoss: string | null = null; // YYYY-MM-DD, team's active campaign
  private static dailyDoorGoal: number | null = null;     // team daily door goal (analytics)

  // ── Auth ────────────────────────────────────────────────────────────────────

  static async initialize(): Promise<boolean> {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (session?.user) {
        this.userId = session.user.id;
        this.teamId = await AsyncStorage.getItem(TEAM_ID_KEY);
        this.getTeamDefaultDateOfLoss().catch(() => {}); // warm the cache (non-blocking)
        return true;
      }
      return false; // No session — user must sign in via AuthScreen
    } catch (err) {
      console.error('[Supabase] Init error:', err);
      return false;
    }
  }

  static async isTeamSetupDone(): Promise<boolean> {
    const val = await AsyncStorage.getItem(TEAM_SETUP_DONE_KEY);
    return val === 'true';
  }

  static async markTeamSetupDone(): Promise<void> {
    await AsyncStorage.setItem(TEAM_SETUP_DONE_KEY, 'true');
  }

  // ── Team ────────────────────────────────────────────────────────────────────

  static async createTeam(name: string): Promise<{ success: boolean; invite_code?: string; error?: string }> {
    if (!this.userId) return { success: false, error: 'Not authenticated' };

    // Guard: if the user already belongs to a team, reuse it instead of creating
    // another. Prevents the duplicate-team mess (one account owning many teams).
    const existing = await this.getMyTeam();
    if (existing) {
      this.teamId = existing.id;
      this.role = existing.role;
      await AsyncStorage.setItem(TEAM_ID_KEY, existing.id);
      await this.markTeamSetupDone();
      return { success: true, invite_code: existing.invite_code };
    }

    // Generate a 6-char invite code (no confusing chars)
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let invite_code = '';
    for (let i = 0; i < 6; i++) {
      invite_code += chars[Math.floor(Math.random() * chars.length)];
    }

    const { data: team, error: teamErr } = await supabase
      .from('teams')
      .insert({ owner_id: this.userId, name, invite_code })
      .select()
      .single();

    if (teamErr) return { success: false, error: teamErr.message };

    await supabase.from('team_members').insert({
      team_id: team.id,
      user_id: this.userId,
      role: 'owner',
    });

    this.teamId = team.id;
    this.role = 'owner';
    await AsyncStorage.setItem(TEAM_ID_KEY, team.id);
    await this.markTeamSetupDone();

    return { success: true, invite_code };
  }

  static async joinTeam(inviteCode: string): Promise<{ success: boolean; error?: string }> {
    if (!this.userId) return { success: false, error: 'Not authenticated' };

    // The teams table is RLS-locked, so a non-member can't resolve the invite code
    // client-side. Go through the server endpoint, which does the lookup + insert
    // with the service role (authenticated by our JWT).
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) return { success: false, error: 'Not authenticated' };

      const res = await fetch(`${API_BASE}/api/teams/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ inviteCode: inviteCode.toUpperCase().trim() }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.success) {
        return { success: false, error: body.error ?? `HTTP ${res.status}` };
      }

      this.teamId = body.team.id;
      this.role = 'member';
      await AsyncStorage.setItem(TEAM_ID_KEY, body.team.id);
      await this.markTeamSetupDone();
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message ?? 'Network error' };
    }
  }

  static async getMyTeam(): Promise<TeamInfo | null> {
    if (!this.userId) return null;

    // A user may have >1 team_members row (e.g. owns several teams). maybeSingle()
    // ERRORS on multiple rows and returns null — which would wrongly show "Solo mode"
    // and drop the owner to setter labs. Take the earliest-joined team deterministically.
    const { data: rows } = await supabase
      .from('team_members')
      .select('role, teams(id, name, invite_code)')
      .eq('user_id', this.userId)
      .order('joined_at', { ascending: true })
      .limit(1);

    const data = rows?.[0];
    if (!data || !data.teams) return null;

    const team = data.teams as any;

    // Get member count (only available to owner)
    let member_count: number | undefined;
    if (data.role === 'owner') {
      const { count } = await supabase
        .from('team_members')
        .select('*', { count: 'exact', head: true })
        .eq('team_id', team.id);
      member_count = count ?? undefined;
    }

    return {
      id: team.id,
      name: team.name,
      invite_code: team.invite_code,
      role: data.role as 'owner' | 'member',
      member_count,
    };
  }

  static async leaveTeam(): Promise<void> {
    if (!this.userId || !this.teamId) return;

    await supabase
      .from('team_members')
      .delete()
      .eq('team_id', this.teamId)
      .eq('user_id', this.userId);

    this.teamId = null;
    this.role = null;
    await AsyncStorage.removeItem(TEAM_ID_KEY);
    // Clear the setup flag so a member who left is re-prompted to create/join next time.
    await AsyncStorage.removeItem(TEAM_SETUP_DONE_KEY);
  }

  static getTeamId(): string | null {
    return this.teamId;
  }

  /**
   * Current user's team role, cached after first lookup.
   * 'owner' = runner/admin, 'member' = setter. Null if not on a team.
   * Pass force=true to refetch (e.g. after creating/joining/leaving a team).
   */
  static async getRole(force = false): Promise<'owner' | 'member' | null> {
    if (this.role !== null && !force) return this.role;
    const team = await this.getMyTeam();
    this.role = team?.role ?? null;
    return this.role;
  }

  static async isOwner(force = false): Promise<boolean> {
    return (await this.getRole(force)) === 'owner';
  }

  // ── Date of loss (active campaign) — F2f-1 ────────────────────────────────
  // The team's current campaign date. New knocks auto-stamp with it; the admin
  // sets it (storm screen / Settings); members inherit it silently.

  /** Team's default date of loss (YYYY-MM-DD), cached. force=true refetches. */
  static async getTeamDefaultDateOfLoss(force = false): Promise<string | null> {
    if (this.defaultDateOfLoss !== null && !force) return this.defaultDateOfLoss;
    if (!this.teamId) return null;
    const { data } = await supabase
      .from('teams')
      .select('default_date_of_loss')
      .eq('id', this.teamId)
      .maybeSingle();
    this.defaultDateOfLoss = (data?.default_date_of_loss as string) ?? null;
    return this.defaultDateOfLoss;
  }

  /** Synchronous cached read (for stamping knocks without a round-trip). */
  static getCachedDateOfLoss(): string | null {
    return this.defaultDateOfLoss;
  }

  /** Owner sets the team's active campaign date. */
  static async setTeamDefaultDateOfLoss(date: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.teamId) return { ok: false, error: 'No team' };
    const { error } = await supabase
      .from('teams')
      .update({ default_date_of_loss: date })
      .eq('id', this.teamId);
    if (error) return { ok: false, error: error.message };
    this.defaultDateOfLoss = date;
    return { ok: true };
  }

  // ── Daily door goal (analytics v1) ────────────────────────────────────────

  /**
   * Team's daily door goal, cached. Defaults to 75 on any error or missing
   * value — tolerates the column not existing yet (pre-migration) and solo
   * users with no team.
   */
  static async getTeamDailyDoorGoal(force = false): Promise<number> {
    if (this.dailyDoorGoal !== null && !force) return this.dailyDoorGoal;
    if (!this.teamId) return 75;
    try {
      const { data, error } = await supabase
        .from('teams')
        .select('daily_door_goal')
        .eq('id', this.teamId)
        .maybeSingle();
      if (error) {
        console.warn('[Supabase] getTeamDailyDoorGoal:', error.message);
        return 75;
      }
      this.dailyDoorGoal = (data?.daily_door_goal as number) ?? 75;
      return this.dailyDoorGoal;
    } catch {
      return 75;
    }
  }

  /** Owner sets the team's daily door goal (clamped 1–500). */
  static async setTeamDailyDoorGoal(goal: number): Promise<{ ok: boolean; error?: string }> {
    if (!this.teamId) return { ok: false, error: 'No team' };
    const clamped = Math.max(1, Math.min(500, Math.round(goal)));
    const { error } = await supabase
      .from('teams')
      .update({ daily_door_goal: clamped })
      .eq('id', this.teamId);
    if (error) return { ok: false, error: error.message };
    this.dailyDoorGoal = clamped;
    return { ok: true };
  }

  static async signIn(email: string, password: string): Promise<{ success: boolean; error?: string }> {
    try {
      const { data, error } = await supabase.auth.signInWithPassword({ email, password });
      if (error) return { success: false, error: error.message };
      if (data.user) {
        this.userId = data.user.id;
        this.teamId = await AsyncStorage.getItem(TEAM_ID_KEY);
        this.role = null; // clear any stale cached role; getRole() refetches for this user
        return { success: true };
      }
      return { success: false, error: 'Sign in failed' };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  static async signUp(email: string, password: string): Promise<{ success: boolean; error?: string }> {
    try {
      const { data, error } = await supabase.auth.signUp({ email, password });
      if (error) return { success: false, error: error.message };
      if (data.user) {
        this.userId = data.user.id;
        this.teamId = null; // New user has no team yet
        this.role = null;   // clear any stale cached role
        return { success: true };
      }
      return { success: false, error: 'Sign up failed' };
    } catch (err: any) {
      return { success: false, error: err.message };
    }
  }

  static async signOut(): Promise<void> {
    await supabase.auth.signOut();
    this.userId = null;
    this.role = null;
    // Full teardown — otherwise the next login on this device inherits the prior
    // account's team (stale @team_id) and skips Team Setup (@team_setup_done left true).
    this.teamId = null;
    this.defaultDateOfLoss = null;
    this.dailyDoorGoal = null;
    await AsyncStorage.removeItem(TEAM_ID_KEY);
    await AsyncStorage.removeItem(TEAM_SETUP_DONE_KEY);
  }

  static getUserId(): string | null {
    return this.userId;
  }

  // ── Lead lifecycle (F2b) ──────────────────────────────────────────────────

  /** Owner-only: trigger server-side processing of a storm date (GitHub Actions pipeline). */
  static async processStorm(
    date: string
  ): Promise<{ ok: boolean; skipWait?: boolean; error?: string }> {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) return { ok: false, error: 'Not authenticated' };

      const res = await fetch(`${API_BASE}/api/storms/process`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ date }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, error: body.error ?? `HTTP ${res.status}` };
      return { ok: true, skipWait: body.skipWait };
    } catch (err) {
      console.error('[Supabase] processStorm:', err);
      return { ok: false, error: 'Network error' };
    }
  }

  /**
   * Perform a lifecycle transition via the server endpoint (the only writer of
   * lifecycle state). Sends the user's JWT so the server can verify identity +
   * role before recording the event. Returns the new status on success.
   */
  static async transitionLead(
    knockId: string,
    action: string,
    opts?: { note?: string; appointmentAt?: string }
  ): Promise<{ ok: boolean; status?: string; label?: string; error?: string }> {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) return { ok: false, error: 'Not authenticated' };

      const res = await fetch(`${API_BASE}/api/leads/transition`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          knockId, action,
          note: opts?.note,
          appointmentAt: opts?.appointmentAt,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, error: body.error ?? `HTTP ${res.status}` };
      return { ok: true, status: body.status, label: body.label };
    } catch (err: any) {
      return { ok: false, error: err?.message ?? 'Network error' };
    }
  }

  /**
   * Active leads = knocks currently in a lifecycle (status set, not terminal).
   * Terminal statuses (signed / arch_hard / retarget) are excluded so the Log
   * shows only leads that still need action. RLS scopes visibility: a member sees
   * their own; an owner sees the team's.
   */
  static async getActiveLeads(): Promise<Knock[]> {
    if (!this.userId) return [];
    const { data, error } = await supabase
      .from('knocks')
      .select('*')
      .not('status', 'is', null)
      .not('status', 'in', '(signed,arch_hard,retarget)')
      .order('knocked_at', { ascending: false })
      .limit(500);
    if (error) {
      console.error('[Supabase] getActiveLeads error:', error);
      return [];
    }
    return data.map(this.rowToKnock);
  }

  /**
   * The Revisit queue — doors labelled `revisit` (knocked, didn't open, roof
   * worth a second trip), best-rated first. Unrated ones sort LAST rather than
   * dropping out: an un-scored revisit door is still a door to go back to.
   */
  static async getRevisitDoors(): Promise<Knock[]> {
    if (!this.userId) return [];
    const { data, error } = await supabase
      .from('knocks')
      .select('*')
      .eq('label', 'revisit')
      .order('rating', { ascending: false, nullsFirst: false })
      .order('knocked_at', { ascending: false })
      .limit(500);
    if (error) {
      console.error('[Supabase] getRevisitDoors error:', error);
      return [];
    }
    return data.map(this.rowToKnock);
  }

  /** Set/clear a door's star rating (0–5, half steps). null clears it. */
  static async setKnockRating(
    knockId: string,
    rating: number | null
  ): Promise<{ ok: boolean; error?: string }> {
    // Round to the nearest half so a stray value can't trip knocks_rating_chk.
    const clean = rating === null
      ? null
      : Math.max(0, Math.min(5, Math.round(rating * 2) / 2));
    const { error } = await supabase
      .from('knocks')
      .update({ rating: clean })
      .eq('id', knockId);
    if (error) {
      console.error('[Supabase] setKnockRating error:', error);
      return { ok: false, error: error.message };
    }
    return { ok: true };
  }

  /**
   * Open appointment slots from the owner's Google Calendar.
   * NEVER throws: a calendar failure must degrade to the manual time picker,
   * not block booking while a homeowner is standing there.
   */
  static async getCalendarSlots(
    days = 7
  ): Promise<{ configured: boolean; busy: Array<{ start: string; end: string }> }> {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) return { configured: false, busy: [] };

      // Only `busy` is requested of the server — building the local 8am-6pm grid
      // server-side produced UTC-local times (2am-11am for US-Central). Busy
      // intervals are absolute instants and carry no timezone assumption.
      const res = await fetch(`${API_BASE}/api/calendar/slots?days=${days}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return { configured: false, busy: [] };
      const body = await res.json();
      return { configured: Boolean(body.configured), busy: body.busy ?? [] };
    } catch {
      return { configured: false, busy: [] };
    }
  }

  /**
   * Create the calendar event + send the homeowner their invite.
   * Best-effort: the lifecycle transition already recorded the appointment, so a
   * calendar failure is reported but never unwinds the booking.
   */
  static async bookCalendarEvent(args: {
    knockId: string; startISO: string; endISO: string;
    attendeeEmail?: string; address?: string; contactName?: string; notes?: string;
  }): Promise<{ ok: boolean; htmlLink?: string; error?: string }> {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) return { ok: false, error: 'Not authenticated' };

      const res = await fetch(`${API_BASE}/api/calendar/book`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(args),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, error: body.error ?? `HTTP ${res.status}` };
      return { ok: true, htmlLink: body.htmlLink };
    } catch (err: any) {
      return { ok: false, error: err?.message ?? 'Network error' };
    }
  }

  // ── Roof takeoff (on demand; each order costs ~10¢ server-side) ──────────────

  private static roofCacheKey(knockId: string) { return `@roof_takeoff_${knockId}`; }

  /** Last takeoff seen for this door on this phone — readable with no signal. */
  static async getCachedRoofTakeoff(knockId: string): Promise<RoofTakeoff | null> {
    try {
      const raw = await AsyncStorage.getItem(this.roofCacheKey(knockId));
      return raw ? (JSON.parse(raw) as RoofTakeoff) : null;
    } catch { return null; }
  }

  private static async cacheRoofTakeoff(knockId: string, t: RoofTakeoff | null) {
    try {
      // a `running` row is transient: keep showing the last finished one offline
      if (t && t.status !== 'running') await AsyncStorage.setItem(this.roofCacheKey(knockId), JSON.stringify(t));
    } catch { /* cache is best-effort */ }
  }

  private static async roofCall(
    method: 'GET' | 'POST', knockId: string, force: boolean, timeoutMs: number
  ): Promise<{ ok: boolean; takeoff?: RoofTakeoff | null; error?: string }> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const token = session?.access_token;
      if (!token) return { ok: false, error: 'Not authenticated' };
      const url = method === 'GET'
        ? `${API_BASE}/api/roof/takeoff?knock_id=${encodeURIComponent(knockId)}`
        : `${API_BASE}/api/roof/takeoff`;
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: method === 'POST' ? JSON.stringify({ knock_id: knockId, force }) : undefined,
        signal: ctrl.signal,
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok && res.status !== 202) return { ok: false, error: body.error ?? `HTTP ${res.status}` };
      const takeoff = (body.takeoff ?? null) as RoofTakeoff | null;
      await this.cacheRoofTakeoff(knockId, takeoff);
      return { ok: true, takeoff };
    } catch (err: any) {
      // An aborted ORDER keeps running on the server; the card polls GET to pick it up.
      if (err?.name === 'AbortError') return { ok: false, error: 'timeout' };
      return { ok: false, error: err?.message ?? 'Network error' };
    } finally {
      clearTimeout(timer);
    }
  }

  /** Latest takeoff for a door. Never spends. */
  static getRoofTakeoff(knockId: string) {
    return this.roofCall('GET', knockId, false, 15_000);
  }

  /** Order a takeoff (~10¢). Returns the stored one instead unless `force`. */
  static orderRoofTakeoff(knockId: string, force = false) {
    return this.roofCall('POST', knockId, force, 75_000);
  }

  /**
   * Every relabel in the period — the raw material for trajectory stats.
   * knocks.label is only the CURRENT state, so without these a door that was
   * inspected and later moved to follow_up loses its inspection from the day's
   * numbers entirely.
   */
  static async getLabelTransitions(
    since?: string
  ): Promise<Array<{ knock_id: string; previous_label?: string; new_label: string; changed_at: string }>> {
    if (!this.userId) return [];
    let q = supabase
      .from('knock_history')
      .select('knock_id, previous_label, new_label, changed_at')
      .order('changed_at', { ascending: false })
      .limit(5000);
    if (since) q = q.gte('changed_at', since);

    const { data, error } = await q;
    if (error) {
      console.error('[Supabase] getLabelTransitions error:', error);
      return [];
    }
    return (data ?? []) as Array<{ knock_id: string; previous_label?: string; new_label: string; changed_at: string }>;
  }

  /**
   * Record another knock at an existing door — the tally.
   *
   * Increments attempt_count, stamps last_knocked_at, and appends a
   * knock_history row so the individual attempt timestamps survive for the
   * "what time does this door answer" analysis. `knocked_at` is deliberately
   * untouched: it means FIRST knock, and the date windows, trajectory stats
   * and funnel all key off it.
   *
   * Offline: queued as a pending increment and replayed on reconnect, because
   * re-knocking is a field action and the whole point of the offline work was
   * that field actions never depend on signal.
   */
  static async recordReknock(
    knockId: string,
    currentLabel: KnockOutcome,
  ): Promise<{ ok: boolean; attemptCount?: number; error?: string }> {
    const nowIso = new Date().toISOString();

    try {
      // Read-modify-write. A race would need two devices on the same door in
      // the same second; the cost is one undercounted attempt, which is not
      // worth a transaction here.
      const { data: cur, error: readErr } = await supabase
        .from('knocks')
        .select('attempt_count')
        .eq('id', knockId)
        .maybeSingle();
      if (readErr) throw readErr;
      if (!cur) throw new Error('not_on_server');

      const next = (cur.attempt_count ?? 1) + 1;
      const { error: updErr } = await supabase
        .from('knocks')
        .update({ attempt_count: next, last_knocked_at: nowIso })
        .eq('id', knockId);
      if (updErr) throw updErr;

      // Timestamped trail. same→same label is what marks it as a re-knock
      // rather than a relabel; the UI renders it accordingly.
      await supabase.from('knock_history').insert({
        knock_id: knockId,
        user_id: this.userId ?? undefined,
        previous_label: currentLabel,
        new_label: currentLabel,
        notes: `Knocked again (attempt ${next})`,
      });

      return { ok: true, attemptCount: next };
    } catch (err: any) {
      // Offline or not-yet-synced — queue it.
      await this.queueReknock(knockId, nowIso);
      return { ok: true, error: 'queued' };
    }
  }

  private static async queueReknock(knockId: string, atIso: string): Promise<void> {
    try {
      const raw = await AsyncStorage.getItem(REKNOCK_QUEUE_KEY);
      const q: Array<{ knockId: string; at: string }> = raw ? JSON.parse(raw) : [];
      q.push({ knockId, at: atIso });
      await AsyncStorage.setItem(REKNOCK_QUEUE_KEY, JSON.stringify(q));
    } catch (err: any) {
      console.warn('[Supabase] could not queue re-knock:', err?.message);
    }
  }

  /** Replay queued re-knocks. Called from the same drains as the knock queue. */
  static async syncReknocks(): Promise<number> {
    let queue: Array<{ knockId: string; at: string }> = [];
    try {
      const raw = await AsyncStorage.getItem(REKNOCK_QUEUE_KEY);
      queue = raw ? JSON.parse(raw) : [];
    } catch { return 0; }
    if (!queue.length || !this.userId) return 0;

    const remaining: typeof queue = [];
    let applied = 0;
    for (const item of queue) {
      try {
        const { data: cur, error } = await supabase
          .from('knocks').select('attempt_count').eq('id', item.knockId).maybeSingle();
        if (error || !cur) { remaining.push(item); continue; }
        const { error: updErr } = await supabase
          .from('knocks')
          .update({ attempt_count: (cur.attempt_count ?? 1) + 1, last_knocked_at: item.at })
          .eq('id', item.knockId);
        if (updErr) { remaining.push(item); continue; }
        applied++;
      } catch {
        remaining.push(item);
      }
    }
    await AsyncStorage.setItem(REKNOCK_QUEUE_KEY, JSON.stringify(remaining));
    return applied;
  }

  /** Locally-queued re-knocks for a door, so the UI can show the tally
   *  optimistically before it has synced. */
  static async pendingReknockCount(knockId: string): Promise<number> {
    try {
      const raw = await AsyncStorage.getItem(REKNOCK_QUEUE_KEY);
      const q: Array<{ knockId: string }> = raw ? JSON.parse(raw) : [];
      return q.filter(i => i.knockId === knockId).length;
    } catch { return 0; }
  }

  // ── Offline edits to existing knocks ──────────────────────────────────────

  private static async getPendingEdits(): Promise<PendingEdit[]> {
    try {
      const raw = await AsyncStorage.getItem(PENDING_EDITS_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch { return []; }
  }

  /**
   * Record an edit that couldn't reach the server.
   *
   * If the knock itself is STILL in the new-knock queue (never synced), the
   * edit is folded into that queued row instead. Otherwise sync would insert
   * the door with its old label and then immediately update it — two writes,
   * and a window where the wrong label is live.
   */
  private static async queueEdit(edit: PendingEdit): Promise<void> {
    try {
      const queue = await this.getOfflineQueue();
      const idx = queue.findIndex(e => e.knock.id === edit.knockId);
      if (idx >= 0) {
        const entry = queue[idx];
        if (edit.kind === 'label') {
          entry.knock = { ...entry.knock, label: edit.newLabel as KnockOutcome, notes: edit.notes };
        } else if (edit.kind === 'contact') {
          entry.contact = { ...(entry.contact ?? {}), ...edit.data };
        } else {
          entry.property = { ...(entry.property ?? {}), ...edit.data };
        }
        queue[idx] = entry;
        await AsyncStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
        return;
      }

      const edits = await this.getPendingEdits();
      edits.push(edit);
      await AsyncStorage.setItem(PENDING_EDITS_KEY, JSON.stringify(edits));
    } catch (err: any) {
      console.warn('[Supabase] could not queue edit:', err?.message);
    }
  }

  /** Replay queued edits in order. Failures stay queued for the next drain. */
  static async syncPendingEdits(): Promise<number> {
    if (!this.userId) return 0;
    const edits = await this.getPendingEdits();
    if (!edits.length) return 0;

    const remaining: PendingEdit[] = [];
    let applied = 0;

    for (const edit of edits) {
      try {
        if (edit.kind === 'label') {
          await this.updateKnockLabel(
            edit.knockId, edit.previousLabel as KnockOutcome,
            edit.newLabel as KnockOutcome, edit.notes, { noQueue: true },
          );
        } else if (edit.kind === 'contact') {
          await this.upsertContact(edit.knockId, edit.data, { noQueue: true });
        } else {
          await this.updateKnockProperty(edit.knockId, edit.data, { noQueue: true });
        }
        applied++;
      } catch {
        remaining.push(edit);
      }
    }

    await AsyncStorage.setItem(PENDING_EDITS_KEY, JSON.stringify(remaining));
    return applied;
  }

  /** Queued edits awaiting upload — feeds the pending badge. */
  static async pendingEditCount(): Promise<number> {
    return (await this.getPendingEdits()).length;
  }

  /** Append-only event history for one knock (the per-lead Log). */
  static async getLeadEvents(knockId: string): Promise<Array<{
    action: string; from_status: string | null; to_status: string | null;
    actor_role: string | null; cycle_number: number; note: string | null; created_at: string;
  }>> {
    const { data, error } = await supabase
      .from('lead_events')
      .select('action, from_status, to_status, actor_role, cycle_number, note, created_at')
      .eq('knock_id', knockId)
      .order('created_at', { ascending: false });
    if (error) return [];
    return data as any;
  }

  // ── Notifications feed (F2e) ──────────────────────────────────────────────
  // RLS scopes every read/update to the recipient (user_id = auth.uid()), so the
  // client reads + marks-read directly — no endpoint needed.

  static async getNotifications(limit = 50): Promise<AppNotification[]> {
    if (!this.userId) return [];
    const { data, error } = await supabase
      .from('notifications')
      .select('id, type, urgent, title, body, knock_id, lat, lng, data, read_at, created_at')
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) { console.error('[Supabase] getNotifications:', error); return []; }
    return data as AppNotification[];
  }

  /** Unread count for the bell badge. */
  static async getUnreadCount(): Promise<number> {
    if (!this.userId) return 0;
    const { count, error } = await supabase
      .from('notifications')
      .select('id', { count: 'exact', head: true })
      .is('read_at', null);
    if (error) return 0;
    return count ?? 0;
  }

  /** Whether any UNREAD notification is urgent (drives shake + buzz). */
  static async hasUrgentUnread(): Promise<boolean> {
    if (!this.userId) return false;
    const { count, error } = await supabase
      .from('notifications')
      .select('id', { count: 'exact', head: true })
      .is('read_at', null)
      .eq('urgent', true);
    if (error) return false;
    return (count ?? 0) > 0;
  }

  /** Mark notifications read. Pass ids to mark specific ones, omit to clear all unread. */
  static async markNotificationsRead(ids?: string[]): Promise<void> {
    if (!this.userId) return;
    let q = supabase.from('notifications').update({ read_at: new Date().toISOString() }).is('read_at', null);
    if (ids && ids.length) q = q.in('id', ids);
    const { error } = await q;
    if (error) console.warn('[Supabase] markNotificationsRead:', error.message);
  }

  // ── Knocks — Write ──────────────────────────────────────────────────────────

  /**
   * Save a new knock. If online, writes directly to Supabase.
   * If offline, queues locally and syncs when connection returns.
   */
  /**
   * Save a knock. ALWAYS writes locally first, then syncs in the background.
   *
   * Deliberately does NOT consult NetInfo. The previous version branched on
   * connectivity and the online branch had no fallback — `if (error) throw` —
   * so a door with BAD signal (timeout, one bar, a Supabase hiccup) lost the
   * knock entirely, while a door with NO signal queued correctly. Bad signal is
   * the normal field condition, so that was the common case failing.
   *
   * Returns immediately after the local write: the UI must never wait on the
   * network while someone is standing at a door.
   */
  static async saveKnock(
    knock: Omit<Knock, 'id' | 'syncStatus'>,
    extras?: QueuedKnock['contact'] extends infer C ? {
      contact?: QueuedKnock['contact'];
      property?: QueuedKnock['property'];
    } : never,
  ): Promise<Knock> {
    const local: Knock = {
      ...knock,
      id: newKnockId(),            // client id ⇒ sync is idempotent
      user_id: knock.user_id ?? this.userId ?? undefined,
      date_of_loss: knock.date_of_loss ?? this.defaultDateOfLoss ?? undefined,
      syncStatus: 'pending',
    };

    // Contact + property ride WITH the knock: contacts has an FK to knocks, so
    // writing them separately would fail offline. Sync applies them in order.
    await this.addToOfflineQueue({
      knock: local,
      contact: extras?.contact,
      property: extras?.property,
    });

    // Fire-and-forget. Failure is fine — the knock is already durable locally
    // and every drain trigger will retry it.
    this.syncOfflineQueue().catch(err =>
      console.warn('[Supabase] background sync after save failed:', err?.message)
    );

    return local;
  }

  /** Row shape for an insert/upsert. Single builder so the offline and online
   *  paths can never drift (adding a column to only one is this codebase's
   *  standing trap — it is how an offline-saved rating would vanish). */
  private static toRow(knock: Knock): SupabaseKnock {
    return {
      id: knock.id,
      user_id: knock.user_id ?? this.userId ?? undefined,
      team_id: this.teamId ?? undefined,
      address: knock.address,
      latitude: knock.latitude,
      longitude: knock.longitude,
      label: knock.label,
      notes: knock.notes,
      rating: knock.rating,
      photo_url: knock.photo_url,
      storm_date: knock.storm_date,
      knocked_at: knock.knocked_at instanceof Date
        ? knock.knocked_at.toISOString()
        : knock.knocked_at,
      service_type: knock.service_type,
      status: knock.status,
      cycle_number: knock.cycle_number,
      date_of_loss: knock.date_of_loss,
    };
  }

  /**
   * Update a knock's label. Writes new label to knocks table and appends
   * to knock_history (capped at MAX_HISTORY_PER_KNOCK).
   */
  /**
   * Relabel a door. Offline-safe: a failed write is QUEUED, not thrown, so
   * relabelling works in the field like every other action. `noQueue` is set
   * when replaying from the queue, so a persistent failure can't re-queue
   * itself forever.
   */
  static async updateKnockLabel(
    knockId: string,
    previousLabel: KnockOutcome,
    newLabel: KnockOutcome,
    notes?: string,
    opts?: { noQueue?: boolean },
  ): Promise<void> {
    if (!this.userId) throw new Error('Not authenticated');

    // Update the knock
    const { error: updateError } = await supabase
      .from('knocks')
      .update({ label: newLabel, notes: notes ?? null })
      .eq('id', knockId)
      .eq('user_id', this.userId);

    if (updateError) {
      if (opts?.noQueue) throw updateError;
      await this.queueEdit({
        kind: 'label', knockId, previousLabel, newLabel, notes,
        at: new Date().toISOString(),
      });
      return;   // caller treats this as success — the change IS durable locally
    }

    // Append history entry
    const historyRow: SupabaseKnockHistory = {
      knock_id: knockId,
      user_id: this.userId,
      previous_label: previousLabel,
      new_label: newLabel,
      notes,
    };

    await supabase.from('knock_history').insert(historyRow);

    // Trim history to cap
    await this.trimHistory(knockId);
  }

  // ── Knocks — Read ───────────────────────────────────────────────────────────

  /**
   * Knocks visible to this user (RLS scopes team vs own). Pass `since` for
   * date-bounded analytics queries — the limit rises to 5000 because a
   * month+trend window at goal pace exceeds the default 2000 cap.
   */
  /**
   * Knocks for display: server rows ∪ queued local knocks.
   *
   * Three behaviours the previous server-only version lacked:
   *  - queued knocks appear as pins (otherwise you re-knock a door you just did)
   *  - a failed fetch falls back to the last cached result, so the map still
   *    renders with no signal instead of going blank
   *  - the cache is refreshed on every successful fetch
   */
  static async getKnocks(since?: Date): Promise<Knock[]> {
    if (!this.userId) return [];

    const pending = await this.getPendingKnocks();

    let query = supabase
      .from('knocks')
      .select('*')
      .order('knocked_at', { ascending: false })
      .limit(since ? 5000 : 2000);
    if (since) query = query.gte('knocked_at', since.toISOString());

    const { data, error } = await query;

    if (error) {
      // Offline or server trouble — serve the cache rather than an empty map.
      console.warn('[Supabase] getKnocks failed, using cache:', error.message);
      const cached = await this.getCachedKnocks();
      return this.applyPendingEdits(mergeKnocks(cached, pending));
    }

    const server = data.map(this.rowToKnock);
    await this.setCachedKnocks(server);
    return this.applyPendingEdits(mergeKnocks(server, pending));
  }

  /**
   * Overlay queued edits on top of server data.
   *
   * Without this an offline relabel would appear to work and then REVERT on
   * the next map refresh: the server still holds the old label, and the knock
   * is not a pending NEW knock so mergeKnocks wouldn't cover it. Applied in
   * recorded order so the last edit wins, matching replay order.
   */
  private static async applyPendingEdits(knocks: Knock[]): Promise<Knock[]> {
    const edits = await this.getPendingEdits();
    if (!edits.length) return knocks;

    const byId = new Map(knocks.map(k => [k.id, k]));
    for (const edit of edits) {
      const k = byId.get(edit.knockId);
      if (!k) continue;
      if (edit.kind === 'label') {
        byId.set(edit.knockId, {
          ...k, label: edit.newLabel as KnockOutcome, notes: edit.notes ?? k.notes,
        });
      } else if (edit.kind === 'property') {
        byId.set(edit.knockId, { ...k, ...edit.data } as Knock);
      }
      // 'contact' lives in a separate table and isn't part of the Knock shape.
    }
    return [...byId.values()];
  }

  private static async getCachedKnocks(): Promise<Knock[]> {
    try {
      const raw = await AsyncStorage.getItem(KNOCKS_CACHE_KEY);
      return raw ? reviveKnocks(JSON.parse(raw)) : [];
    } catch {
      return [];
    }
  }

  private static async setCachedKnocks(knocks: Knock[]): Promise<void> {
    try {
      await AsyncStorage.setItem(KNOCKS_CACHE_KEY, JSON.stringify(capCache(knocks)));
    } catch (err: any) {
      // Non-fatal: a full cache must never break the live path.
      console.warn('[Supabase] could not cache knocks:', err?.message);
    }
  }


  static async getKnocksForArea(
    north: number, south: number, east: number, west: number
  ): Promise<Knock[]> {
    if (!this.userId) return [];

    const { data, error } = await supabase
      .from('knocks')
      .select('*')
      .gte('latitude', south)
      .lte('latitude', north)
      .gte('longitude', west)
      .lte('longitude', east)
      .order('knocked_at', { ascending: false });

    if (error) {
      console.error('[Supabase] getKnocksForArea error:', error);
      return [];
    }

    return data.map(this.rowToKnock);
  }

  static async getKnockHistory(knockId: string): Promise<Knock['history']> {
    const { data, error } = await supabase
      .from('knock_history')
      .select('*')
      .eq('knock_id', knockId)
      .order('changed_at', { ascending: true });

    if (error) return [];

    return data.map(h => ({
      previous_label: h.previous_label as KnockOutcome,
      new_label: h.new_label as KnockOutcome,
      changed_at: new Date(h.changed_at),
      notes: h.notes ?? undefined,
    }));
  }

  // ── Contacts ────────────────────────────────────────────────────────────────

  static async saveContact(contact: Omit<KnockContact, 'id'>): Promise<KnockContact> {
    const row: SupabaseContact = {
      knock_id: contact.knock_id,
      name: contact.name,
      phone: contact.phone,
      email: contact.email,
      is_owner: contact.is_owner,
    };

    const { data, error } = await supabase
      .from('contacts')
      .insert(row)
      .select()
      .single();

    if (error) throw error;

    return {
      id: data.id,
      knock_id: data.knock_id,
      name: data.name ?? undefined,
      phone: data.phone ?? undefined,
      email: data.email ?? undefined,
      is_owner: data.is_owner ?? true,
    };
  }

  static async getContactsForKnock(knockId: string): Promise<KnockContact[]> {
    const { data, error } = await supabase
      .from('contacts')
      .select('*')
      .eq('knock_id', knockId);

    if (error) return [];

    return data.map(c => ({
      id: c.id,
      knock_id: c.knock_id,
      name: c.name ?? undefined,
      phone: c.phone ?? undefined,
      email: c.email ?? undefined,
      insurance_carrier: c.insurance_carrier ?? undefined,
      is_owner: c.is_owner ?? true,
    }));
  }

  /**
   * Doors with a callable contact (phone captured) — the follow-up "CRM" list.
   * Two explicit queries instead of a PostgREST implicit join: the contacts→knocks
   * FK was owner-pasted and isn't in the repo's migrations, so we don't lean on it.
   * Excludes terminal doors (signed/arch_hard — mirrored onto label on transition).
   */
  static async getContactedDoors(
    since?: string
  ): Promise<Array<{ knock: Knock; contact: KnockContact }>> {
    if (!this.userId) return [];

    const { data: contacts, error: cErr } = await supabase
      .from('contacts')
      .select('*')
      .not('phone', 'is', null)
      .limit(300); // cap keeps the .in() URL bounded; revisit if the book grows
    if (cErr || !contacts?.length) return [];

    // One contact per knock (upsertContact invariant) — map for the merge below.
    const byKnock = new Map<string, KnockContact>();
    for (const c of contacts) {
      byKnock.set(c.knock_id, {
        id: c.id,
        knock_id: c.knock_id,
        name: c.name ?? undefined,
        phone: c.phone ?? undefined,
        email: c.email ?? undefined,
        insurance_carrier: c.insurance_carrier ?? undefined,
        is_owner: c.is_owner ?? true,
      });
    }

    let query = supabase
      .from('knocks')
      .select('*')
      .in('id', [...byKnock.keys()])
      .not('label', 'in', '(signed,arch_hard)')
      .order('knocked_at', { ascending: false })
      .limit(500);
    if (since) query = query.gte('knocked_at', since);

    const { data: knocks, error: kErr } = await query;
    if (kErr) {
      console.error('[Supabase] getContactedDoors error:', kErr);
      return [];
    }
    return knocks.map(k => {
      const knock = this.rowToKnock(k);
      return { knock, contact: byKnock.get(knock.id)! };
    });
  }

  /**
   * Upsert a contact for a knock — inserts if none exists, updates if one does.
   * ζ-verdict: one contact per knock (Z₂ — simple, guaranteed fast in field).
   */
  static async upsertContact(
    knockId: string,
    data: { name?: string; phone?: string; email?: string; insurance_carrier?: string },
    opts?: { noQueue?: boolean },
  ): Promise<void> {
    try {
      await this.upsertContactInner(knockId, data);
    } catch (err) {
      if (opts?.noQueue) throw err;
      await this.queueEdit({ kind: 'contact', knockId, data, at: new Date().toISOString() });
    }
  }

  private static async upsertContactInner(
    knockId: string,
    data: { name?: string; phone?: string; email?: string; insurance_carrier?: string }
  ): Promise<void> {
    const { data: existing } = await supabase
      .from('contacts')
      .select('id')
      .eq('knock_id', knockId)
      .maybeSingle();

    if (existing?.id) {
      await supabase.from('contacts').update({
        name: data.name ?? null,
        phone: data.phone ?? null,
        email: data.email ?? null,
        insurance_carrier: data.insurance_carrier ?? null,
      }).eq('id', existing.id);
    } else {
      await supabase.from('contacts').insert({
        knock_id: knockId,
        name: data.name,
        phone: data.phone,
        email: data.email,
        insurance_carrier: data.insurance_carrier,
        is_owner: true,
      });
    }
  }

  // ── Knock — Delete ─────────────────────────────────────────────────────────

  static async deleteKnock(knockId: string): Promise<void> {
    if (!this.userId) throw new Error('Not authenticated');

    const { error } = await supabase
      .from('knocks')
      .delete()
      .eq('id', knockId)
      .eq('user_id', this.userId);

    if (error) throw error;
  }

  // ── Knock — Property Data ───────────────────────────────────────────────────

  static async updateKnockProperty(
    knockId: string,
    data: { year_built?: number; sqft?: number; roof_replaced_year?: number; shingle_type?: string },
    opts?: { noQueue?: boolean },
  ): Promise<void> {
    if (!this.userId) throw new Error('Not authenticated');

    const { error } = await supabase
      .from('knocks')
      .update({
        year_built: data.year_built ?? null,
        sqft: data.sqft ?? null,
        roof_replaced_year: data.roof_replaced_year ?? null,
        shingle_type: data.shingle_type ?? null,
      })
      .eq('id', knockId)
      .eq('user_id', this.userId);

    if (error) {
      if (opts?.noQueue) throw error;
      await this.queueEdit({ kind: 'property', knockId, data, at: new Date().toISOString() });
    }
  }

  // ── Offline Queue ───────────────────────────────────────────────────────────

  /**
   * Push queued knocks to Supabase. Safe to call from anywhere, any number of
   * times — the in-flight guard collapses concurrent calls, because reconnect,
   * foreground and map-focus can all fire within the same second.
   */
  private static syncing = false;

  static async syncOfflineQueue(): Promise<{ synced: number; failed: number }> {
    if (this.syncing) return { synced: 0, failed: 0 };
    if (!this.userId) return { synced: 0, failed: 0 };

    const queue = await this.getOfflineQueue();
    // Do NOT early-return on an empty knock queue: edits and tallies live in
    // their own queues and are drained below. Returning here would strand an
    // offline relabel forever whenever there happened to be no new knocks
    // waiting — the common case, since knocks sync fast.
    const [editCount, reknockRaw] = await Promise.all([
      this.pendingEditCount(),
      AsyncStorage.getItem(REKNOCK_QUEUE_KEY),
    ]);
    const reknockCount = (() => {
      try { return reknockRaw ? (JSON.parse(reknockRaw) as unknown[]).length : 0; }
      catch { return 0; }
    })();
    if (queue.length === 0 && editCount === 0 && reknockCount === 0) {
      return { synced: 0, failed: 0 };
    }

    this.syncing = true;
    const syncedIds: string[] = [];
    let failed = 0;

    try {
      for (const entry of queue) {
        const { knock, contact, property } = entry;
        try {
          // UPSERT, not insert: the client-generated id makes a retry
          // idempotent. Previously an insert that COMMITTED but whose response
          // was lost got re-queued and inserted again — the duplicate-lead bug.
          const { error } = await supabase
            .from('knocks')
            .upsert(this.toRow(knock), { onConflict: 'id' });
          if (error) throw error;

          // Follow-ups ONLY after the knock exists — contacts has an FK to
          // knocks. They are best-effort: the knock itself is the field work,
          // and re-queueing the whole entry over a failed contact write would
          // risk duplicating nothing but churn.
          if (contact) {
            await this.upsertContact(knock.id, contact).catch((e: any) =>
              console.warn(`[Supabase] contact sync failed for ${knock.id}:`, e?.message)
            );
          }
          if (property) {
            await this.updateKnockProperty(knock.id, property).catch((e: any) =>
              console.warn(`[Supabase] property sync failed for ${knock.id}:`, e?.message)
            );
          }

          syncedIds.push(knock.id);
        } catch (err: any) {
          failed++;
          console.warn(`[Supabase] sync failed for ${knock.id}:`, err?.message);
        }
      }

      // Re-read rather than reusing `queue` — a knock saved while this loop ran
      // would otherwise be dropped.
      const current = await this.getOfflineQueue();
      const done = new Set(syncedIds);
      await AsyncStorage.setItem(
        OFFLINE_QUEUE_KEY,
        JSON.stringify(current.filter(e => !done.has(e.knock.id)))
      );

      // Edits to existing knocks replay before tallies: a relabel and a tally
      // on the same door should land in the order they were made.
      await this.syncPendingEdits();

      // Re-knock tallies drain on the same triggers — they are field actions
      // too, and a tally stranded offline is lost work just like a knock.
      // Runs after the knock upserts so a re-knock on a brand-new door finds
      // its row already present.
      await this.syncReknocks();
    } finally {
      this.syncing = false;
    }

    if (syncedIds.length || failed) {
      console.log(`[Supabase] Synced ${syncedIds.length} knocks, ${failed} failed`);
    }
    return { synced: syncedIds.length, failed };
  }

  /**
   * Force this knock to the server NOW and report whether it made it.
   *
   * For flows that genuinely cannot work offline — ping and schedule notify a
   * real person and create calendar events, so they need the knock to exist
   * server-side before the transition endpoint is called. Everything else
   * (plain labels, notes, ratings, contacts) stays local-first.
   */
  static async ensureKnockSynced(knockId: string): Promise<boolean> {
    await this.syncOfflineQueue();
    const stillQueued = (await this.getOfflineQueue()).some(e => e.knock.id === knockId);
    return !stillQueued;
  }

  /**
   * Everything waiting to upload — new knocks, edits to existing ones, and
   * re-knock tallies. All three are field work; the badge must count them all
   * or it quietly understates what is still on the phone.
   */
  static async pendingCount(): Promise<number> {
    const [knocks, edits, reknocks] = await Promise.all([
      this.getOfflineQueue(),
      this.getPendingEdits(),
      (async () => {
        try {
          const raw = await AsyncStorage.getItem(REKNOCK_QUEUE_KEY);
          return raw ? (JSON.parse(raw) as unknown[]) : [];
        } catch { return []; }
      })(),
    ]);
    return knocks.length + edits.length + reknocks.length;
  }


  // ── Helpers ─────────────────────────────────────────────────────────────────

  private static rowToKnock(row: any): Knock {
    return {
      id: row.id,
      user_id: row.user_id,
      address: row.address ?? undefined,
      latitude: row.latitude,
      longitude: row.longitude,
      label: row.label as KnockOutcome,
      notes: row.notes ?? undefined,
      rating: row.rating ?? undefined,
      photo_url: row.photo_url ?? undefined,
      storm_date: row.storm_date ?? undefined,
      knocked_at: new Date(row.knocked_at),
      attempt_count: row.attempt_count ?? 1,
      last_knocked_at: row.last_knocked_at ?? undefined,
      syncStatus: 'synced',
      year_built: row.year_built ?? undefined,
      roof_replaced_year: row.roof_replaced_year ?? undefined,
      shingle_type: row.shingle_type ?? undefined,
      sqft: row.sqft ?? undefined,
      service_type: row.service_type ?? undefined,
      status: row.status ?? undefined,
      cycle_number: row.cycle_number ?? undefined,
      date_of_loss: row.date_of_loss ?? undefined,
      appointment_at: row.appointment_at ?? undefined,
    };
  }

  private static async trimHistory(knockId: string): Promise<void> {
    const { data } = await supabase
      .from('knock_history')
      .select('id')
      .eq('knock_id', knockId)
      .order('changed_at', { ascending: true });

    if (!data || data.length <= MAX_HISTORY_PER_KNOCK) return;

    const idsToDelete = data
      .slice(0, data.length - MAX_HISTORY_PER_KNOCK)
      .map(r => r.id);

    await supabase.from('knock_history').delete().in('id', idsToDelete);
  }

  private static async addToOfflineQueue(entry: QueuedKnock): Promise<void> {
    const queue = await this.getOfflineQueue();
    queue.push(entry);
    await AsyncStorage.setItem(OFFLINE_QUEUE_KEY, JSON.stringify(queue));
  }

  /**
   * The pending queue. normalizeQueue revives `knocked_at` (JSON turns it into
   * a string, and every consumer — date windows, daysAgo, analytics — expects a
   * Date) AND upgrades legacy bare-Knock entries queued by an older build.
   */
  private static async getOfflineQueue(): Promise<QueuedKnock[]> {
    try {
      const raw = await AsyncStorage.getItem(OFFLINE_QUEUE_KEY);
      return raw ? normalizeQueue(JSON.parse(raw)) : [];
    } catch {
      return [];
    }
  }

  /** Just the knocks, for merging into the map. */
  private static async getPendingKnocks(): Promise<Knock[]> {
    return (await this.getOfflineQueue()).map(q => q.knock);
  }

  static async getStorageUsage() {
    if (!this.userId) return null;

    const { count } = await supabase
      .from('knocks')
      .select('*', { count: 'exact', head: true })
      .eq('user_id', this.userId);

    const knockCount = count ?? 0;
    const bytesPerKnock = 300;
    const freeLimit = 500 * 1024 * 1024;
    const bytesUsed = knockCount * bytesPerKnock;

    return {
      knock_count: knockCount,
      percentage_used: (bytesUsed / freeLimit) * 100,
      days_until_full: Math.floor((freeLimit - bytesUsed) / (bytesPerKnock * 100)),
    };
  }
}
