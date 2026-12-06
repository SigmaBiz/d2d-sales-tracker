/**
 * "Roof measurements" section of the door detail sheet.
 *
 * Nothing here spends money except the two buttons that say so: "Order roof
 * takeoff" (first order) and "Re-run" (behind a confirm). Opening the sheet
 * only READS — the phone cache first (works with no signal), then the server.
 *
 * States: never ordered → button · measuring → spinner (and polls if the phone
 * gave up waiting; the order keeps running server-side) · result card ·
 * no roof data · error with "Try again". Disabled until the door has synced,
 * because the server measures the door's stored address/pin.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator, Alert, Share, StyleSheet } from 'react-native';
import { Knock, RoofTakeoff } from '../types';
import { SupabaseService } from '../services/supabaseService';
import { isPending } from '../utils/localKnocks';
import { roofView, GRADE_COLOR } from '../utils/roofTakeoffView';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POLL_MS = 5000;
const POLL_MAX = 24; // 2 min — past the server's 60 s hard limit

export default function RoofTakeoffCard({ knock }: { knock: Knock }) {
  const [takeoff, setTakeoff] = useState<RoofTakeoff | null>(null);
  const [ordering, setOrdering] = useState(false);
  const [orderError, setOrderError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const current = useRef(knock.id);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const synced = !isPending(knock) && UUID_RE.test(knock.id);

  const stopPolling = () => { if (pollTimer.current) clearTimeout(pollTimer.current); pollTimer.current = null; };

  const poll = useCallback((knockId: string, n = 0) => {
    stopPolling();
    if (n >= POLL_MAX) return;
    pollTimer.current = setTimeout(async () => {
      const r = await SupabaseService.getRoofTakeoff(knockId);
      if (current.current !== knockId) return;
      if (r.ok) setTakeoff(r.takeoff ?? null);
      if (!r.ok || r.takeoff?.status === 'running') poll(knockId, n + 1);
    }, POLL_MS);
  }, []);

  // Load on open / door change: cache first, then the server. Never orders.
  useEffect(() => {
    const knockId = knock.id;
    current.current = knockId;
    setTakeoff(null); setOrderError(null); setOrdering(false); setCopied(false);
    stopPolling();
    (async () => {
      const cached = await SupabaseService.getCachedRoofTakeoff(knockId);
      if (current.current === knockId && cached) setTakeoff(cached);
      if (!synced) return;
      const r = await SupabaseService.getRoofTakeoff(knockId);
      if (current.current !== knockId || !r.ok) return; // offline: the cached copy stands
      setTakeoff(r.takeoff ?? cached ?? null);
      if (r.takeoff?.status === 'running') poll(knockId);
    })();
    return stopPolling;
  }, [knock.id, synced, poll]);

  const order = async (force: boolean) => {
    const knockId = knock.id;
    setOrdering(true); setOrderError(null); setCopied(false);
    const r = await SupabaseService.orderRoofTakeoff(knockId, force);
    if (current.current !== knockId) return;
    setOrdering(false);
    if (r.ok) {
      setTakeoff(r.takeoff ?? null);
      if (r.takeoff?.status === 'running') poll(knockId);
    } else if (r.error === 'timeout') {
      // the phone stopped waiting; the server didn't — pick the result up when it lands
      setTakeoff(t => ({ ...(t ?? { id: '', knock_id: knockId, created_at: new Date().toISOString() }), status: 'running' }));
      poll(knockId);
    } else {
      setOrderError(r.error === 'Network request failed' ? 'No signal — try again when you have service.' : r.error ?? 'Order failed');
    }
  };

  const confirmRerun = () => Alert.alert(
    'Re-run roof takeoff?',
    'This orders a new measurement (~10¢). The previous one stays in the history.',
    [{ text: 'Cancel', style: 'cancel' }, { text: 'Re-run', onPress: () => order(true) }],
  );

  const copy = async (text: string) => {
    try {
      // required lazily: an older binary without the native module must not crash the map screen
      const Clipboard = require('expo-clipboard');
      await Clipboard.setStringAsync(text);
      setCopied(true);
    } catch {
      Share.share({ message: text }); // share sheet has "Copy" too
    }
  };

  const view = roofView(takeoff, knock.address);
  const measuring = ordering || view.kind === 'running';

  return (
    <View style={s.section}>
      <Text style={s.title}>📐 Roof measurements</Text>

      {measuring ? (
        <View style={s.box}>
          <View style={s.row}>
            <ActivityIndicator color="#1e40af" />
            <Text style={s.muted}>  Measuring roof… up to ~30 s</Text>
          </View>
          <Text style={s.small}>You can close this — it finishes on its own.</Text>
        </View>
      ) : view.kind === 'none' ? (
        <TouchableOpacity
          style={[s.orderBtn, !synced && s.orderBtnOff]}
          onPress={() => order(false)}
          disabled={!synced}
        >
          <Text style={[s.orderText, !synced && s.orderTextOff]}>
            {synced ? 'Order roof takeoff (~10¢)' : 'Sync this door first'}
          </Text>
        </TouchableOpacity>
      ) : view.kind === 'message' ? (
        <View style={s.box}>
          <Text style={view.tone === 'error' ? s.errorText : s.muted}>{view.text}</Text>
          {view.canRetry ? (
            <TouchableOpacity onPress={() => order(false)} disabled={!synced}>
              <Text style={s.link}>Try again</Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity onPress={confirmRerun} disabled={!synced}>
              <Text style={s.linkMuted}>Re-run</Text>
            </TouchableOpacity>
          )}
        </View>
      ) : view.kind === 'result' ? (
        <View style={s.box}>
          <View style={s.row}>
            <View style={[s.badge, { backgroundColor: GRADE_COLOR[view.grade] }]}>
              <Text style={s.badgeText}>{view.grade}</Text>
            </View>
            <Text style={s.reason} numberOfLines={2}>{view.reason}</Text>
          </View>
          {view.rows.map(r => (
            <View key={r.label} style={[s.line, r.headline && s.lineHeadline]}>
              <Text style={[s.lineLabel, r.headline && s.headlineText]}>{r.label}</Text>
              <Text style={[s.lineValue, r.headline && s.headlineText]}>
                {r.value}{r.est ? <Text style={s.est}>  est.</Text> : null}
              </Text>
            </View>
          ))}
          <Text style={s.small}>{view.footnote}</Text>
          <View style={s.actions}>
            <TouchableOpacity onPress={() => copy(view.copyText)}>
              <Text style={s.link}>{copied ? 'Copied ✓' : 'Copy measurements'}</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={confirmRerun} disabled={!synced}>
              <Text style={s.linkMuted}>Re-run</Text>
            </TouchableOpacity>
          </View>
        </View>
      ) : null}

      {orderError ? <Text style={[s.errorText, { marginTop: 6 }]}>{orderError}</Text> : null}
    </View>
  );
}

const s = StyleSheet.create({
  section: { marginBottom: 16 },
  title: { fontSize: 13, fontWeight: '700', color: '#6b7280', marginBottom: 8, textTransform: 'uppercase', letterSpacing: 0.5 },
  box: { backgroundColor: '#f9fafb', borderRadius: 10, padding: 12, marginTop: 6 },
  row: { flexDirection: 'row', alignItems: 'center', marginBottom: 6 },
  muted: { fontSize: 14, color: '#374151' },
  small: { fontSize: 12, color: '#9ca3af', marginTop: 6 },
  errorText: { fontSize: 14, color: '#dc2626' },
  orderBtn: { backgroundColor: '#1e40af', borderRadius: 12, paddingVertical: 14, alignItems: 'center', marginTop: 6 },
  orderBtnOff: { backgroundColor: '#e5e7eb' },
  orderText: { color: 'white', fontSize: 15, fontWeight: '800' },
  orderTextOff: { color: '#6b7280', fontWeight: '600' },
  badge: { borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3, marginRight: 8 },
  badgeText: { color: 'white', fontSize: 12, fontWeight: '800' },
  reason: { flex: 1, fontSize: 13, color: '#374151' },
  line: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 4 },
  lineHeadline: { borderTopWidth: 1, borderBottomWidth: 1, borderColor: '#e5e7eb', paddingVertical: 8, marginVertical: 2 },
  lineLabel: { fontSize: 14, color: '#6b7280' },
  lineValue: { fontSize: 14, color: '#111827', fontWeight: '600' },
  headlineText: { fontSize: 16, color: '#111827', fontWeight: '800' },
  est: { fontSize: 11, color: '#9ca3af', fontWeight: '400' },
  actions: { flexDirection: 'row', justifyContent: 'space-between', marginTop: 10 },
  link: { fontSize: 14, color: '#1e40af', fontWeight: '700', marginTop: 6 },
  linkMuted: { fontSize: 14, color: '#6b7280', marginTop: 6 },
});
