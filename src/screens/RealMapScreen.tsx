import React, { useEffect, useState, useRef } from 'react';
import {
  View, StyleSheet, TouchableOpacity, Text, Modal,
  TextInput, Alert, ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView,
  Linking, Share,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';

import AsyncStorage from '@react-native-async-storage/async-storage';
import NativeMap, { NativeMapRef } from '../components/NativeMap';
import { LocationService } from '../services/locationService';
import { SupabaseService } from '../services/supabaseService';
import { MRMSService, HailReport } from '../services/mrmsService';
import { IEMArchiveService } from '../services/tier2IEMService';
import { HailAlertService } from '../services/hailAlertService';
import HailOverlay from '../components/HailOverlay';
import AddressSearchBar from '../components/AddressSearchBar';
import HailHistoryList from '../components/HailHistoryList';
import NotifBell from '../components/NotifBell';
import NotifPanel from '../components/NotifPanel';
import { Knock, KnockContact, KnockOutcome, KNOCK_OUTCOME_EMOJI, KNOCK_OUTCOME_LABEL, labsForRole } from '../types';
import { supabase } from '../services/supabaseClient';
import LeadActionMenu from '../components/LeadActionMenu';
import { LeadStatus, STATUS_LABEL, STATUS_COLOR, isTerminal, setterReentryActions } from '../services/leadLifecycle';
import DateTimePicker from '@react-native-community/datetimepicker';
import { formatAsYouTypeUS, isValidUSPhone, toE164 } from '../utils/phone';
import DoorTimerChip from '../components/DoorTimerChip';
import StarRating from '../components/StarRating';
import RoofTakeoffCard from '../components/RoofTakeoffCard';
import { openConfirmationDraft } from '../services/appointmentEmail';
import SlotPicker, { Slot } from '../components/SlotPicker';
import { canApplyLabel, blockedReasons } from '../utils/labelRules';
import { HailHistoryService } from '../services/hailHistoryService';
import { computeAddressStats, summarizeStats, AddressHailStats } from '../utils/addressStats';
import {
  assessDamage, deriveRoofAge, BAND_LABEL, BAND_COLOR, DamageAssessment,
  assessSusceptibility, Susceptibility,
} from '../utils/damageScore';
import { ShingleType, SHINGLE_LABEL } from '../utils/roofResistance';
import { DamageObservations } from '../services/damageObservations';
import { CONTEXT_RADIUS_MILES } from '../utils/stormPicks';
import { DoorTimerService } from '../services/doorTimerService';
import {
  remainingShiftMinutes, doorBudgetMinutes, paceBand, PACE_COLOR,
  formatMinutes, ShiftWindow, DEFAULT_SHIFTS,
} from '../utils/pacing';
import { getShifts, getGoalOverride, setGoalOverride } from '../services/pacingSettings';

const LABEL_ORDER: KnockOutcome[] = [
  'no_home', 'not_interested', 'no_soliciting', 'renter',
  'conversation', 'inspected', 'follow_up', 'lead', 'signed', 'scout',
  'not_eligible', 'revisit',
];

// Gate-filtered label sets live in utils/analytics (single source of truth for
// the gate semantics AND the stats classification).
import {
  NOT_OPENED_LABELS,
  OPENED_PICKER_LABELS,
  computeRangeStats,
  rangeWindow,
  openRateBand,
} from '../utils/analytics';

export default function RealMapScreen({ navigation }: any) {
  const mapRef = useRef<NativeMapRef>(null);
  const suppressNextMapPress = useRef(false);

  // Map state
  const [knocks, setKnocks] = useState<Knock[]>([]);
  const [userLocation, setUserLocation] = useState<{ lat: number; lng: number } | null>(null);
  const [locating, setLocating] = useState(false); // locate button in-flight (slow GPS)
  const [hailReports, setHailReports] = useState<HailReport[]>([]);
  const [verifiedReports, setVerifiedReports] = useState<HailReport[]>([]);
  const [mapType, setMapType] = useState<'standard' | 'satellite' | 'hybrid'>('standard');

  // Searched-address pin + its hail-history card (address search feature)
  const [searchedPin, setSearchedPin] = useState<{ lat: number; lng: number; address: string } | null>(null);
  const [hailCardVisible, setHailCardVisible] = useState(false);


  // Storm panel
  const [activeStorms, setActiveStorms] = useState<any[]>([]);
  const [showStormPanel, setShowStormPanel] = useState(false);
  const [showNotificationLog, setShowNotificationLog] = useState(false);
  // Notification bell state (F2e)
  const [unreadCount, setUnreadCount] = useState(0);
  const [urgentUnread, setUrgentUnread] = useState(false);
  const notifPingSeen = useRef(0); // tracks App.tsx's foreground push counter

  // Label picker state
  const [pickerVisible, setPickerVisible] = useState(false);
  const [pendingCoords, setPendingCoords] = useState<{ lat: number; lng: number } | null>(null);
  const [pendingKnock, setPendingKnock] = useState<Knock | null>(null);
  const [selectedLabel, setSelectedLabel] = useState<KnockOutcome | null>(null);
  const [pickerNotes, setPickerNotes] = useState('');
  const [pickerRating, setPickerRating] = useState<number | null>(null); // door star rating
  const [savingKnock, setSavingKnock] = useState(false);

  // Detail sheet state
  const [detailVisible, setDetailVisible] = useState(false);
  const [detailKnock, setDetailKnock] = useState<Knock | null>(null);
  const [detailHistory, setDetailHistory] = useState<Knock['history']>([]);
  const [detailLoading, setDetailLoading] = useState(false);

  // Contact state
  const [detailContacts, setDetailContacts] = useState<KnockContact[]>([]);
  const [contactFormVisible, setContactFormVisible] = useState(false);
  const [contactName, setContactName] = useState('');
  const [contactPhone, setContactPhone] = useState('');
  const [contactInsurance, setContactInsurance] = useState('');
  const [contactEmail, setContactEmail] = useState(''); // drives the confirmation email
  const [savingContact, setSavingContact] = useState(false);

  // Ping Owner state
  const [pingOwnerLoading, setPingOwnerLoading] = useState(false);
  const [pingOwnerSent, setPingOwnerSent] = useState(false);

  // Service type + scheduled-inspection state (F2c)
  const [serviceType, setServiceType] = useState<'live' | 'scheduled'>('live');
  const [apptDate, setApptDate] = useState<Date | null>(null);
  const [apptSlot, setApptSlot] = useState<Slot | null>(null);   // chosen Google slot
  const [slotsUnavailable, setSlotsUnavailable] = useState(false); // → manual picker
  const [showApptPicker, setShowApptPicker] = useState(false);
  // Setter reschedule (from the detail sheet) picker
  const [showReschedPicker, setShowReschedPicker] = useState(false);
  const [reschedKnockId, setReschedKnockId] = useState<string | null>(null);

  // Property data state
  const [propertyFormVisible, setPropertyFormVisible] = useState(false);
  const [propertyYearBuilt, setPropertyYearBuilt] = useState('');
  const [propertySqft, setPropertySqft] = useState('');
  const [propertyRoofYear, setPropertyRoofYear] = useState(''); // roof, not house
  const [propertyShingle, setPropertyShingle] = useState<ShingleType>('unknown');
  // Hail sizes for the door currently being labelled — fetched once when the
  // sheet opens so the live rating can recompute locally on every keystroke
  // without hitting the network again.
  const [pendingHailSizes, setPendingHailSizes] = useState<number[] | null>(null);
  const [pendingHailLoading, setPendingHailLoading] = useState(false);
  const [savingProperty, setSavingProperty] = useState(false);

  // Unified creation sheet — address resolved async on map tap
  const [pendingAddress, setPendingAddress] = useState<string | undefined>(undefined);
  const [geocodingAddress, setGeocodingAddress] = useState(false);
  const [pickerTab, setPickerTab] = useState<'knock' | 'contact'>('knock');

  // Knock session tracking (micro-cycle: open → close)
  const activeSessionIdRef = useRef<string | null>(null);       // server session id, used by /close
  const openInFlightRef = useRef<Promise<void> | null>(null);   // pending /open so /close can await its id
  const doorLockRef = useRef(false);                            // LOCAL synchronous lock — gates the map (Z₂)

  // "Opened?" gate — shown between map tap and label picker
  const [hardOpenVisible, setHardOpenVisible] = useState(false);
  const [gateOpened, setGateOpened] = useState<'yes' | 'no' | null>(null); // drives label filter + tab visibility
  // ── Pacing: door timer + "how long can I afford at this door" ──
  const [timerVisible, setTimerVisible] = useState(false);
  const [shifts, setShifts] = useState<ShiftWindow[]>(DEFAULT_SHIFTS);
  const [doorGoal, setDoorGoal] = useState<number>(75);
  const [goalSheetVisible, setGoalSheetVisible] = useState(false);
  // Knock the Lead Log asked us to OPEN (not merely center on). Held until
  // loadKnocks has populated `knocks` — the focus handler fires before the
  // fetch resolves, so the door usually isn't in state yet.
  const [pendingOpenId, setPendingOpenId] = useState<string | null>(null);
  // Unsynced knock count. Surfaced because silent sync is how data loss stays
  // invisible — the owner should be able to SEE that everything uploaded.
  const [pendingSync, setPendingSync] = useState(0);
  // Per-door intelligence: observed hail history + damage band for the open door.
  const [doorStats, setDoorStats] = useState<AddressHailStats | null>(null);
  const [doorDamage, setDoorDamage] = useState<DamageAssessment | null>(null);
  const [doorSusceptibility, setDoorSusceptibility] = useState<Susceptibility | null>(null);
  const [reknocking, setReknocking] = useState(false);
  // Re-renders the pace readout as the shift burns down (cosmetic only).
  const [paceTick, setPaceTick] = useState(0);

  // Current user's team role — drives role-scoped labels + lead action menu.
  const [role, setRole] = useState<'owner' | 'member' | null>(null);

  // ── Init ──────────────────────────────────────────────────────────────────

  useEffect(() => {
    initializeApp();
    return () => { HailAlertService.stopMonitoring(); };
  }, []);

  useEffect(() => {
    const unsubscribe = navigation.addListener('focus', () => {
      loadPacing();
      // App may have been killed mid-door, leaving an alarm queued.
      DoorTimerService.clearOrphans();
      loadKnocks();
      loadHailData();
      loadNotifBell();
      if ((global as any).openNotificationLog) {
        setShowNotificationLog(true);
        (global as any).openNotificationLog = false;
      }
      const pendingDate = (global as any).pendingSwathDate;
      if (pendingDate) {
        (global as any).pendingSwathDate = null;
        autoLoadSwathDate(pendingDate);
      }

      const pendingInspection = (global as any).pendingLiveInspectionLocation;
      if (pendingInspection) {
        (global as any).pendingLiveInspectionLocation = null;
        mapRef.current?.centerOnLocation(pendingInspection.lat, pendingInspection.lng, 0.005);
      }

      // Teleport from the Lead Log — center on the door AND open its card.
      const pendingLead = (global as any).pendingLeadLocation;
      if (pendingLead) {
        (global as any).pendingLeadLocation = null;
        mapRef.current?.centerOnLocation(pendingLead.lat, pendingLead.lng, 0.005);
        if (pendingLead.knockId) setPendingOpenId(pendingLead.knockId);
      }
    });
    return unsubscribe;
  }, [navigation]);

  // Open the teleported door's detail card as soon as it lands in `knocks`.
  // Watching the list rather than chaining off loadKnocks keeps this correct
  // whichever order focus + fetch complete in.
  useEffect(() => {
    if (!pendingOpenId) return;
    const target = knocks.find(k => k.id === pendingOpenId);
    if (!target) return;
    setPendingOpenId(null);
    if (doorLockRef.current) return; // mid-knock — don't hijack the sheet
    handleKnockPress(target);
  }, [knocks, pendingOpenId]);

  // Foreground live-update: App.tsx bumps `notifPingCounter` when a push arrives
  // while the app is open; poll it so the bell refreshes its count + animates live.
  useEffect(() => {
    const id = setInterval(() => {
      if ((global as any).notifPingCounter !== (notifPingSeen.current)) {
        notifPingSeen.current = (global as any).notifPingCounter;
        loadNotifBell();
      }
    }, 2000);
    return () => clearInterval(id);
  }, []);


  /** "They're not opening" — silence the alarm early; labelling still required. */
  const cutDoorTimerShort = () => {
    DoorTimerService.stop();
    setTimerVisible(false);
  };

  /**
   * Log an inspection outcome — one row of the dataset that will eventually
   * calibrate the index into a real probability. Records NEGATIVES too: a set
   * of only damaged roofs can only learn "damage is likely", which is useless.
   */
  /**
   * Recompute the hail stats + damage model for a knock. Shared by the
   * detail-sheet open path AND the property-save path — previously only the
   * open path computed it, so editing roof age never moved the rating.
   */
  /**
   * Pull this point's hail history once per door so the live rating can
   * recompute instantly as roof inputs change. Cheap: one RPC, ~80 rows.
   */
  const loadPendingHail = async (lat: number, lng: number) => {
    setPendingHailSizes(null);
    setPendingHailLoading(true);
    try {
      const hits = await HailHistoryService.getStormsForPointRpc(lat, lng, CONTEXT_RADIUS_MILES);
      setPendingHailSizes(hits.map(h => h.maxSizeInches));
    } catch (err: any) {
      console.warn('[Map] pending hail lookup failed:', err?.message);
      setPendingHailSizes([]);   // show the roof-only rating rather than nothing
    } finally {
      setPendingHailLoading(false);
    }
  };

  /** Load the open door's current property values into the edit form. Without
   *  this, opening Edit showed whatever the knock sheet last left behind. */
  const seedPropertyForm = () => {
    if (!detailKnock) return;
    setPropertyYearBuilt(detailKnock.year_built ? String(detailKnock.year_built) : '');
    setPropertySqft(detailKnock.sqft ? String(detailKnock.sqft) : '');
    setPropertyRoofYear(detailKnock.roof_replaced_year ? String(detailKnock.roof_replaced_year) : '');
    setPropertyShingle((detailKnock.shingle_type as ShingleType) ?? 'unknown');
  };

  const refreshDoorModel = async (knock: Knock) => {
    try {
      const hits = await HailHistoryService.getStormsForPointRpc(
        knock.latitude, knock.longitude, CONTEXT_RADIUS_MILES
      );
      const stats = computeAddressStats(hits);
      setDoorStats(stats);
      const roof = deriveRoofAge(knock.roof_replaced_year, knock.year_built);
      setDoorDamage(assessDamage({
        maxSizeInches: stats.maxSizeInches,
        roofAgeYears: roof.years,
        roofAgeIsEstimate: roof.isEstimate,
        markedNewRoof: knock.label === 'new_roof',
      }));
      setDoorSusceptibility(assessSusceptibility({
        hailSizesInches: hits.map(h => h.maxSizeInches),
        roofAgeYears: roof.years,
        roofAgeIsEstimate: roof.isEstimate,
        shingleType: (knock.shingle_type as ShingleType) ?? 'unknown',
        markedNewRoof: knock.label === 'new_roof',
      }));
    } catch (err: any) {
      console.warn('[Map] door model refresh failed:', err?.message);
    }
  };

  /**
   * Tally another visit to this door. Optimistic: the count moves immediately
   * and the sheet closes, because at a door you want one tap and to keep
   * walking. Sync is the queue's problem, exactly like a new knock.
   */
  const handleReknock = async () => {
    if (!detailKnock || reknocking) return;
    setReknocking(true);
    const nowIso = new Date().toISOString();
    const next = (detailKnock.attempt_count ?? 1) + 1;

    // Optimistic local update first — the UI must not wait on the network.
    const updated: Knock = { ...detailKnock, attempt_count: next, last_knocked_at: nowIso };
    setDetailKnock(updated);
    setKnocks(prev => prev.map(k => (k.id === detailKnock.id ? updated : k)));

    const res = await SupabaseService.recordReknock(detailKnock.id, detailKnock.label);
    setPendingSync(await SupabaseService.pendingCount());
    setReknocking(false);
    setDetailVisible(false);

    // Confirm, naming the count — otherwise a silent tap is indistinguishable
    // from a missed tap, and you'd double-tally.
    Alert.alert(
      `Attempt ${next} recorded`,
      res.error === 'queued'
        ? 'Saved on this phone — it will upload when you have signal.'
        : `${detailKnock.address ?? 'This door'} — ${next} attempts total.`
    );
  };

  const recordObservation = async (damageFound: boolean) => {
    if (!detailKnock || !doorSusceptibility) return;
    const roof = deriveRoofAge(detailKnock.roof_replaced_year, detailKnock.year_built);
    const res = await DamageObservations.record({
      knockId: detailKnock.id,
      susceptibility: doorSusceptibility,
      shingleType: (detailKnock.shingle_type as ShingleType) ?? 'unknown',
      roofAgeYears: roof.years,
      roofAgeIsEstimate: roof.isEstimate,
      damageFound,
    });
    Alert.alert(
      res.ok ? 'Recorded' : 'Could not record',
      res.ok
        ? `Logged as ${damageFound ? 'damage found' : 'no damage'}. This trains the damage model.`
        : (res.error ?? 'Try again later.')
    );
  };

  const loadPacing = async () => {
    const [sh, override, teamGoal] = await Promise.all([
      getShifts(),
      getGoalOverride(),
      SupabaseService.getTeamDailyDoorGoal(),
    ]);
    setShifts(sh);
    setDoorGoal(override ?? teamGoal);
  };

  // Burn-down tick for the pace readout. Cosmetic — the alarm is OS-scheduled.
  useEffect(() => {
    const id = setInterval(() => setPaceTick(t => t + 1), 30000);
    return () => clearInterval(id);
  }, []);

  const loadNotifBell = async () => {
    const [count, urgent] = await Promise.all([
      SupabaseService.getUnreadCount(),
      SupabaseService.hasUrgentUnread(),
    ]);
    setUnreadCount(count);
    setUrgentUnread(urgent);
  };

  // Daily-zero prompt: once per day, the ADMIN confirms the active date of loss.
  // Setters inherit the team default silently (never prompted). Guarded so it fires
  // at most once per calendar day per device.
  const maybePromptDateOfLoss = async () => {
    try {
      if (!(await SupabaseService.isOwner())) return; // owner-only
      const today = new Date().toISOString().slice(0, 10);
      const lastPrompt = await AsyncStorage.getItem('@dol_prompt_day');
      if (lastPrompt === today) return; // already handled today
      await AsyncStorage.setItem('@dol_prompt_day', today);

      const current = await SupabaseService.getTeamDefaultDateOfLoss(true);
      const fmt = (d: string) => new Date(d + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      Alert.alert(
        'Active Date of Loss',
        current
          ? `Today's knocks will be stamped with the current campaign date: ${fmt(current)}.\n\nKeep it, or change it?`
          : `No campaign date is set. New knocks won't be tied to a storm until you set one.`,
        current
          ? [
              { text: 'Change…', onPress: () => navigation.navigate('StormSearch') },
              { text: 'Keep', style: 'cancel' },
            ]
          : [
              { text: 'Set on Storm screen', onPress: () => navigation.navigate('StormSearch') },
              { text: 'Later', style: 'cancel' },
            ]
      );
    } catch (err) {
      console.warn('[Map] DOL prompt failed:', err);
    }
  };

  const openNotifications = async () => {
    setShowNotificationLog(true);
    await SupabaseService.markNotificationsRead();
    setUnreadCount(0);
    setUrgentUnread(false);
  };

  const autoLoadSwathDate = async (dateStr: string) => {
    try {
      const [year, month, day] = dateStr.split('-').map(Number);
      const date = new Date(year, month - 1, day);
      const reports = await IEMArchiveService.fetchHistoricalStorm(date);
      if (reports.length === 0) return;
      const storm = await MRMSService.groupIntoStormEvents(reports);
      storm.name = `OKC Metro - ${String(month).padStart(2,'0')}/${String(day).padStart(2,'0')}/${year}`;
      await MRMSService.saveStormEvent(storm);
      await loadHailData();
    } catch (err) {
      console.warn('[Map] autoLoadSwathDate failed:', err);
    }
  };

  const initializeApp = async () => {
    await SupabaseService.initialize();
    const hasPermission = await LocationService.requestPermissions();
    if (hasPermission) {
      await updateLocation();
    } else {
      setUserLocation({ lat: 35.4676, lng: -97.5164 });
    }
    await Promise.all([loadKnocks(), loadHailData(), initializeHailAlerts()]);
    SupabaseService.getRole().then(setRole);
    maybePromptDateOfLoss(); // admin daily-zero date-of-loss confirm (once/day)
  };

  const updateLocation = async () => {
    const loc = await LocationService.getCurrentLocation();
    if (loc) {
      setUserLocation({ lat: loc.coords.latitude, lng: loc.coords.longitude });
    }
  };

  // ── Data loading ──────────────────────────────────────────────────────────

  const loadKnocks = async () => {
    try {
      // getKnocks now merges queued knocks and falls back to cache, so this
      // renders with no signal too.
      const data = await SupabaseService.getKnocks();
      setKnocks(data);
      setPendingSync(await SupabaseService.pendingCount());
      // Opportunistic drain; reconnect/foreground listeners in App.tsx cover
      // the cases where the map is never focused.
      SupabaseService.syncOfflineQueue()
        .then(async () => setPendingSync(await SupabaseService.pendingCount()))
        .catch(() => {});
    } catch (err) {
      console.error('[Map] loadKnocks error:', err);
    }
  };

  const loadHailData = async () => {
    try {
      const storms = await MRMSService.getActiveStorms();
      setActiveStorms(storms);
      const all: HailReport[] = [];
      const verified: HailReport[] = [];
      storms.forEach(storm => {
        if (storm.enabled) {
          all.push(...storm.reports);
          verified.push(...storm.reports.filter((r: HailReport) => r.groundTruth));
        }
      });
      setHailReports(all);
      setVerifiedReports(verified);
    } catch (err) {
      console.error('[Map] loadHailData error:', err);
    }
  };

  const initializeHailAlerts = async () => {
    try {
      await HailAlertService.initialize();
      await HailAlertService.startMonitoring(5);
    } catch (err) {
      console.error('[Map] HailAlert init error:', err);
    }
  };

  // ── Knock session helpers (micro-cycle) ───────────────────────────────────

  // Records the server-side session (audit trail + future cycle-time analytics).
  // The UI lock does NOT depend on this — see doorLockRef. `opened` is the
  // Yes/No answer from the gate, stored explicitly for later analytics.
  const openKnockSession = (lat: number, lng: number, opened: boolean) => {
    activeSessionIdRef.current = null;
    openInFlightRef.current = (async () => {
      try {
        const { data: { user } } = await supabase.auth.getUser();
        if (!user) return;
        const res = await fetch('https://d2d-sales-tracker-tau.vercel.app/api/knocks/open', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ userId: user.id, teamId: SupabaseService.getTeamId(), lat, lng, opened }),
        });
        if (res.ok) {
          const { sessionId } = await res.json();
          activeSessionIdRef.current = sessionId;
        }
      } catch (err) {
        console.warn('[Session] Failed to open knock session:', err);
      }
    })();
  };

  const closeKnockSession = async (knockId?: string, outcomeLabel?: string) => {
    // Kill the escape alarm first — a stray buzz after walking away is the
    // one failure mode that would make the crew turn this feature off.
    DoorTimerService.stop();
    setTimerVisible(false);
    // Wait for the in-flight /open so we have a session id to close.
    if (openInFlightRef.current) {
      try { await openInFlightRef.current; } catch {}
      openInFlightRef.current = null;
    }
    const sessionId = activeSessionIdRef.current;
    if (!sessionId) return;
    activeSessionIdRef.current = null;
    try {
      await fetch('https://d2d-sales-tracker-tau.vercel.app/api/knocks/close', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId, knockId, outcomeLabel }),
      });
    } catch (err) {
      console.warn('[Session] Failed to close knock session:', err);
    }
  };

  // ── Map interactions ──────────────────────────────────────────────────────

  const handleMapPress = (lat: number, lng: number) => {
    if (suppressNextMapPress.current) {
      suppressNextMapPress.current = false;
      return;
    }
    // A door is already open — the gate/picker modal is the lock; ignore stray taps.
    if (doorLockRef.current) return;
    doorLockRef.current = true; // engage lock SYNCHRONOUSLY, before any await or network call
    setPendingCoords({ lat, lng });
    setPendingKnock(null);
    setGateOpened(null);
    setPickerNotes(''); setPickerRating(null);
    setSelectedLabel(null);
    setContactName(''); setContactPhone(''); setContactInsurance(''); setContactEmail('');
    setPropertyYearBuilt(''); setPropertySqft(''); setPropertyRoofYear(''); setPropertyShingle('unknown');
    setPingOwnerSent(false);
    setPendingAddress(undefined);
    setPickerTab('knock');
    setHardOpenVisible(true);  // "Opened?" gate — session is created only on Yes/No
    // Geocode immediately so address is ready by the time the user picks a label
    setGeocodingAddress(true);
    LocationService.reverseGeocode(lat, lng)
      .then(addr => setPendingAddress(addr))
      .catch(() => {})
      .finally(() => setGeocodingAddress(false));
  };

  const handleKnockPress = async (knock: Knock) => {
    if (doorLockRef.current) return; // a door is open — finish labeling it first
    suppressNextMapPress.current = true;
    // Open detail sheet — lazy-load history + contacts in parallel
    setDetailKnock(knock);
    setDetailHistory([]);
    setDetailContacts([]);
    setContactFormVisible(false);
    setDetailVisible(true);
    setDetailLoading(true);
    // Hail history + damage band for this door. Uses the SAME read path as the
    // address search so the two can never disagree about the same point.
    setDoorStats(null); setDoorDamage(null); setDoorSusceptibility(null);
    refreshDoorModel(knock);

    const [history, contacts] = await Promise.all([
      SupabaseService.getKnockHistory(knock.id),
      SupabaseService.getContactsForKnock(knock.id),
    ]);
    setDetailHistory(history ?? []);
    setDetailContacts(contacts);
    // Pre-fill contact form
    const c = contacts[0];
    setContactName(c?.name ?? '');
    setContactPhone(c?.phone ?? '');
    setContactInsurance(c?.insurance_carrier ?? '');
    // Pre-fill property form
    setPropertyYearBuilt(knock.year_built ? String(knock.year_built) : '');
    setPropertySqft(knock.sqft ? String(knock.sqft) : '');
    setPropertyFormVisible(false);
    setDetailLoading(false);
  };

  // Ping starts the live-inspection lifecycle for a SAVED lead (status → pinged).
  // After this the setter is locked out of the lab until the lead is retted —
  // the server rejects further setter actions, so the detail sheet hides Re-label.
  const handlePingLead = async (knockId: string) => {
    setPingOwnerLoading(true);
    try {
      const res = await SupabaseService.transitionLead(knockId, 'ping');
      if (res.ok) {
        setPingOwnerSent(true);
        await loadKnocks();
      } else {
        Alert.alert('Ping failed', res.error || 'Could not start live inspection');
      }
    } catch {
      Alert.alert('Ping failed', 'Network error — try again');
    } finally {
      setPingOwnerLoading(false);
    }
  };

  // Create-flow ping: save the door as a lead (+ contact), then ping in one tap.
  const handleSaveAndPing = async () => {
    if (!pendingCoords) return;
    setPingOwnerLoading(true);
    try {
      const savedKnock = await SupabaseService.saveKnock({
        latitude: pendingCoords.lat,
        longitude: pendingCoords.lng,
        address: pendingAddress,
        label: 'lead',
        notes: pickerNotes || undefined,
        rating: pickerRating ?? undefined,
        knocked_at: new Date(),
        user_id: SupabaseService.getUserId() ?? undefined,
      });
      if (contactName || contactPhone || contactEmail || contactInsurance) {
        await SupabaseService.upsertContact(savedKnock.id, {
          name: contactName || undefined,
          phone: toE164(contactPhone) ?? (contactPhone || undefined),
          email: contactEmail.trim() || undefined,
          insurance_carrier: contactInsurance || undefined,
        });
      }
      // Ping needs the knock on the SERVER — it notifies a real person. The
      // knock itself is already saved locally either way, so a failure here
      // loses nothing; it just means the ping must wait for signal.
      if (!(await SupabaseService.ensureKnockSynced(savedKnock.id))) {
        Alert.alert(
          'Saved — ping needs signal',
          'The door is saved on this phone and will upload automatically. Pinging the owner needs a connection; try again once you have service.'
        );
        return;
      }
      const res = await SupabaseService.transitionLead(savedKnock.id, 'ping');
      if (!res.ok) {
        Alert.alert('Ping failed', res.error || 'Could not start live inspection');
        return;
      }
      // Door is now a live lead — close the F1 session, release lock, reset sheet.
      closeKnockSession(savedKnock.id, 'lead');
      doorLockRef.current = false; // release the map lock so the setter can keep knocking
      setHardOpenVisible(false);
      setGateOpened(null);
      setPickerVisible(false);
      setSelectedLabel(null);
      setPickerNotes(''); setPickerRating(null);
      setContactName(''); setContactPhone(''); setContactInsurance(''); setContactEmail('');
      setPropertyYearBuilt(''); setPropertySqft(''); setPropertyRoofYear(''); setPropertyShingle('unknown');
      setPingOwnerSent(false);
      await loadKnocks();
    } catch (err) {
      Alert.alert('Ping failed', 'Could not save & ping. Check your connection.');
      console.error('[Map] saveAndPing error:', err);
    } finally {
      setPingOwnerLoading(false);
    }
  };

  // Create-flow schedule: save the door as a lead (+ contact), then schedule for a future time.
  const handleSaveAndSchedule = async () => {
    if (!pendingCoords || !apptDate) return;
    if (apptDate.getTime() <= Date.now()) {
      Alert.alert('Pick a future time', 'The appointment must be in the future.');
      return;
    }
    setPingOwnerLoading(true);
    try {
      const savedKnock = await SupabaseService.saveKnock({
        latitude: pendingCoords.lat,
        longitude: pendingCoords.lng,
        address: pendingAddress,
        label: 'lead',
        notes: pickerNotes || undefined,
        rating: pickerRating ?? undefined,
        knocked_at: new Date(),
        user_id: SupabaseService.getUserId() ?? undefined,
      });
      if (contactName || contactPhone || contactEmail || contactInsurance) {
        await SupabaseService.upsertContact(savedKnock.id, {
          name: contactName || undefined,
          phone: toE164(contactPhone) ?? (contactPhone || undefined),
          email: contactEmail.trim() || undefined,
          insurance_carrier: contactInsurance || undefined,
        });
      }
      // Same as ping: scheduling notifies someone and books a calendar slot.
      if (!(await SupabaseService.ensureKnockSynced(savedKnock.id))) {
        Alert.alert(
          'Saved — scheduling needs signal',
          'The door is saved on this phone and will upload automatically. Booking the inspection needs a connection; try again once you have service.'
        );
        return;
      }
      const res = await SupabaseService.transitionLead(savedKnock.id, 'schedule', {
        appointmentAt: apptDate.toISOString(),
      });
      if (!res.ok) {
        Alert.alert('Schedule failed', res.error || 'Could not schedule inspection');
        return;
      }
      // Create the calendar event + homeowner invite. Best-effort: the lifecycle
      // transition above already recorded the appointment, so a calendar failure
      // is reported but never unwinds a booking made in front of a homeowner.
      const slotEnd = apptSlot?.endISO ?? new Date(apptDate.getTime() + 60 * 60 * 1000).toISOString();
      const booking = await SupabaseService.bookCalendarEvent({
        knockId: savedKnock.id,
        startISO: apptDate.toISOString(),
        endISO: slotEnd,
        attendeeEmail: contactEmail.trim() || undefined,
        address: pendingAddress ?? undefined,
        contactName: contactName || undefined,
        notes: pickerNotes || undefined,
      });

      // Snapshot before the reset below wipes the fields.
      const confirmArgs = {
        address: pendingAddress ?? undefined,
        contactName: contactName || undefined,
        contactEmail: contactEmail.trim() || undefined,
        appointmentAt: apptDate.toISOString(),
      };

      closeKnockSession(savedKnock.id, 'lead');
      doorLockRef.current = false;
      setHardOpenVisible(false);
      setGateOpened(null);
      setPickerVisible(false);
      setSelectedLabel(null);
      setPickerNotes(''); setPickerRating(null);
      setContactName(''); setContactPhone(''); setContactInsurance(''); setContactEmail('');
      setPropertyYearBuilt(''); setPropertySqft(''); setPropertyRoofYear(''); setPropertyShingle('unknown');
      setPingOwnerSent(false);
      setServiceType('live'); setApptDate(null);
      setApptSlot(null); setSlotsUnavailable(false);
      await loadKnocks();

      // ALWAYS confirm. A silent success is what made a working booking read as
      // "nothing happened" during field testing.
      const when = new Date(confirmArgs.appointmentAt).toLocaleString('en-US', {
        weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
      });
      const calLine = booking.ok
        ? (confirmArgs.contactEmail
            ? '\nAdded to your calendar — the homeowner has been emailed an invite.'
            : '\nAdded to your calendar.')
        : '\nNot added to your calendar (the appointment is still saved).';

      if (confirmArgs.contactEmail && !booking.ok) {
        // Google didn't send an invite, so offer the manual draft instead.
        Alert.alert(
          `Scheduled ✓  ${when}`,
          `${calLine}\n\nSend the homeowner a confirmation email now?`,
          [
            { text: 'Later', style: 'cancel' },
            {
              text: 'Send',
              onPress: async () => {
                const opened = await openConfirmationDraft(confirmArgs);
                if (!opened) Alert.alert('No mail app', 'Could not open a mail composer on this device.');
              },
            },
          ]
        );
      } else {
        Alert.alert(`Scheduled ✓  ${when}`, calLine.trim());
      }
    } catch (err) {
      Alert.alert('Schedule failed', 'Could not save & schedule. Check your connection.');
      console.error('[Map] saveAndSchedule error:', err);
    } finally {
      setPingOwnerLoading(false);
    }
  };

  // Setter re-entry from the lab when a lead was returned (arch_soft).
  // recover (live re-ping) / arch_hard fire immediately; reschedule asks for a new time.
  const handleSetterReentry = (knock: Knock, action: string) => {
    const runReentry = async (appointmentAt?: string) => {
      const res = await SupabaseService.transitionLead(knock.id, action, { appointmentAt });
      if (!res.ok) { Alert.alert('Action failed', res.error || 'Could not update lead'); return; }
      setDetailVisible(false);
      await loadKnocks();
    };
    if (action === 'reschedule') {
      // Reuse the appt picker; require a future time, then submit.
      setReschedKnockId(knock.id);
      setShowReschedPicker(true);
      return;
    }
    if (action === 'arch_hard') {
      Alert.alert('Archive Lead 🪦', 'This kills the lead for this cycle. Are you sure?', [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Archive', style: 'destructive', onPress: () => runReentry() },
      ]);
      return;
    }
    runReentry(); // recover
  };

  const handleSaveContact = async () => {
    if (!detailKnock) return;
    setSavingContact(true);
    try {
      await SupabaseService.upsertContact(detailKnock.id, {
        name: contactName || undefined,
        phone: toE164(contactPhone) ?? (contactPhone || undefined),
        email: contactEmail.trim() || undefined,
        insurance_carrier: contactInsurance || undefined,
      });
      // Refresh contacts display
      const contacts = await SupabaseService.getContactsForKnock(detailKnock.id);
      setDetailContacts(contacts);
      setContactFormVisible(false);
    } catch (err) {
      Alert.alert('Error', 'Failed to save contact info.');
    } finally {
      setSavingContact(false);
    }
  };

  const handleAddressPress = (address: string) => {
    const encoded = encodeURIComponent(address);
    Alert.alert(address, undefined, [
      {
        // https form (not maps://) so it deep-links to Maps on device and falls
        // back to the web instead of dead-linking. dirflg=d == driving.
        text: 'Directions',
        onPress: () => Linking.openURL(`https://maps.apple.com/?daddr=${encoded}&dirflg=d`),
      },
      { text: 'Share / Copy', onPress: () => Share.share({ message: address }) },
      { text: 'Open on Redfin', onPress: () => Linking.openURL(`https://www.redfin.com/search#query=${encoded}`) },
      { text: 'Open on Zillow', onPress: () => Linking.openURL(`https://www.zillow.com/homes/${encoded}_rb/`) },
      { text: 'Cancel', style: 'cancel' },
    ]);
  };

  /** Rate from the detail sheet. Optimistic so the stars respond instantly;
   *  reverts and reports if the write is rejected (e.g. migration not applied). */
  const handleSetRating = async (rating: number | null) => {
    if (!detailKnock) return;
    const prev = detailKnock.rating ?? null;
    setDetailKnock({ ...detailKnock, rating: rating ?? undefined });
    setKnocks(list => list.map(k =>
      k.id === detailKnock.id ? { ...k, rating: rating ?? undefined } : k
    ));
    const res = await SupabaseService.setKnockRating(detailKnock.id, rating);
    if (!res.ok) {
      setDetailKnock(d => (d && d.id === detailKnock.id ? { ...d, rating: prev ?? undefined } : d));
      setKnocks(list => list.map(k =>
        k.id === detailKnock.id ? { ...k, rating: prev ?? undefined } : k
      ));
      Alert.alert('Could not save rating', res.error ?? 'Try again.');
    }
  };

  const handleSaveProperty = async () => {
    if (!detailKnock) return;
    setSavingProperty(true);
    try {
      const year = propertyYearBuilt ? parseInt(propertyYearBuilt, 10) : undefined;
      const sq = propertySqft ? parseInt(propertySqft, 10) : undefined;
      const roofYear = propertyRoofYear ? parseInt(propertyRoofYear, 10) : undefined;
      const shingle = propertyShingle !== 'unknown' ? propertyShingle : undefined;
      await SupabaseService.updateKnockProperty(detailKnock.id, {
        year_built: year,
        sqft: sq,
        roof_replaced_year: roofYear,
        shingle_type: shingle,
      });

      const updated: Knock = {
        ...detailKnock,
        year_built: year, sqft: sq,
        roof_replaced_year: roofYear, shingle_type: shingle,
      };
      setKnocks(prev => prev.map(k => (k.id === detailKnock.id ? updated : k)));
      // detailKnock is its OWN snapshot — updating only `knocks` left the open
      // sheet showing stale values, which is why entering roof age never moved
      // the rating.
      setDetailKnock(updated);
      await refreshDoorModel(updated);
      setPropertyFormVisible(false);
    } catch {
      Alert.alert('Error', 'Failed to save property details.');
    } finally {
      setSavingProperty(false);
    }
  };

  const handleDeleteKnock = () => {
    if (!detailKnock) return;
    Alert.alert(
      'Delete Knock',
      'This will permanently delete this knock and all its history. Continue?',
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Delete', style: 'destructive',
          onPress: async () => {
            try {
              await SupabaseService.deleteKnock(detailKnock.id);
              setKnocks(prev => prev.filter(k => k.id !== detailKnock.id));
              setDetailVisible(false);
            } catch {
              Alert.alert('Error', 'Failed to delete knock.');
            }
          },
        },
      ]
    );
  };

  const handleRelabel = () => {
    if (!detailKnock) return;
    setDetailVisible(false);
    setTimeout(() => {
      setPendingKnock(detailKnock);
      setPendingCoords({ lat: detailKnock.latitude, lng: detailKnock.longitude });
      setPickerNotes(detailKnock.notes ?? ''); setPickerRating(detailKnock.rating ?? null);
      setSelectedLabel(detailKnock.label);
      // Pre-fill address — no need to re-geocode
      setPendingAddress(detailKnock.address);
      setGeocodingAddress(false);
      setPickerTab('knock');
      // Pre-fill contact fields from loaded contacts
      const c = detailContacts[0];
      setContactName(c?.name ?? '');
      setContactPhone(c?.phone ?? '');
      setContactInsurance(c?.insurance_carrier ?? '');
      // Pre-fill property fields
      setPropertyYearBuilt(detailKnock.year_built ? String(detailKnock.year_built) : '');
      setPropertySqft(detailKnock.sqft ? String(detailKnock.sqft) : '');
      setPropertyRoofYear(detailKnock.roof_replaced_year ? String(detailKnock.roof_replaced_year) : '');
      setPropertyShingle((detailKnock.shingle_type as ShingleType) ?? 'unknown');
      loadPendingHail(detailKnock.latitude, detailKnock.longitude);
      setPickerVisible(true);
    }, 300);
  };

  // ── Label picker ──────────────────────────────────────────────────────────

  const handleLabelTap = (label: KnockOutcome) => {
    setSelectedLabel(label); // just highlights — does not save
  };

  const handleSaveKnock = async () => {
    if (!pendingCoords || !selectedLabel) return;
    setSavingKnock(true);

    try {
      let savedKnockId: string | undefined;

      if (pendingKnock) {
        // Re-label existing knock.
        savedKnockId = pendingKnock.id;

        // Paint the new label IMMEDIATELY. Previously this waited on the
        // server write plus the trailing loadKnocks() refetch, so on weak
        // signal the pin kept its old emoji for seconds — and if the write
        // failed outright the map never changed at all.
        const relabelled: Knock = {
          ...pendingKnock,
          label: selectedLabel,
          notes: pickerNotes || undefined,
          rating: pickerRating ?? undefined,
        };
        setKnocks(prev => prev.map(k => (k.id === pendingKnock.id ? relabelled : k)));
        if (detailKnock?.id === pendingKnock.id) setDetailKnock(relabelled);

        await SupabaseService.updateKnockLabel(
          pendingKnock.id, pendingKnock.label, selectedLabel, pickerNotes || undefined
        );
        if (contactName || contactPhone || contactEmail || contactInsurance) {
          await SupabaseService.upsertContact(pendingKnock.id, {
            name: contactName || undefined,
            phone: toE164(contactPhone) ?? (contactPhone || undefined),
            email: contactEmail.trim() || undefined,
            insurance_carrier: contactInsurance || undefined,
          });
        }
        if (propertyYearBuilt || propertySqft || propertyRoofYear || propertyShingle !== 'unknown') {
          await SupabaseService.updateKnockProperty(pendingKnock.id, {
            year_built: propertyYearBuilt ? parseInt(propertyYearBuilt, 10) : undefined,
            sqft: propertySqft ? parseInt(propertySqft, 10) : undefined,
            roof_replaced_year: propertyRoofYear ? parseInt(propertyRoofYear, 10) : undefined,
            shingle_type: propertyShingle !== 'unknown' ? propertyShingle : undefined,
          });
        }
      } else {
        // New knock — address already resolved from handleMapPress
        // Contact + property go WITH the knock in one local write. Calling
        // upsertContact separately would hit a foreign key to `knocks` that
        // does not exist yet when offline — the knock is local until it syncs.
        const savedKnock = await SupabaseService.saveKnock(
          {
            latitude: pendingCoords.lat,
            longitude: pendingCoords.lng,
            address: pendingAddress,
            label: selectedLabel,
            notes: pickerNotes || undefined,
            rating: pickerRating ?? undefined,
            knocked_at: new Date(),
            user_id: SupabaseService.getUserId() ?? undefined,
          },
          {
            contact: (contactName || contactPhone || contactEmail || contactInsurance)
              ? {
                  name: contactName || undefined,
                  phone: toE164(contactPhone) ?? (contactPhone || undefined),
                  email: contactEmail.trim() || undefined,
                  insurance_carrier: contactInsurance || undefined,
                }
              : undefined,
            property: (propertyYearBuilt || propertySqft || propertyRoofYear || propertyShingle !== 'unknown')
              ? {
                  year_built: propertyYearBuilt ? parseInt(propertyYearBuilt, 10) : undefined,
                  sqft: propertySqft ? parseInt(propertySqft, 10) : undefined,
                  roof_replaced_year: propertyRoofYear ? parseInt(propertyRoofYear, 10) : undefined,
                  shingle_type: propertyShingle !== 'unknown' ? propertyShingle : undefined,
                }
              : undefined,
          },
        );
        savedKnockId = savedKnock.id;
      }

      // Close knock session (non-blocking) — only releases on a successful save,
      // so a failed save keeps the door open and the picker up for retry.
      closeKnockSession(savedKnockId, selectedLabel);

      doorLockRef.current = false; // release the map lock
      setGateOpened(null);
      setHardOpenVisible(false);
      setPickerVisible(false);
      setSelectedLabel(null);
      setPickerNotes(''); setPickerRating(null);
      setContactName(''); setContactPhone(''); setContactInsurance(''); setContactEmail('');
      setPropertyYearBuilt(''); setPropertySqft(''); setPropertyRoofYear(''); setPropertyShingle('unknown');
      setPingOwnerSent(false);
      await loadKnocks();
    } catch (err) {
      Alert.alert('Error', 'Failed to save knock. Check your connection.');
      console.error('[Map] saveKnock error:', err);
      // Reconcile: the relabel above paints optimistically, so a failed write
      // would otherwise leave the map showing a label the server never got.
      // Re-reading restores truth (and falls back to cache when offline).
      loadKnocks().catch(() => {});
    } finally {
      setSavingKnock(false);
    }
  };

  // ── Storm handlers ────────────────────────────────────────────────────────

  const handleStormToggle = async (stormId: string, enabled: boolean) => {
    await MRMSService.toggleStorm(stormId, enabled);
    await loadHailData();
  };

  const handleStormDelete = async (stormId: string) => {
    await MRMSService.deleteStorm(stormId);
    await loadHailData();
  };

  const handleStormFocus = async (stormId: string) => {
    await loadHailData();
    const storms = await MRMSService.getActiveStorms();
    const storm = storms.find((s: any) => s.id === stormId && s.enabled);
    if (storm?.bounds) {
      mapRef.current?.fitToBounds(
        storm.bounds.north, storm.bounds.south,
        storm.bounds.east, storm.bounds.west
      );
    }
  };

  const handleAddressSelect = (address: string, lat: number, lng: number) => {
    mapRef.current?.centerOnLocation(lat, lng, 0.005);
    setSearchedPin({ lat, lng, address });
    setHailCardVisible(true);
  };

  const clearSearchedPin = () => {
    setSearchedPin(null);
    setHailCardVisible(false);
  };

  // ── Render ────────────────────────────────────────────────────────────────

  // Today-only field stats: Doors → Opened → Pipeline (scout isn't a door).
  const todayStats = React.useMemo(
    () => computeRangeStats(knocks, rangeWindow('today')),
    [knocks]
  );
  const rateBand = openRateBand(todayStats.openRate);
  // Pace: minutes affordable per remaining door. paceTick re-runs this as the
  // shift burns down even when no knock has been saved.
  const pace = React.useMemo(() => {
    const minsLeft = remainingShiftMinutes(new Date(), shifts);
    const doorsLeft = doorGoal - todayStats.doors;
    const budget = doorBudgetMinutes(doorsLeft, minsLeft);
    return { minsLeft, doorsLeft, budget, band: paceBand(budget) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [todayStats.doors, doorGoal, shifts, paceTick]);
  const phoneValid = isValidUSPhone(contactPhone);   // gates Ping/Schedule (F2d)

  // Which labels the current door may NOT take, and why. lead/follow_up need a
  // contact; the funnel is one-way (an inspected door can't drop back to lead).
  /**
   * Live susceptibility from whatever is entered RIGHT NOW. Deliberately
   * independent of contact info — the homeowner should be able to see this
   * before giving a name or number.
   */
  const livePreview = React.useMemo(() => {
    if (!pendingHailSizes) return null;
    const roofYear = propertyRoofYear ? parseInt(propertyRoofYear, 10) : undefined;
    const builtYear = propertyYearBuilt ? parseInt(propertyYearBuilt, 10) : undefined;
    const roof = deriveRoofAge(
      Number.isFinite(roofYear as number) ? roofYear : undefined,
      Number.isFinite(builtYear as number) ? builtYear : (pendingKnock?.year_built ?? undefined),
    );
    return assessSusceptibility({
      hailSizesInches: pendingHailSizes,
      roofAgeYears: roof.years,
      roofAgeIsEstimate: roof.isEstimate,
      shingleType: propertyShingle,
      markedNewRoof: selectedLabel === 'new_roof',
    });
  }, [pendingHailSizes, propertyRoofYear, propertyYearBuilt, propertyShingle, selectedLabel, pendingKnock]);

  const labelBlocks = React.useMemo(() => {
    const candidates = pendingKnock
      ? labsForRole(role)
      : gateOpened === 'no'
        ? NOT_OPENED_LABELS
        : OPENED_PICKER_LABELS.filter(l => labsForRole(role).includes(l));
    return blockedReasons(pendingKnock?.label ?? null, candidates, {
      hasName: contactName.trim().length > 0,
      hasPhone: phoneValid,
    });
  }, [pendingKnock, role, gateOpened, contactName, phoneValid]);

  // If an already-picked label becomes illegal (e.g. the phone was cleared after
  // choosing Lead), drop the selection rather than letting an invalid label reach
  // the save and corrupt the funnel data.
  useEffect(() => {
    if (selectedLabel && labelBlocks[selectedLabel]) setSelectedLabel(null);
  }, [labelBlocks, selectedLabel]);


  return (
    <View style={styles.container}>
      <NativeMap
        ref={mapRef}
        knocks={knocks}
        hailReports={hailReports}
        verifiedReports={verifiedReports}
        userLocation={userLocation}
        mapType={mapType}
        onMapPress={handleMapPress}
        onKnockPress={handleKnockPress}
        searchedPin={searchedPin}
        onSearchedPinPress={() => setHailCardVisible(true)}
      />

      {/* Stats bar — today's field stats (Doors → Opened → Pipeline) + pace */}
      <View style={styles.statsBar}>
        <View style={styles.statsRow}>
        <View style={styles.statItem}>
          <Text style={styles.statValue}>{todayStats.doors}</Text>
          <Text style={styles.statLabel}>Doors Today</Text>
        </View>
        <View style={styles.statDivider} />
        <View style={styles.statItem}>
          <Text style={styles.statValue}>
            {todayStats.opened}
            {todayStats.openRate != null && (
              <Text style={[styles.statRate, { color: rateBand.color }]}>
                {'  '}{Math.round(todayStats.openRate * 100)}%
              </Text>
            )}
          </Text>
          <Text style={styles.statLabel}>Opened</Text>
        </View>
        <View style={styles.statDivider} />
        <View style={styles.statItem}>
          <Text style={styles.statValue}>{todayStats.pipeline}</Text>
          <Text style={styles.statLabel}>Pipeline</Text>
        </View>
        </View>

        {/* Pace line — INSIDE the stats card on purpose. As a separate absolute
            overlay it sat under AddressSearchBar (top:80, zIndex:1000) and was
            invisible. In-flow here, nothing can paint over it. */}
        <TouchableOpacity style={styles.paceRow} onPress={() => setGoalSheetVisible(true)}>
          <Text style={styles.paceText}>
            <Text style={{ fontWeight: '800', color: '#111827' }}>
              {todayStats.doors}/{doorGoal}
            </Text>
            {'   '}
            {pace.budget !== null ? (
              <Text style={{ color: PACE_COLOR[pace.band], fontWeight: '800' }}>
                {pace.budget.toFixed(1)} min/door
              </Text>
            ) : pace.doorsLeft <= 0 ? (
              <Text style={{ color: PACE_COLOR.green, fontWeight: '800' }}>goal met ✓</Text>
            ) : (
              <Text style={{ color: '#6b7280', fontWeight: '800' }}>off shift</Text>
            )}
            {'   '}
            <Text style={{ color: '#6b7280' }}>{formatMinutes(pace.minsLeft)} left</Text>
            <Text style={styles.paceTapHint}>  ✎</Text>
          </Text>
        </TouchableOpacity>

        {pendingSync > 0 && (
          <View style={styles.pendingRow}>
            <Text style={styles.pendingText}>
              ⏳ {pendingSync} change{pendingSync === 1 ? '' : 's'} waiting to upload — saved on this phone
            </Text>
          </View>
        )}
      </View>

      {/* Address search */}
      <AddressSearchBar onAddressSelect={handleAddressSelect} />

      {/* Right buttons */}
      <View style={styles.rightButtonStack}>
        <NotifBell
          style={styles.actionButton}
          unreadCount={unreadCount}
          urgent={urgentUnread}
          onPress={openNotifications}
        />
        {hailReports.length > 0 && (
          <TouchableOpacity style={styles.actionButton} onPress={() => mapRef.current?.focusOnHail(hailReports.filter(r => !r.groundTruth))}>
            <Ionicons name="thunderstorm" size={24} color="#ef4444" />
          </TouchableOpacity>
        )}
        <TouchableOpacity style={styles.actionButton} onPress={() => setShowStormPanel(!showStormPanel)}>
          <Ionicons name="cloud" size={24} color="#1e40af" />
          {activeStorms.filter((s: any) => s.enabled).length > 0 && (
            <View style={styles.badge}>
              <Text style={styles.badgeText}>{activeStorms.filter((s: any) => s.enabled).length}</Text>
            </View>
          )}
        </TouchableOpacity>
        <TouchableOpacity style={styles.actionButton} onPress={() => navigation.navigate('StormSearch')}>
          <Ionicons name="search" size={24} color="#1e40af" />
        </TouchableOpacity>
      </View>

      {/* Left buttons */}
      <View style={styles.leftButtonStack}>
        <TouchableOpacity
          style={styles.actionButton}
          onPress={() => setMapType(t => t === 'standard' ? 'hybrid' : 'standard')}
        >
          <Text style={{ fontSize: 24 }}>{mapType === 'standard' ? '🗺️' : '🛰️'}</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.actionButton} onPress={loadKnocks}>
          <Ionicons name="refresh" size={24} color="#1e40af" />
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.actionButton}
          disabled={locating}
          onPress={async () => {
            setLocating(true);
            try {
              // Center on the FRESHLY fetched coords — not the userLocation state,
              // which is the stale closure value from the last render (centered
              // one tap behind / no-op when null).
              const loc = await LocationService.getCurrentLocation();
              if (loc) {
                const lat = loc.coords.latitude;
                const lng = loc.coords.longitude;
                setUserLocation({ lat, lng });
                mapRef.current?.centerOnLocation(lat, lng, 0.01);
              }
            } finally {
              setLocating(false);
            }
          }}
        >
          {locating
            ? <ActivityIndicator size="small" color="#1e40af" />
            : <Ionicons name="locate" size={24} color="#1e40af" />}
        </TouchableOpacity>
      </View>

      {/* Storm panel */}
      {showStormPanel && (
        <HailOverlay
          onStormToggle={handleStormToggle}
          onStormDelete={handleStormDelete}
          onStormFocus={handleStormFocus}
          onClose={() => setShowStormPanel(false)}
          dataSource={activeStorms.length > 0 ? activeStorms[0].source : undefined}
        />
      )}

      <NotifPanel
        visible={showNotificationLog}
        onClose={() => setShowNotificationLog(false)}
        onTeleport={(lat, lng, _knockId) => {
          setShowNotificationLog(false);
          mapRef.current?.centerOnLocation(lat, lng, 0.005);
        }}
      />

      {/* Searched-address storm card */}
      {searchedPin && hailCardVisible && (
        <View style={styles.hailCard}>
          <View style={styles.hailCardHeader}>
            <Text style={styles.hailCardAddress} numberOfLines={2}>
              📍 {searchedPin.address}
            </Text>
            <TouchableOpacity onPress={clearSearchedPin}>
              <Ionicons name="close-circle" size={22} color="#6b7280" />
            </TouchableOpacity>
          </View>
          <HailHistoryList
            lat={searchedPin.lat}
            lng={searchedPin.lng}
            onStormLoaded={loadHailData}
          />
        </View>
      )}

      {!pickerVisible && (
        <DoorTimerChip visible={timerVisible} onStop={cutDoorTimerShort} floating />
      )}


      {/* ── Today's door goal (override expires at midnight) ─────────────── */}
      <Modal
        visible={goalSheetVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setGoalSheetVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <TouchableOpacity style={styles.modalDismiss} onPress={() => setGoalSheetVisible(false)} />
          <View style={styles.goalSheet}>
            <View style={styles.pickerHandle} />
            <Text style={styles.goalTitle}>Today's door goal</Text>
            <Text style={styles.goalSub}>
              Just for today — tomorrow returns to the team default.
            </Text>
            <View style={styles.goalRow}>
              <TouchableOpacity
                style={styles.goalStep}
                onPress={() => { const n = Math.max(5, doorGoal - 5); setDoorGoal(n); setGoalOverride(n); }}
              >
                <Text style={styles.goalStepText}>−5</Text>
              </TouchableOpacity>
              <Text style={styles.goalValue}>{doorGoal}</Text>
              <TouchableOpacity
                style={styles.goalStep}
                onPress={() => { const n = Math.min(500, doorGoal + 5); setDoorGoal(n); setGoalOverride(n); }}
              >
                <Text style={styles.goalStepText}>+5</Text>
              </TouchableOpacity>
            </View>
            <TouchableOpacity style={styles.closeButton} onPress={() => setGoalSheetVisible(false)}>
              <Text style={styles.closeButtonText}>Done</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* ── "Opened?" Gate ──────────────────────────────────────────────── */}
      <Modal
        visible={hardOpenVisible}
        transparent
        animationType="slide"
        onRequestClose={() => { /* non-dismissable — must choose Yes / No / Wrong door */ }}
      >
        <View style={styles.modalBackdrop}>
          {/* Inert backdrop — no dismiss; the gate must be answered */}
          <View style={styles.modalDismiss} />
          <View style={styles.hardOpenSheet}>
            <View style={styles.pickerHandle} />
            <Text style={styles.hardOpenAddress} numberOfLines={2}>
              📍 {pendingAddress ?? (pendingCoords ? `${pendingCoords.lat.toFixed(4)}, ${pendingCoords.lng.toFixed(4)}` : '...')}
            </Text>
            <Text style={styles.hardOpenQuestion}>Opened?</Text>
            <TouchableOpacity
              style={styles.hardOpenYes}
              onPress={() => {
                setGateOpened('yes');
                if (pendingCoords) openKnockSession(pendingCoords.lat, pendingCoords.lng, true);
                DoorTimerService.start('conversation'); // they opened — 5 min
                setTimerVisible(true);
                if (pendingCoords) loadPendingHail(pendingCoords.lat, pendingCoords.lng);
                setPickerTab('knock');
                setHardOpenVisible(false);
                setPickerVisible(true);
              }}
            >
              <Text style={styles.hardOpenYesText}>Yes — door opened</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.hardOpenMaybe}
              onPress={() => {
                setGateOpened('no');
                if (pendingCoords) openKnockSession(pendingCoords.lat, pendingCoords.lng, false);
                // No alarm for a door that didn't open — nothing is holding you
                // there, you just walk. Only the shift pace applies.
                // Hail still loads: a curb-side roof assessment is exactly the
                // case where nobody answered.
                if (pendingCoords) loadPendingHail(pendingCoords.lat, pendingCoords.lng);
                setPickerTab('knock');
                setHardOpenVisible(false);
                setPickerVisible(true);
              }}
            >
              <Text style={styles.hardOpenMaybeText}>No — didn't open</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.hardOpenNo}
              onPress={() => {
                // Wrong door / mis-tap — release the lock, no session created.
                doorLockRef.current = false;
                setGateOpened(null);
                setPendingCoords(null);
                setHardOpenVisible(false);
              }}
            >
              <Text style={styles.hardOpenNoText}>Wrong door</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* ── Knock Sheet (create + update) ───────────────────────────────── */}
      <Modal
        visible={pickerVisible}
        transparent
        animationType="slide"
        onRequestClose={() => { if (pendingKnock) setPickerVisible(false); }} // gated new doors are non-dismissable
      >
        <KeyboardAvoidingView
          style={styles.modalBackdrop}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          {/* New (gated) doors: inert backdrop — must label to exit. Relabel: tap-away dismisses. */}
          {pendingKnock ? (
            <TouchableOpacity style={styles.modalDismiss} onPress={() => setPickerVisible(false)} />
          ) : (
            <View style={styles.modalDismiss} />
          )}

          <View style={styles.pickerSheet}>
            <View style={styles.pickerHandle} />

            {/* Door timer — IN FLOW, not an overlay. As an absolutely-positioned
                bar it covered the Save Knock button. */}
            <DoorTimerChip visible={timerVisible} onStop={cutDoorTimerShort} />

            {/* Address row — always visible above tabs */}
            {geocodingAddress ? (
              <Text style={styles.pickerAddressLoading}>Getting address…</Text>
            ) : pendingAddress ? (
              <TouchableOpacity onPress={() => handleAddressPress(pendingAddress)}>
                <Text style={styles.pickerAddressLink}>📍  {pendingAddress}</Text>
              </TouchableOpacity>
            ) : pendingCoords ? (
              <Text style={styles.pickerAddressLoading}>
                📍  {pendingCoords.lat.toFixed(5)}, {pendingCoords.lng.toFixed(5)}
              </Text>
            ) : null}

            {/* Segmented control — Contact tab hidden when the door didn't open (no one to capture) */}
            {gateOpened !== 'no' && (
              <View style={styles.pickerTabBar}>
                <TouchableOpacity
                  style={[styles.pickerTabBtn, pickerTab === 'knock' && styles.pickerTabBtnActive]}
                  onPress={() => setPickerTab('knock')}
                >
                  <Text style={[styles.pickerTabText, pickerTab === 'knock' && styles.pickerTabTextActive]}>
                    🏠  Knock
                  </Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.pickerTabBtn, pickerTab === 'contact' && styles.pickerTabBtnActive]}
                  onPress={() => setPickerTab('contact')}
                >
                  <Text style={[styles.pickerTabText, pickerTab === 'contact' && styles.pickerTabTextActive]}>
                    👤  Contact
                  </Text>
                </TouchableOpacity>
              </View>
            )}

            {/* Scrollable tab content */}
            <ScrollView
              showsVerticalScrollIndicator={false}
              keyboardShouldPersistTaps="handled"
              style={styles.pickerTabContent}
            >
              {pickerTab === 'knock' ? (
                <>
                  {pendingKnock && (
                    <Text style={styles.pickerCurrent}>
                      Current: {KNOCK_OUTCOME_EMOJI[pendingKnock.label]} {KNOCK_OUTCOME_LABEL[pendingKnock.label]}
                    </Text>
                  )}

                  <View style={styles.labelGrid}>
                    {(pendingKnock
                      ? labsForRole(role)                        // relabel: role-scoped labels
                      : gateOpened === 'no'
                        ? NOT_OPENED_LABELS                      // didn't open (all setter-allowed)
                        : OPENED_PICKER_LABELS.filter(l => labsForRole(role).includes(l)) // opened, role-scoped
                    ).map(label => (
                      <TouchableOpacity
                        key={label}
                        style={[
                          styles.labelButton,
                          selectedLabel === label && styles.labelButtonSelected,
                          labelBlocks[label] && styles.labelButtonBlocked,
                        ]}
                        onPress={() => handleLabelTap(label)}
                        disabled={savingKnock || !!labelBlocks[label]}
                      >
                        <Text style={[styles.labelEmoji, labelBlocks[label] && styles.labelDimmed]}>
                          {KNOCK_OUTCOME_EMOJI[label]}
                        </Text>
                        <Text style={[
                          styles.labelText,
                          selectedLabel === label && styles.labelTextSelected,
                          labelBlocks[label] && styles.labelDimmed,
                        ]}>
                          {KNOCK_OUTCOME_LABEL[label]}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>

                  {/* Say WHY a label is greyed out. The contact fields live on
                      the other tab, so a silently dead button at a door would be
                      unexplainable from here. */}
                  {Object.keys(labelBlocks).length > 0 && (
                    <View style={styles.labelBlockNote}>
                      {Object.entries(labelBlocks).map(([label, reason]) => (
                        <Text key={label} style={styles.labelBlockText}>
                          {KNOCK_OUTCOME_EMOJI[label as KnockOutcome]} {KNOCK_OUTCOME_LABEL[label as KnockOutcome]} — {reason}
                        </Text>
                      ))}
                    </View>
                  )}

                  <View style={styles.ratingRow}>
                    <Text style={styles.ratingLabel}>RATING</Text>
                    <StarRating value={pickerRating} onChange={setPickerRating} size={26} showValue />
                  </View>

                  <TextInput
                    style={[styles.notesInput, { marginBottom: 8 }]}
                    placeholder="Add a note (optional)"
                    placeholderTextColor="#9ca3af"
                    value={pickerNotes}
                    onChangeText={setPickerNotes}
                    multiline
                    numberOfLines={2}
                  />

                  {/* ROOF — on the KNOCK tab, not behind the Contact tab.
                      These are curb-side observations you make by looking, and
                      the owner needs to show the rating to a homeowner BEFORE
                      they have given a name or number. Previously they sat
                      under HOMEOWNER INFO, which also made them unreachable
                      entirely on a door that never opened. */}
                  <Text style={styles.pickerSectionTitle}>ROOF</Text>
                  <TextInput
                    style={[styles.contactInput, { marginBottom: 6 }]}
                    placeholder="Roof last replaced (year) — optional"
                    placeholderTextColor="#9ca3af"
                    value={propertyRoofYear}
                    onChangeText={setPropertyRoofYear}
                    keyboardType="number-pad"
                  />
                  <View style={styles.shingleRow}>
                    {(['3tab', 'architectural', 'class4', 'unknown'] as ShingleType[]).map(t => (
                      <TouchableOpacity
                        key={t}
                        style={[styles.shingleChip, propertyShingle === t && styles.shingleChipOn]}
                        onPress={() => setPropertyShingle(t)}
                      >
                        <Text style={[styles.shingleText, propertyShingle === t && styles.shingleTextOn]}>
                          {t === '3tab' ? '3-Tab' : t === 'architectural' ? 'Arch' : t === 'class4' ? 'Class 4' : '?'}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>

                  {/* Live rating — recomputes from the inputs above as they
                      change, so it can be shown at the door immediately. */}
                  {livePreview && (
                    <View style={styles.previewBox}>
                      <View style={styles.damageRow}>
                        <View style={[styles.damagePill, { backgroundColor: BAND_COLOR[livePreview.band] }]}>
                          <Text style={styles.damagePillText}>
                            {BAND_LABEL[livePreview.band]} {livePreview.index}
                          </Text>
                        </View>
                        <Text style={styles.damageReasons} numberOfLines={3}>
                          {livePreview.reasons.join(' · ')}
                        </Text>
                      </View>
                      <Text style={styles.damageCaveat}>
                        Susceptibility index — a targeting aid, not a probability or an inspection.
                      </Text>
                    </View>
                  )}
                  {pendingHailLoading && (
                    <Text style={styles.previewLoading}>Checking this address's hail history…</Text>
                  )}
                </>
              ) : (
                <>
                  <Text style={styles.pickerSectionTitle}>HOMEOWNER INFO</Text>
                  <TextInput
                    style={styles.contactInput}
                    placeholder="Name"
                    placeholderTextColor="#9ca3af"
                    value={contactName}
                    onChangeText={setContactName}
                    autoCapitalize="words"
                  />
                  <TextInput
                    style={[styles.contactInput, contactPhone.trim().length > 0 && !phoneValid && styles.contactInputInvalid]}
                    placeholder="Phone"
                    placeholderTextColor="#9ca3af"
                    value={contactPhone}
                    onChangeText={t => setContactPhone(formatAsYouTypeUS(t))}
                    keyboardType="phone-pad"
                  />
                  {contactPhone.trim().length > 0 && (
                    <Text style={phoneValid ? styles.phoneHintOk : styles.phoneHintBad}>
                      {phoneValid ? '✓ Valid US number' : 'Enter a valid US phone number'}
                    </Text>
                  )}
                  {/* Service type — only for NEW doors (not relabel). After name + VALID phone. */}
                  {!pendingKnock && contactName.trim() && phoneValid && (
                    <>
                      <View style={styles.serviceTypeBar}>
                        <TouchableOpacity
                          style={[styles.serviceTypeBtn, serviceType === 'live' && styles.serviceTypeBtnActive]}
                          onPress={() => setServiceType('live')}
                        >
                          <Text style={[styles.serviceTypeText, serviceType === 'live' && styles.serviceTypeTextActive]}>🔔 Live</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          style={[styles.serviceTypeBtn, serviceType === 'scheduled' && styles.serviceTypeBtnActive]}
                          onPress={() => setServiceType('scheduled')}
                        >
                          <Text style={[styles.serviceTypeText, serviceType === 'scheduled' && styles.serviceTypeTextActive]}>📅 Scheduled</Text>
                        </TouchableOpacity>
                      </View>

                      {serviceType === 'live' ? (
                        <TouchableOpacity
                          style={[styles.pingOwnerButton, pingOwnerSent && styles.pingOwnerButtonDisabled]}
                          onPress={handleSaveAndPing}
                          disabled={pingOwnerLoading || pingOwnerSent}
                        >
                          {pingOwnerLoading
                            ? <ActivityIndicator color="white" size="small" />
                            : <Text style={styles.pingOwnerButtonText}>
                                {pingOwnerSent ? '✓ Owner Pinged' : '🔔 Ping Owner — Live Inspection'}
                              </Text>}
                        </TouchableOpacity>
                      ) : (
                        <>
                          {!slotsUnavailable && (
                            <SlotPicker
                              selected={apptSlot}
                              onSelect={slot => {
                                setApptSlot(slot);
                                setApptDate(new Date(slot.startISO)); // drives the existing save path
                              }}
                              onUnavailable={() => setSlotsUnavailable(true)}
                            />
                          )}
                          {slotsUnavailable && (
                          <TouchableOpacity style={styles.apptPickerBtn} onPress={() => {
                            // Seed the default so the displayed time is actually
                            // committed — the picker previously showed a time it
                            // had never saved, leaving the button silently dead.
                            if (!apptDate) setApptDate(new Date(Date.now() + 24 * 60 * 60 * 1000));
                            setShowApptPicker(true);
                          }}>
                            <Text style={styles.apptPickerText}>
                              {apptDate ? `📅 ${apptDate.toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}` : '📅 Pick appointment time'}
                            </Text>
                          </TouchableOpacity>
                          )}
                          {slotsUnavailable && showApptPicker && (
                            <DateTimePicker
                              value={apptDate ?? new Date(Date.now() + 24 * 60 * 60 * 1000)}
                              mode="datetime"
                              minimumDate={new Date()}
                              onChange={(_e, d) => {
                                setShowApptPicker(Platform.OS === 'ios');
                                if (d) setApptDate(d);
                              }}
                            />
                          )}
                          <TouchableOpacity
                            style={[styles.pingOwnerButton, !apptDate && styles.pingOwnerButtonDisabled]}
                            onPress={handleSaveAndSchedule}
                            disabled={!apptDate || pingOwnerLoading}
                          >
                            {pingOwnerLoading
                              ? <ActivityIndicator color="white" size="small" />
                              : <Text style={styles.pingOwnerButtonText}>📅 Schedule Inspection</Text>}
                          </TouchableOpacity>
                          <Text style={styles.glowHint}>✨ Ask the homeowner to confirm the email/text they'll receive.</Text>
                        </>
                      )}
                    </>
                  )}
                  <TextInput
                    style={styles.contactInput}
                    placeholder="Email (for the confirmation)"
                    placeholderTextColor="#9ca3af"
                    value={contactEmail}
                    onChangeText={setContactEmail}
                    keyboardType="email-address"
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                  <TextInput
                    style={styles.contactInput}
                    placeholder="Insurance Carrier"
                    placeholderTextColor="#9ca3af"
                    value={contactInsurance}
                    onChangeText={setContactInsurance}
                    autoCapitalize="words"
                  />

                  <Text style={[styles.pickerSectionTitle, { marginTop: 8 }]}>PROPERTY DETAILS</Text>
                  <TextInput
                    style={styles.contactInput}
                    placeholder="Year Built (e.g. 1994)"
                    placeholderTextColor="#9ca3af"
                    value={propertyYearBuilt}
                    onChangeText={setPropertyYearBuilt}
                    keyboardType="number-pad"
                  />
                  <TextInput
                    style={styles.contactInput}
                    placeholder="Square Footage (e.g. 1840)"
                    placeholderTextColor="#9ca3af"
                    value={propertySqft}
                    onChangeText={setPropertySqft}
                    keyboardType="number-pad"
                  />
                </>
              )}
            </ScrollView>

            {/* Save + Cancel — pinned outside scroll, always visible */}
            <TouchableOpacity
              style={[
                styles.saveButton,
                (!selectedLabel || savingKnock) && styles.saveButtonDisabled,
              ]}
              onPress={handleSaveKnock}
              disabled={!selectedLabel || savingKnock}
            >
              {savingKnock
                ? <ActivityIndicator color="white" />
                : <Text style={styles.saveButtonText}>Save Knock</Text>
              }
            </TouchableOpacity>

            {/* Cancel only when relabeling. A gated new door must end in a label —
                the misfire escape is the gate's "Wrong door" (pre-commit). */}
            {pendingKnock && (
              <TouchableOpacity
                style={[styles.closeButton, { marginBottom: 8 }]}
                onPress={() => {
                  setPickerVisible(false);
                  setSelectedLabel(null);
                  setPickerNotes(''); setPickerRating(null);
                }}
              >
                <Text style={styles.closeButtonText}>Cancel</Text>
              </TouchableOpacity>
            )}
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* ── Knock Detail Sheet ───────────────────────────────────────────── */}
      <Modal
        visible={detailVisible}
        transparent
        animationType="slide"
        onRequestClose={() => setDetailVisible(false)}
      >
        <View style={styles.modalBackdrop}>
          <TouchableOpacity style={styles.modalDismiss} onPress={() => setDetailVisible(false)} />

          <View style={styles.detailSheet}>
            <View style={styles.pickerHandle} />

            {/* SCROLLABLE body. The sheet is bottom-anchored in a flex column,
                so without a bounded height + scroll it simply grew past the top
                of the screen as content was added (hail stats, damage band,
                outcome buttons) — pushing the handle, address and notes off
                the top where they could not be reached. pickerSheet already
                had maxHeight + ScrollView; this one never did. */}
            <ScrollView
              style={styles.detailScroll}
              contentContainerStyle={styles.detailScrollContent}
              showsVerticalScrollIndicator={true}
              keyboardShouldPersistTaps="handled"
            >
            {detailKnock && (
              <>
                {/* Header: emoji + label + address */}
                <View style={styles.detailLabelRow}>
                  <Text style={styles.detailEmoji}>
                    {KNOCK_OUTCOME_EMOJI[detailKnock.label]}
                  </Text>
                  <View style={{ flex: 1, marginLeft: 12 }}>
                    <Text style={styles.detailLabelName}>
                      {KNOCK_OUTCOME_LABEL[detailKnock.label]}
                    </Text>
                    {detailKnock.address ? (
                    <TouchableOpacity onPress={() => handleAddressPress(detailKnock.address!)}>
                      <Text style={styles.detailAddressLink} numberOfLines={1}>
                        {detailKnock.address}
                      </Text>
                    </TouchableOpacity>
                  ) : (
                    <Text style={styles.detailAddress} numberOfLines={1}>
                      {`${detailKnock.latitude.toFixed(5)}, ${detailKnock.longitude.toFixed(5)}`}
                    </Text>
                  )}
                  </View>
                </View>

                {/* KNOCK AGAIN — the primary action on a repeat door, placed
                    above everything else because for a "no home" the answer is
                    almost always "came back, still nobody". Deliberately NOT a
                    peer of Relabel further down: relabelling is the rare case,
                    tallying is the common one, and burying the common action
                    behind a scroll is what made people relabel instead. */}
                <TouchableOpacity
                  style={styles.reknockButton}
                  onPress={handleReknock}
                  disabled={reknocking}
                >
                  {reknocking ? (
                    <ActivityIndicator color="white" size="small" />
                  ) : (
                    <Text style={styles.reknockButtonText}>
                      ➕  Knocked again
                      {(detailKnock.attempt_count ?? 1) > 1
                        ? `  ·  ${detailKnock.attempt_count} attempts so far`
                        : ''}
                    </Text>
                  )}
                </TouchableOpacity>

                {/* Meta: first knock, attempts, most recent */}
                <View style={styles.detailMetaRow}>
                  <Text style={styles.detailMeta}>
                    {(detailKnock.attempt_count ?? 1) > 1 ? 'First: ' : ''}
                    {formatDate(detailKnock.knocked_at)}
                  </Text>
                  {(detailKnock.attempt_count ?? 1) > 1 && detailKnock.last_knocked_at && (
                    <Text style={styles.detailMetaBadge}>
                      Last: {formatDate(detailKnock.last_knocked_at)}
                    </Text>
                  )}
                  {detailKnock.storm_date && (
                    <Text style={styles.detailMetaBadge}>
                      Storm: {detailKnock.storm_date}
                    </Text>
                  )}
                  {detailKnock.date_of_loss && (
                    <Text style={styles.detailMetaBadge}>
                      📅 DOL: {detailKnock.date_of_loss}
                    </Text>
                  )}
                </View>

                {/* Notes — moved ABOVE Hail History on purpose. Long-pressing a
                    pin to peek can't work (the native annotation view swallows
                    the gesture; see NativeMap), so a single tap landing you
                    straight on the notes is the reliable read path. */}
                {/* Rating lives WITH the notes: they're the two signals the
                    Revisit queue ranks on, so they're read and edited together.
                    Shown even with no note, so a door can be rated on sight. */}
                <View style={styles.detailNotesBox}>
                  <View style={styles.ratingRow}>
                    <Text style={styles.detailNotesLabel}>RATING</Text>
                    <StarRating
                      value={detailKnock.rating ?? null}
                      onChange={handleSetRating}
                      size={26}
                      showValue
                    />
                  </View>
                  {detailKnock.notes ? (
                    <>
                      <Text style={[styles.detailNotesLabel, { marginTop: 8 }]}>📝 NOTES</Text>
                      <Text style={styles.detailNotesText}>{detailKnock.notes}</Text>
                    </>
                  ) : null}
                </View>

                {/* Hail history — uploaded storms that hit this address (live lookup) */}
                <View style={styles.contactSection}>
                  <Text style={styles.historySectionTitle}>Hail History</Text>

                  {doorStats && (
                    <Text style={styles.doorStatsLine}>{summarizeStats(doorStats)}</Text>
                  )}

                  {doorSusceptibility && (
                    <>
                      <View style={styles.damageRow}>
                        <View style={[styles.damagePill, { backgroundColor: BAND_COLOR[doorSusceptibility.band] }]}>
                          <Text style={styles.damagePillText}>
                            {BAND_LABEL[doorSusceptibility.band]} {doorSusceptibility.index}
                          </Text>
                        </View>
                        <Text style={styles.damageReasons} numberOfLines={3}>
                          {doorSusceptibility.reasons.join(' · ')}
                        </Text>
                      </View>
                      <Text style={styles.damageCaveat}>
                        Susceptibility index 0–100 from impact energy vs modelled roof resistance
                        (age, shingle type, prior sub-severe hail). A targeting aid — not a
                        probability, and not a substitute for an inspection.
                      </Text>
                      {detailKnock && (
                        <View style={styles.obsRow}>
                          <Text style={styles.obsPrompt}>Inspected it? Record the outcome:</Text>
                          <TouchableOpacity
                            style={[styles.obsBtn, styles.obsBtnYes]}
                            onPress={() => recordObservation(true)}
                          >
                            <Text style={styles.obsBtnText}>Damage found</Text>
                          </TouchableOpacity>
                          <TouchableOpacity
                            style={styles.obsBtn}
                            onPress={() => recordObservation(false)}
                          >
                            <Text style={styles.obsBtnText}>No damage</Text>
                          </TouchableOpacity>
                        </View>
                      )}
                    </>
                  )}

                  <HailHistoryList
                    lat={detailKnock.latitude}
                    lng={detailKnock.longitude}
                    onStormLoaded={loadHailData}
                  />
                </View>

                {/* Homeowner Info */}
                <View style={styles.contactSection}>
                  <Text style={styles.historySectionTitle}>Homeowner Info</Text>

                  {!contactFormVisible ? (
                    // Display mode
                    detailContacts.length > 0 && (detailContacts[0].name || detailContacts[0].phone || detailContacts[0].insurance_carrier) ? (
                      <View style={styles.contactDisplay}>
                        {detailContacts[0].name ? (
                          <Text style={styles.contactDisplayRow}>👤  {detailContacts[0].name}</Text>
                        ) : null}
                        {detailContacts[0].phone ? (
                          <Text style={styles.contactDisplayRow}>📞  {detailContacts[0].phone}</Text>
                        ) : null}
                        {detailContacts[0].insurance_carrier ? (
                          <Text style={styles.contactDisplayRow}>🏢  {detailContacts[0].insurance_carrier}</Text>
                        ) : null}
                        <TouchableOpacity onPress={() => setContactFormVisible(true)}>
                          <Text style={styles.contactEditLink}>Edit</Text>
                        </TouchableOpacity>
                      </View>
                    ) : (
                      <TouchableOpacity style={styles.addContactButton} onPress={() => setContactFormVisible(true)}>
                        <Text style={styles.addContactButtonText}>+ Add Contact Info</Text>
                      </TouchableOpacity>
                    )
                  ) : (
                    // Edit mode
                    <View>
                      <TextInput
                        style={styles.contactInput}
                        placeholder="Homeowner Name"
                        placeholderTextColor="#9ca3af"
                        value={contactName}
                        onChangeText={setContactName}
                        autoCapitalize="words"
                      />
                      <TextInput
                        style={[styles.contactInput, contactPhone.trim().length > 0 && !phoneValid && styles.contactInputInvalid]}
                        placeholder="Phone Number"
                        placeholderTextColor="#9ca3af"
                        value={contactPhone}
                        onChangeText={t => setContactPhone(formatAsYouTypeUS(t))}
                        keyboardType="phone-pad"
                      />
                      {contactPhone.trim().length > 0 && (
                        <Text style={phoneValid ? styles.phoneHintOk : styles.phoneHintBad}>
                          {phoneValid ? '✓ Valid US number' : 'Enter a valid US phone number'}
                        </Text>
                      )}
                      <TouchableOpacity
                        style={[
                          styles.pingOwnerButton,
                          (!phoneValid || pingOwnerSent) && styles.pingOwnerButtonDisabled,
                        ]}
                        onPress={() => { if (detailKnock) handlePingLead(detailKnock.id); }}
                        disabled={!contactName.trim() || !phoneValid || pingOwnerLoading || pingOwnerSent}
                      >
                        {pingOwnerLoading
                          ? <ActivityIndicator color="white" size="small" />
                          : <Text style={styles.pingOwnerButtonText}>
                              {pingOwnerSent ? '✓ Owner Pinged' : '🔔 Ping Owner — Live Inspection'}
                            </Text>
                        }
                      </TouchableOpacity>
                      <TextInput
                        style={styles.contactInput}
                        placeholder="Insurance Carrier"
                        placeholderTextColor="#9ca3af"
                        value={contactInsurance}
                        onChangeText={setContactInsurance}
                        autoCapitalize="words"
                      />
                      <View style={styles.contactFormActions}>
                        <TouchableOpacity
                          style={styles.contactSaveButton}
                          onPress={handleSaveContact}
                          disabled={savingContact}
                        >
                          {savingContact
                            ? <ActivityIndicator color="white" size="small" />
                            : <Text style={styles.contactSaveButtonText}>Save</Text>
                          }
                        </TouchableOpacity>
                        <TouchableOpacity onPress={() => setContactFormVisible(false)}>
                          <Text style={styles.contactCancelText}>Cancel</Text>
                        </TouchableOpacity>
                      </View>
                    </View>
                  )}
                </View>

                {/* History */}
                {detailLoading ? (
                  <ActivityIndicator style={{ marginVertical: 16 }} color="#1e40af" />
                ) : detailHistory && detailHistory.length > 0 ? (
                  <View style={styles.historySection}>
                    <Text style={styles.historySectionTitle}>Label History</Text>
                    <ScrollView style={{ maxHeight: 160 }}>
                      {detailHistory.map((entry, i) => (
                        <View key={i} style={styles.detailHistoryRow}>
                          <Text style={styles.detailHistoryChange}>
                            {KNOCK_OUTCOME_EMOJI[entry.previous_label]} {KNOCK_OUTCOME_LABEL[entry.previous_label]}
                            {'  →  '}
                            {KNOCK_OUTCOME_EMOJI[entry.new_label]} {KNOCK_OUTCOME_LABEL[entry.new_label]}
                          </Text>
                          <Text style={styles.detailHistoryDate}>
                            {formatDate(entry.changed_at)}
                          </Text>
                          {entry.notes ? (
                            <Text style={styles.detailHistoryNotes}>{entry.notes}</Text>
                          ) : null}
                        </View>
                      ))}
                    </ScrollView>
                  </View>
                ) : null}

                {/* Property Details */}
                <View style={styles.contactSection}>
                  <Text style={styles.historySectionTitle}>Property Details</Text>
                  {!propertyFormVisible ? (
                    detailKnock.year_built || detailKnock.sqft || detailKnock.roof_replaced_year || detailKnock.shingle_type ? (
                      <View style={styles.contactDisplay}>
                        <Text style={styles.contactDisplayRow}>
                          {[
                            detailKnock.year_built ? `📅 Built: ${detailKnock.year_built}` : null,
                            detailKnock.sqft ? `📐 ${detailKnock.sqft.toLocaleString()} sqft` : null,
                            detailKnock.roof_replaced_year ? `🏠 Roof: ${detailKnock.roof_replaced_year}` : null,
                            detailKnock.shingle_type ? SHINGLE_LABEL[detailKnock.shingle_type as ShingleType] : null,
                          ].filter(Boolean).join('   ·   ')}
                        </Text>
                        <TouchableOpacity onPress={() => { seedPropertyForm(); setPropertyFormVisible(true); }}>
                          <Text style={styles.contactEditLink}>Edit</Text>
                        </TouchableOpacity>
                      </View>
                    ) : (
                      <TouchableOpacity
                        style={styles.addContactButton}
                        onPress={() => { seedPropertyForm(); setPropertyFormVisible(true); }}
                      >
                        <Text style={styles.addContactButtonText}>+ Add Property Details</Text>
                      </TouchableOpacity>
                    )
                  ) : (
                    <View>
                      <TextInput
                        style={styles.contactInput}
                        placeholder="Year Built (e.g. 1994)"
                        placeholderTextColor="#9ca3af"
                        value={propertyYearBuilt}
                        onChangeText={setPropertyYearBuilt}
                        keyboardType="number-pad"
                      />
                      <TextInput
                        style={styles.contactInput}
                        placeholder="Square Footage (e.g. 1840)"
                        placeholderTextColor="#9ca3af"
                        value={propertySqft}
                        onChangeText={setPropertySqft}
                        keyboardType="number-pad"
                      />
                      <TextInput
                        style={styles.contactInput}
                        placeholder="Roof last replaced (year)"
                        placeholderTextColor="#9ca3af"
                        value={propertyRoofYear}
                        onChangeText={setPropertyRoofYear}
                        keyboardType="number-pad"
                      />
                      <View style={styles.shingleRow}>
                        {(['3tab', 'architectural', 'class4', 'unknown'] as ShingleType[]).map(t => (
                          <TouchableOpacity
                            key={t}
                            style={[styles.shingleChip, propertyShingle === t && styles.shingleChipOn]}
                            onPress={() => setPropertyShingle(t)}
                          >
                            <Text style={[styles.shingleText, propertyShingle === t && styles.shingleTextOn]}>
                              {t === '3tab' ? '3-Tab' : t === 'architectural' ? 'Arch' : t === 'class4' ? 'Class 4' : '?'}
                            </Text>
                          </TouchableOpacity>
                        ))}
                      </View>
                      <Text style={styles.roofHint}>
                        Roof age and shingle type feed the damage rating above.
                      </Text>
                      <View style={styles.contactFormActions}>
                        <TouchableOpacity
                          style={styles.contactSaveButton}
                          onPress={handleSaveProperty}
                          disabled={savingProperty}
                        >
                          {savingProperty
                            ? <ActivityIndicator color="white" size="small" />
                            : <Text style={styles.contactSaveButtonText}>Save</Text>
                          }
                        </TouchableOpacity>
                        <TouchableOpacity onPress={() => setPropertyFormVisible(false)}>
                          <Text style={styles.contactCancelText}>Cancel</Text>
                        </TouchableOpacity>
                      </View>
                    </View>
                  )}
                </View>

                {/* Roof measurements — on-demand takeoff (each order ~10¢) */}
                <RoofTakeoffCard knock={detailKnock} />

                {/* Lifecycle status + role-legal actions (in-flight leads) */}
                {detailKnock.status && (
                  <View style={styles.leadStatusBox}>
                    <View style={[styles.leadPill, { backgroundColor: STATUS_COLOR[detailKnock.status as LeadStatus] }]}>
                      <Text style={styles.leadPillText}>{STATUS_LABEL[detailKnock.status as LeadStatus]}</Text>
                    </View>
                    {detailKnock.appointment_at && (
                      <Text style={styles.apptMeta}>
                        📅 {new Date(detailKnock.appointment_at).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                      </Text>
                    )}
                    {/* Setter's quantized re-entry: only when the runner RETURNED it (arch_soft). */}
                    {role === 'member' && detailKnock.status === 'arch_soft' ? (
                      <View style={styles.reentryRow}>
                        {setterReentryActions(detailKnock.service_type).map(opt => (
                          <TouchableOpacity
                            key={opt.action}
                            style={[styles.reentryBtn, opt.destructive && styles.reentryBtnKill]}
                            onPress={() => handleSetterReentry(detailKnock, opt.action)}
                          >
                            <Text style={[styles.reentryBtnText, opt.destructive && styles.reentryBtnKillText]}>
                              {opt.emoji} {opt.label}
                            </Text>
                          </TouchableOpacity>
                        ))}
                      </View>
                    ) : (
                      // Runner actions (and setter nudge handled inside the menu's legalActions)
                      <LeadActionMenu
                        knockId={detailKnock.id}
                        status={detailKnock.status as LeadStatus}
                        role={role}
                        onTransitioned={async () => { setDetailVisible(false); await loadKnocks(); }}
                      />
                    )}
                    {showReschedPicker && (
                      <DateTimePicker
                        value={new Date(Date.now() + 24 * 60 * 60 * 1000)}
                        mode="datetime"
                        minimumDate={new Date()}
                        onChange={async (_e, d) => {
                          setShowReschedPicker(false);
                          if (d && reschedKnockId) {
                            if (d.getTime() <= Date.now()) { Alert.alert('Pick a future time'); return; }
                            const res = await SupabaseService.transitionLead(reschedKnockId, 'reschedule', { appointmentAt: d.toISOString() });
                            if (!res.ok) { Alert.alert('Reschedule failed', res.error || 'Try again'); return; }
                            setReschedKnockId(null);
                            setDetailVisible(false);
                            await loadKnocks();
                          }
                        }}
                      />
                    )}
                  </View>
                )}

                {/* Actions — Re-label only when NOT in an active lifecycle */}
                {!detailKnock.status && (
                  <TouchableOpacity style={styles.relabelButton} onPress={handleRelabel}>
                    <Text style={styles.relabelButtonText}>Re-label</Text>
                  </TouchableOpacity>
                )}
                <TouchableOpacity
                  style={styles.followUpButton}
                  onPress={() => Alert.alert('Coming Soon', 'Appointment scheduling will be available in a future update.')}
                >
                  <Text style={styles.followUpButtonText}>📅  Schedule Follow-up</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.closeButton} onPress={() => setDetailVisible(false)}>
                  <Text style={styles.closeButtonText}>Close</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.deleteKnockButton} onPress={handleDeleteKnock}>
                  <Text style={styles.deleteKnockButtonText}>Delete Knock</Text>
                </TouchableOpacity>
              </>
            )}
            </ScrollView>
          </View>
        </View>
      </Modal>
    </View>
  );
}

function formatDate(date: Date | string): string {
  const d = date instanceof Date ? date : new Date(date);
  return d.toLocaleString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true,
  });
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  hailCard: {
    position: 'absolute',
    bottom: 24,
    left: 16,
    right: 16,
    backgroundColor: 'white',
    borderRadius: 16,
    padding: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.15,
    shadowRadius: 8,
    elevation: 6,
  },
  hailCardHeader: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    marginBottom: 4,
  },
  hailCardAddress: {
    flex: 1,
    fontSize: 14,
    fontWeight: '600',
    color: '#111827',
    marginRight: 8,
  },
  statsRow: { flexDirection: 'row', alignItems: 'center' },
  pendingRow: {
    marginTop: 6, marginHorizontal: 12, paddingTop: 6,
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#e5e7eb',
  },
  pendingText: { fontSize: 11, color: '#b45309', textAlign: 'center', fontWeight: '600' },
  roofHint: { fontSize: 10, color: '#9ca3af', marginBottom: 8, paddingHorizontal: 2 },
  doorStatsLine: { fontSize: 12, color: '#374151', marginBottom: 8, lineHeight: 17 },
  shingleRow: { flexDirection: 'row', gap: 6, marginBottom: 10 },
  previewBox: {
    backgroundColor: '#f8fafc', borderRadius: 10, padding: 10, marginBottom: 10,
    borderWidth: StyleSheet.hairlineWidth, borderColor: '#e2e8f0',
  },
  previewLoading: { fontSize: 11, color: '#9ca3af', marginBottom: 10 },
  shingleChip: {
    flex: 1, paddingVertical: 7, borderRadius: 8,
    backgroundColor: '#f3f4f6', alignItems: 'center',
  },
  shingleChipOn: { backgroundColor: '#1e40af' },
  shingleText: { fontSize: 11, fontWeight: '700', color: '#6b7280' },
  shingleTextOn: { color: 'white' },
  obsRow: {
    flexDirection: 'row', alignItems: 'center', gap: 6,
    marginBottom: 10, flexWrap: 'wrap',
  },
  obsPrompt: { fontSize: 11, color: '#6b7280', flexBasis: '100%', marginBottom: 4 },
  obsBtn: {
    flex: 1, backgroundColor: '#f3f4f6', borderRadius: 8,
    paddingVertical: 8, alignItems: 'center',
  },
  obsBtnYes: { backgroundColor: '#fee2e2' },
  obsBtnText: { fontSize: 11, fontWeight: '700', color: '#374151' },
  damageRow: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 },
  damagePill: { borderRadius: 6, paddingHorizontal: 9, paddingVertical: 3 },
  damagePillText: { color: 'white', fontSize: 11, fontWeight: '800', letterSpacing: 0.4 },
  damageReasons: { flex: 1, fontSize: 11, color: '#6b7280' },
  damageCaveat: { fontSize: 9, color: '#9ca3af', marginBottom: 8, fontStyle: 'italic' },
  ratingRow: {
    flexDirection: 'row', alignItems: 'center', gap: 10,
    marginBottom: 8, paddingHorizontal: 2,
  },
  ratingLabel: {
    fontSize: 10, fontWeight: '800', color: '#6b7280', letterSpacing: 0.6,
  },
  detailNotesLabel: {
    fontSize: 10, fontWeight: '800', color: '#92400e',
    letterSpacing: 0.6, marginBottom: 4,
  },
  paceRow: {
    borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: '#e5e7eb',
    paddingTop: 7, marginTop: 9, marginHorizontal: 12, alignItems: 'center',
  },
  paceText: { fontSize: 13, color: '#374151' },
  paceTapHint: { fontSize: 11, color: '#9ca3af' },
  goalSheet: {
    backgroundColor: 'white', borderTopLeftRadius: 20, borderTopRightRadius: 20,
    padding: 20, paddingBottom: 32,
  },
  goalTitle: { fontSize: 18, fontWeight: '700', color: '#111827', textAlign: 'center' },
  goalSub: { fontSize: 13, color: '#6b7280', textAlign: 'center', marginTop: 6 },
  goalRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
    gap: 24, marginVertical: 20,
  },
  goalStep: {
    width: 56, height: 56, borderRadius: 28, backgroundColor: '#eff6ff',
    alignItems: 'center', justifyContent: 'center',
  },
  goalStepText: { fontSize: 20, fontWeight: '800', color: '#1e40af' },
  goalValue: { fontSize: 40, fontWeight: '800', color: '#111827', minWidth: 90, textAlign: 'center' },
  statsBar: {
    position: 'absolute', top: 10, left: 16, right: 16, zIndex: 1001,
    backgroundColor: 'white', borderRadius: 12,
    flexDirection: 'column', paddingVertical: 12,
    shadowColor: '#000', shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1, shadowRadius: 3.84, elevation: 5,
  },
  statItem: { flex: 1, alignItems: 'center' },
  statValue: { fontSize: 20, fontWeight: 'bold', color: '#1e40af' },
  statRate: { fontSize: 13, fontWeight: '600' },
  statLabel: { fontSize: 12, color: '#6b7280', marginTop: 2 },
  statDivider: { width: 1, height: 30, backgroundColor: '#e5e7eb' },
  rightButtonStack: { position: 'absolute', right: 16, bottom: 80 },
  leftButtonStack: { position: 'absolute', left: 16, bottom: 80 },
  actionButton: {
    backgroundColor: 'rgba(255,255,255,0.95)', borderRadius: 30,
    width: 60, height: 60, justifyContent: 'center', alignItems: 'center',
    shadowColor: '#000', shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.15, shadowRadius: 3.84, elevation: 5, marginBottom: 10,
  },
  badge: {
    position: 'absolute', top: -5, right: -5,
    backgroundColor: '#ef4444', borderRadius: 10,
    minWidth: 20, height: 20, justifyContent: 'center', alignItems: 'center',
    borderWidth: 2, borderColor: 'white',
  },
  badgeText: { color: 'white', fontSize: 10, fontWeight: 'bold' },

  // Modal
  modalBackdrop: { flex: 1, justifyContent: 'flex-end' },
  modalDismiss: { flex: 1 },
  pickerSheet: {
    backgroundColor: 'white', borderTopLeftRadius: 24, borderTopRightRadius: 24,
    padding: 20, maxHeight: '78%',
    shadowColor: '#000', shadowOffset: { width: 0, height: -3 },
    shadowOpacity: 0.1, shadowRadius: 6, elevation: 10,
  },
  pickerHandle: {
    alignSelf: 'center', width: 40, height: 4,
    backgroundColor: '#d1d5db', borderRadius: 2, marginBottom: 12,
  },
  pickerTitle: { fontSize: 18, fontWeight: '700', color: '#111827', marginBottom: 4 },
  pickerCurrent: { fontSize: 14, color: '#6b7280', marginBottom: 10 },
  pickerAddress: { fontSize: 13, color: '#374151', marginBottom: 10 },
  pickerAddressLoading: { fontSize: 13, color: '#9ca3af', fontStyle: 'italic', marginBottom: 10 },
  pickerAddressLink: { fontSize: 13, color: '#1e40af', textDecorationLine: 'underline', marginBottom: 10 },
  pickerTabBar: {
    flexDirection: 'row', backgroundColor: '#f3f4f6',
    borderRadius: 10, padding: 3, marginBottom: 14,
  },
  pickerTabBtn: { flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: 8 },
  pickerTabBtnActive: {
    backgroundColor: 'white',
    shadowColor: '#000', shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.1, shadowRadius: 2, elevation: 2,
  },
  pickerTabText: { fontSize: 14, fontWeight: '600', color: '#6b7280' },
  pickerTabTextActive: { color: '#111827' },
  pickerTabContent: { flexGrow: 0 },
  pickerSectionTitle: { fontSize: 11, fontWeight: '700', color: '#9ca3af', letterSpacing: 0.8, textTransform: 'uppercase', marginBottom: 8, marginTop: 4 },
  labelGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 10 },
  labelButtonBlocked: { opacity: 0.4 },
  labelDimmed: { color: '#9ca3af' },
  labelBlockNote: {
    backgroundColor: '#f9fafb', borderRadius: 8,
    paddingHorizontal: 10, paddingVertical: 7, marginBottom: 14,
  },
  labelBlockText: { fontSize: 11, color: '#6b7280', lineHeight: 16 },
  labelButton: {
    width: '30%', backgroundColor: '#f9fafb', borderRadius: 12,
    paddingVertical: 12, alignItems: 'center',
    borderWidth: 1, borderColor: '#e5e7eb',
  },
  labelEmoji: { fontSize: 26, marginBottom: 4 },
  labelText: { fontSize: 11, color: '#374151', textAlign: 'center', fontWeight: '500' },
  labelButtonSelected: {
    backgroundColor: '#dbeafe', borderColor: '#1e40af', borderWidth: 2,
  },
  labelTextSelected: { color: '#1e40af', fontWeight: '700' },
  notesInput: {
    borderWidth: 1, borderColor: '#e5e7eb', borderRadius: 10,
    padding: 12, fontSize: 14, color: '#111827',
    minHeight: 60, textAlignVertical: 'top', marginBottom: 16,
  },
  saveButton: {
    backgroundColor: '#1e40af', borderRadius: 12,
    paddingVertical: 16, alignItems: 'center',
  },
  saveButtonDisabled: { backgroundColor: '#93c5fd' },
  saveButtonText: { color: 'white', fontSize: 16, fontWeight: '700' },

  // Detail sheet
  detailSheet: {
    backgroundColor: 'white', borderTopLeftRadius: 24, borderTopRightRadius: 24,
    paddingHorizontal: 20, paddingTop: 20, paddingBottom: 12,
    // Bounded so the sheet can never exceed the screen. Slightly taller than
    // pickerSheet's 78% because this view is read-only and has no keyboard.
    maxHeight: '88%',
    shadowColor: '#000', shadowOffset: { width: 0, height: -3 },
    shadowOpacity: 0.1, shadowRadius: 6, elevation: 10,
  },
  detailScroll: { flexGrow: 0 },
  detailScrollContent: { paddingBottom: 24 },
  detailLabelRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 10 },
  detailEmoji: { fontSize: 40 },
  detailLabelName: { fontSize: 18, fontWeight: '700', color: '#111827' },
  detailAddress: { fontSize: 13, color: '#6b7280', marginTop: 2 },
  detailAddressLink: { fontSize: 13, color: '#1e40af', marginTop: 2, textDecorationLine: 'underline' },
  detailMetaRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 12 },
  reknockButton: {
    backgroundColor: '#1e40af', borderRadius: 12,
    paddingVertical: 14, alignItems: 'center', marginBottom: 12,
  },
  reknockButtonText: { color: 'white', fontSize: 15, fontWeight: '800' },
  detailMeta: { fontSize: 13, color: '#6b7280' },
  detailMetaBadge: {
    fontSize: 12, color: '#1e40af', backgroundColor: '#dbeafe',
    paddingHorizontal: 8, paddingVertical: 2, borderRadius: 8, fontWeight: '600',
  },
  detailNotesBox: {
    backgroundColor: '#f9fafb', borderRadius: 10, padding: 12, marginBottom: 12,
  },
  detailNotesText: { fontSize: 14, color: '#374151' },
  historySection: { marginBottom: 16 },
  historySectionTitle: { fontSize: 13, fontWeight: '700', color: '#6b7280', marginBottom: 8, textTransform: 'uppercase', letterSpacing: 0.5 },
  detailHistoryRow: {
    borderLeftWidth: 2, borderLeftColor: '#dbeafe',
    paddingLeft: 10, marginBottom: 10,
  },
  detailHistoryChange: { fontSize: 13, color: '#111827', fontWeight: '500' },
  detailHistoryDate: { fontSize: 11, color: '#9ca3af', marginTop: 2 },
  detailHistoryNotes: { fontSize: 12, color: '#6b7280', marginTop: 2, fontStyle: 'italic' },
  leadStatusBox: { marginBottom: 12 },
  leadPill: { alignSelf: 'flex-start', borderRadius: 12, paddingHorizontal: 10, paddingVertical: 4, marginBottom: 4 },
  leadPillText: { color: 'white', fontSize: 12, fontWeight: '700' },
  apptMeta: { fontSize: 13, color: '#6b7280', marginBottom: 8 },
  reentryRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4 },
  reentryBtn: { borderWidth: 1, borderColor: '#1e40af', borderRadius: 10, paddingVertical: 10, paddingHorizontal: 14, backgroundColor: '#eff6ff' },
  reentryBtnText: { color: '#1e40af', fontWeight: '700', fontSize: 14 },
  reentryBtnKill: { borderColor: '#dc2626', backgroundColor: '#fef2f2' },
  reentryBtnKillText: { color: '#dc2626' },
  // Service type + scheduled appointment
  serviceTypeBar: { flexDirection: 'row', backgroundColor: '#f3f4f6', borderRadius: 10, padding: 3, marginBottom: 8, marginTop: 4 },
  serviceTypeBtn: { flex: 1, paddingVertical: 8, alignItems: 'center', borderRadius: 8 },
  serviceTypeBtnActive: { backgroundColor: 'white', shadowColor: '#000', shadowOffset: { width: 0, height: 1 }, shadowOpacity: 0.1, shadowRadius: 2, elevation: 2 },
  serviceTypeText: { fontSize: 14, fontWeight: '600', color: '#6b7280' },
  serviceTypeTextActive: { color: '#111827' },
  apptPickerBtn: { borderWidth: 1, borderColor: '#d1d5db', borderRadius: 10, borderStyle: 'dashed', paddingVertical: 12, alignItems: 'center', marginBottom: 8 },
  apptPickerText: { color: '#374151', fontSize: 14, fontWeight: '600' },
  glowHint: { fontSize: 12, color: '#a16207', backgroundColor: '#fef9c3', borderRadius: 8, padding: 8, marginTop: 8, textAlign: 'center' },
  relabelButton: {
    borderWidth: 2, borderColor: '#1e40af', borderRadius: 12,
    paddingVertical: 14, alignItems: 'center', marginBottom: 10,
  },
  relabelButtonText: { color: '#1e40af', fontSize: 16, fontWeight: '700' },
  closeButton: { alignItems: 'center', paddingVertical: 8 },
  closeButtonText: { color: '#9ca3af', fontSize: 15 },

  // Contact section
  contactSection: { marginBottom: 16 },
  contactDisplay: {
    backgroundColor: '#f9fafb', borderRadius: 10, padding: 12, marginTop: 6,
  },
  contactDisplayRow: { fontSize: 14, color: '#111827', marginBottom: 4 },
  contactEditLink: { fontSize: 13, color: '#1e40af', fontWeight: '600', marginTop: 4 },
  addContactButton: {
    borderWidth: 1, borderColor: '#d1d5db', borderRadius: 10, borderStyle: 'dashed',
    paddingVertical: 10, alignItems: 'center', marginTop: 6,
  },
  addContactButtonText: { color: '#6b7280', fontSize: 14 },
  contactInput: {
    borderWidth: 1, borderColor: '#e5e7eb', borderRadius: 8,
    padding: 10, fontSize: 14, color: '#111827',
    backgroundColor: '#f9fafb', marginBottom: 8,
  },
  contactInputInvalid: { borderColor: '#dc2626' },
  phoneHintOk: { fontSize: 12, color: '#16a34a', marginTop: -4, marginBottom: 8 },
  phoneHintBad: { fontSize: 12, color: '#dc2626', marginTop: -4, marginBottom: 8 },
  contactFormActions: { flexDirection: 'row', alignItems: 'center', gap: 16, marginTop: 4 },
  contactSaveButton: {
    backgroundColor: '#1e40af', borderRadius: 8,
    paddingVertical: 10, paddingHorizontal: 20,
  },
  contactSaveButtonText: { color: 'white', fontSize: 14, fontWeight: '700' },
  contactCancelText: { color: '#9ca3af', fontSize: 14 },

  // Follow-up stub
  followUpButton: {
    borderWidth: 1, borderColor: '#d1d5db', borderRadius: 12,
    paddingVertical: 14, alignItems: 'center', marginBottom: 10,
  },
  followUpButtonText: { color: '#6b7280', fontSize: 15 },
  deleteKnockButton: { alignItems: 'center', paddingVertical: 8, marginTop: 4 },
  deleteKnockButtonText: { color: '#ef4444', fontSize: 14 },
  // Hard open gate
  hardOpenSheet: {
    backgroundColor: 'white', borderTopLeftRadius: 20, borderTopRightRadius: 20,
    paddingHorizontal: 24, paddingBottom: 40, paddingTop: 12, alignItems: 'center',
  },
  hardOpenAddress: {
    fontSize: 13, color: '#6b7280', textAlign: 'center', marginBottom: 20, marginTop: 4,
  },
  hardOpenQuestion: {
    fontSize: 22, fontWeight: '800', color: '#111827', textAlign: 'center', marginBottom: 28,
  },
  hardOpenYes: {
    backgroundColor: '#1e40af', borderRadius: 14, paddingVertical: 16,
    alignItems: 'center', width: '100%', marginBottom: 12,
  },
  hardOpenYesText: { color: 'white', fontSize: 17, fontWeight: '700' },
  hardOpenMaybe: {
    backgroundColor: '#eff6ff', borderWidth: 2, borderColor: '#1e40af', borderRadius: 14,
    paddingVertical: 16, alignItems: 'center', width: '100%', marginBottom: 12,
  },
  hardOpenMaybeText: { color: '#1e40af', fontSize: 17, fontWeight: '700' },
  hardOpenNo: {
    paddingVertical: 12, alignItems: 'center', width: '100%',
  },
  hardOpenNoText: { color: '#9ca3af', fontSize: 15 },

  pingOwnerButton: {
    backgroundColor: '#1e40af', borderRadius: 8,
    paddingVertical: 10, alignItems: 'center',
    marginBottom: 8,
  },
  pingOwnerButtonDisabled: { backgroundColor: '#93c5fd' },
  pingOwnerButtonText: { color: 'white', fontSize: 14, fontWeight: '600' },
});
