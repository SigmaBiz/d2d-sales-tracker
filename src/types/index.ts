export type KnockOutcome =
  | 'no_home'          // 👻 Nobody answered
  | 'not_interested'   // 🙅 Clear rejection
  | 'no_soliciting'    // 🚫 Sign on door
  | 'renter'           // 🧟 Tenant, not owner
  | 'conversation'     // 💬 Engaged, some interest
  | 'inspected'        // 🪜 Roof assessed
  | 'signed'           // 🔏 Contract signed
  | 'follow_up'        // 🔄 Warm, needs another touch
  | 'lead'             // ✅ Hot, qualified prospect
  | 'scout'            // 📍 Address noted for future canvassing
  | 'flaked'           // 🥀 Homeowner backed out / never genuinely interested
  | 'retarget'         // 🎯 Inspection ran but couldn't close — worth another pass
  | 'not_eligible'     // 🏚️ Disqualified, general case (for sale/rent, unmaintained)
  | 'new_roof'         // 🆕 Roof is already new — nothing to sell
  | 'no_damage'        // 👌 Roof inspected from the curb, no storm damage
  | 'roofing_sign'     // 🪧 Competitor's yard sign — street already being worked
  | 'revisit';         // 👀 Didn't open, but roof worth coming back for (damage/age)

export const KNOCK_OUTCOME_EMOJI: Record<KnockOutcome, string> = {
  no_home:        '👻',
  not_interested: '🙅',
  no_soliciting:  '🚫',
  renter:         '🧟',
  conversation:   '💬',
  inspected:      '🪜',
  signed:         '🔏',
  follow_up:      '🔄',
  lead:           '✅',
  scout:          '📍',
  flaked:         '🥀',
  retarget:       '🎯',
  not_eligible:   '🏚️',
  new_roof:       '🆕',
  no_damage:      '👌',
  roofing_sign:   '🪧',
  revisit:        '👀',
};

export const KNOCK_OUTCOME_LABEL: Record<KnockOutcome, string> = {
  no_home:        'No Home',
  not_interested: 'Not Interested',
  no_soliciting:  'No Soliciting',
  renter:         'Renter',
  conversation:   'Conversation',
  inspected:      'Inspected',
  signed:         'Signed',
  follow_up:      'Follow Up',
  lead:           'Lead',
  scout:          'Scout',
  flaked:         'Flaked',
  retarget:       'Retarget',
  not_eligible:   'Not Eligible',
  new_roof:       'New Roof',
  no_damage:      'No Damage',
  roofing_sign:   'Roofing Sign',
  revisit:        'Revisit',
};

// ── Lead lifecycle (F2a foundations) ──────────────────────────────────────────
// Two-axis model: a door keeps a stable `label` (the pin you see on the map),
// while `status` tracks the live/scheduled inspection lifecycle. When a lifecycle
// terminates, the terminal status is mirrored back onto the door's `label`.

export type ServiceType = 'live' | 'scheduled' | 'repair'; // repair deferred

// In-app notification feed row (F2e). Mirrors the Supabase `notifications` table.
export interface AppNotification {
  id: string;
  type: string;            // lead_update | lead_reminder | nudge | hail
  urgent: boolean;
  title: string | null;
  body: string | null;
  knock_id: string | null; // tap → teleport when present
  lat: number | null;
  lng: number | null;
  data: Record<string, any> | null;
  read_at: string | null;  // null = unread
  created_at: string;
}

export type LeadStatus =
  | 'scheduled'   // setter booked a future inspection (awaiting runner acknowledge)
  | 'pinged'      // setter alerted runner of a live lead
  | 'confirmed'   // runner acknowledged a scheduled lead
  | 'completed'   // inspection was run
  | 'processing'  // run, runner working the close (not yet closed)
  | 'signed'      // closed — pay trigger (== "contracted" for now)
  | 'arch_soft'   // not run as planned; recoverable (one recovery)
  | 'arch_hard'   // cannot be run; locked for the cycle (override only)
  | 'retarget';   // ran but couldn't close
// Future split (design only, do not build): 'contracted' | 'production'
//   signed = homeowner signs · contracted = insurance approved + finalized · production = built.

// Role-scoped lab sets. Setters (members) cannot apply salesman/runner outcomes;
// the server re-validates every write — this is a UX convenience, not the gate.
export const SETTER_LABS: KnockOutcome[] = [
  'no_home', 'not_interested', 'no_soliciting', 'renter',
  'conversation', 'follow_up', 'lead', 'scout', 'not_eligible', 'revisit',
  'new_roof', 'no_damage', 'roofing_sign',
];
export const RUNNER_LABS: KnockOutcome[] = [
  ...SETTER_LABS, 'inspected', 'signed', 'flaked', 'retarget',
];

/**
 * Labels offered for a role.
 *
 * null/undefined → RUNNER_LABS, deliberately. A null role means "no team row"
 * (solo operation) or "role hasn't resolved yet" — and in BOTH cases the user is
 * their own runner, so withholding inspected/signed is wrong. The previous
 * `role === 'owner' ? ... : SETTER` silently dropped a solo operator to setter
 * labels, making `inspected` unreachable — which is the single most important
 * label in the funnel.
 *
 * Only an explicit 'member' is restricted. Safe: the server re-validates every
 * write, so this is a UX convenience and never the gate.
 */
export function labsForRole(role: 'owner' | 'member' | null | undefined): KnockOutcome[] {
  return role === 'member' ? SETTER_LABS : RUNNER_LABS;
}

export interface Knock {
  id: string;
  user_id?: string;
  latitude: number;
  longitude: number;
  address?: string;
  label: KnockOutcome;
  notes?: string;
  /** 0–5 in half steps. Pairs with `notes` to rank the Revisit queue. */
  rating?: number;
  photo_url?: string;
  storm_date?: string; // YYYY-MM-DD of storm that prompted this canvass
  knocked_at: Date;          // FIRST knock — analytics key off this; never reused
  /** How many times this door has been knocked. 1 = first visit. */
  attempt_count?: number;
  /** Most recent attempt. Distinct from knocked_at on purpose. */
  last_knocked_at?: string;
  syncStatus: 'pending' | 'synced';
  // Lead lifecycle (F2a). Null/undefined until a door enters an inspection flow.
  service_type?: ServiceType;
  status?: LeadStatus;
  cycle_number?: number;     // which cycle this door is on (default 1)
  date_of_loss?: string;     // YYYY-MM-DD storm/campaign date governing the cycle
  appointment_at?: string;   // ISO — current scheduled inspection time (scheduled flow)
  year_built?: number; // property year built (from Redfin/manual entry)
  /** Year the ROOF was last replaced. Distinct from year_built on purpose —
   *  roofs get replaced, so house age is only an estimate of roof age. */
  roof_replaced_year?: number;
  /** 3tab | architectural | class4 | unknown — drives modelled resistance. */
  shingle_type?: string;
  sqft?: number;       // property square footage (from Redfin/manual entry)
  history?: Array<{
    previous_label: KnockOutcome;
    new_label: KnockOutcome;
    changed_at: Date;
    notes?: string;
  }>;
}

/**
 * One roof-takeoff order (table roof_takeoffs, written only by api/roof/takeoff).
 * `result` is the roof-takeoff engine's TakeoffResult; the app reads only the
 * fields typed here. Linear items are decimal feet.
 */
export type RoofTakeoffStatus = 'running' | 'ok' | 'no_building' | 'error';
export interface RoofTakeoffLines { ridge: number; hip: number; valley: number; eave: number; rake: number; perimeter: number }
export interface RoofTakeoff {
  id: string;
  knock_id: string;
  status: RoofTakeoffStatus;
  grade?: 'GREEN' | 'YELLOW' | 'RED' | null;
  squares?: number | null;
  pitch?: string | null;
  error?: string | null;
  engine_version?: string | null;
  imagery_date?: string | null;
  created_at: string;
  finished_at?: string | null;
  result?: {
    totals: { squares: number; pitch: string; lines: RoofTakeoffLines | null; warnings: string[] };
    confidence: { grade: 'GREEN' | 'YELLOW' | 'RED'; reasons: string[] };
    building: { distanceM: number; locatedBy?: 'address' | 'pin' };
  } | null;
}

export interface KnockContact {
  id: string;
  knock_id: string;
  name?: string;
  phone?: string;
  email?: string;
  insurance_carrier?: string;
  is_owner: boolean;
}

export interface Appointment {
  id: string;
  knock_id: string;
  scheduled_at: Date;
  notes?: string;
  status: 'pending' | 'completed' | 'cancelled';
}

export interface Territory {
  id: string;
  name: string;
  bounds: {
    northeast: { lat: number; lng: number };
    southwest: { lat: number; lng: number };
  };
  avgIncome?: number;
  performance?: {
    contactRate: number;
    conversionRate: number;
    totalKnocks: number;
  };
}

export interface DailyStats {
  date: Date;
  knocks: number;
  contacts: number;
  leads: number;
  sales: number;
  revenue: number;
}

export interface Rep {
  id: string;
  name: string;
  email: string;
  teamId?: string;
}

export interface HailEvent {
  id: string;
  date: Date;
  location: {
    lat: number;
    lng: number;
  };
  severity: 'light' | 'moderate' | 'severe';
  affectedRadius: number; // in miles
}

export interface ContactFormData {
  fullName?: string;
  goByName?: string;
  phone: string;
  email?: string;
  appointmentTime: Date | string;
  insuranceCarrier?: string;
  outcome: 'lead' | 'callback' | 'sale';
  address: string;
}

export interface ContactForm {
  id: string;
  knockId: string;
  formData: ContactFormData;
  createdAt: Date;
}

export interface NotificationLogEntry {
  id: string;
  timestamp: Date;
  type: 'initial' | 'escalation' | 'expansion';
  message: string;
  location: {
    latitude: number;
    longitude: number;
    city?: string;
  };
  hailSize: number; // in inches
  confidence: number; // percentage
  stormId?: string;
  actioned: boolean;
  createdAt: Date;
}