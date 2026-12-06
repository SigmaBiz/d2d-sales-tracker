/**
 * Roof takeoff → what the door sheet shows and what "Copy" puts on the clipboard.
 *
 * Shown: squares, pitch, perimeter, hip + ridge (the cap number), hip and ridge.
 * Valley / eave / rake are stored but not shown yet — not reliable enough (see
 * ~/dev/roof-takeoff/.context/STATE.md). RED hides everything but squares and
 * pitch (both come straight from Google Solar and are validated to ~2%): a
 * confident wrong number is worse than none.
 */
import type { RoofTakeoff } from '../types';

export type Grade = 'GREEN' | 'YELLOW' | 'RED';

export const GRADE_COLOR: Record<Grade, string> = { GREEN: '#16a34a', YELLOW: '#ca8a04', RED: '#dc2626' };

export type RoofView =
  | { kind: 'none' }
  | { kind: 'running' }
  | { kind: 'message'; tone: 'info' | 'error'; text: string; canRetry: boolean }
  | {
      kind: 'result';
      grade: Grade;
      reason: string;
      rows: { label: string; value: string; est?: boolean; headline?: boolean }[];
      footnote: string;
      copyText: string;
    };

/** Engine reason strings → words a rep can act on. */
export function humanReason(r: string): string | null {
  if (r.startsWith('squares and pitch from Solar only')) return null; // the RED card already says so
  if (r === 'no-imagery') return 'No high-res imagery here — squares and pitch only';
  if (r.startsWith('imagery-error')) return 'Imagery could not be loaded — squares and pitch only';
  if (r.startsWith('address-far-from-pin') || r.startsWith('address-not-found')) return "The address didn't match the pin — measured at the pin";
  const pin = /^pin is (\d+) m from the measured building/.exec(r);
  if (pin) return `Measured building is ${Math.round(Number(pin[1]) * 3.28)} ft from the door — check it's the right roof`;
  if (r.startsWith('fit rms')) return 'Roof shape only roughly matched';
  if (r.startsWith('fitted area')) return "Measured area disagrees with Google's";
  if (r.includes('inliers')) return "Part of the roof didn't match the model";
  if (r.startsWith('facet count')) return 'Roof may be more complex than measured';
  if (r.includes('no DSM data')) return 'Trees cover part of the roof';
  if (r.includes('split suspect')) return 'May include a second building';
  if (r.startsWith('imagery quality')) return 'Lower-quality imagery';
  if (r.includes('time budget') || r.includes('fit-timed-out')) return 'Complex roof — measurement ran out of time';
  if (r === 'no-structure' || r === 'degenerate-footprint' || r.startsWith('fit-error')) return "Couldn't trace the roof outline — squares and pitch only";
  return r;
}

const ft = (v: number) => `${Math.round(v)} ft`;

export function roofView(t: RoofTakeoff | null, address?: string): RoofView {
  if (!t) return { kind: 'none' };
  if (t.status === 'running') return { kind: 'running' };
  if (t.status === 'no_building') return { kind: 'message', tone: 'info', text: t.error || 'Google has no roof data at this address.', canRetry: false };
  if (t.status === 'error' || !t.result) return { kind: 'message', tone: 'error', text: t.error || 'Measurement failed.', canRetry: true };

  const { totals, confidence } = t.result;
  const grade = confidence.grade;
  const reasons = confidence.reasons.map(humanReason).filter((x): x is string => !!x);
  const reason = reasons[0] ?? (grade === 'GREEN' ? 'Clean fit' : grade === 'RED' ? 'Squares and pitch only' : 'Check the numbers');
  const squares = t.squares ?? totals.squares;
  const pitch = t.pitch ?? totals.pitch;
  const lines = grade === 'RED' ? null : totals.lines;

  const rows: { label: string; value: string; est?: boolean; headline?: boolean }[] = [
    { label: 'Squares', value: squares.toFixed(1) },
    { label: 'Pitch', value: pitch || '—' },
  ];
  if (lines) {
    rows.push({ label: 'Perimeter', value: ft(lines.perimeter) });
    rows.push({ label: 'Hip + Ridge', value: ft(lines.hip + lines.ridge), headline: true });
    rows.push({ label: 'Hip', value: ft(lines.hip), est: true });
    rows.push({ label: 'Ridge', value: ft(lines.ridge), est: true });
  }
  const footnote = [t.imagery_date ? `Imagery ${t.imagery_date}` : null, 'Google Solar'].filter(Boolean).join(' · ');

  const copy = [
    `Roof takeoff${address ? ` — ${address}` : ''}`,
    `Squares: ${squares.toFixed(1)}`,
    `Pitch: ${pitch || '—'}`,
    ...(lines ? [
      `Perimeter: ${ft(lines.perimeter)}`,
      `Hip + Ridge: ${ft(lines.hip + lines.ridge)} (hip ${ft(lines.hip)}, ridge ${ft(lines.ridge)} — est.)`,
    ] : []),
    `Confidence: ${grade} — ${reason}`,
    ...(t.imagery_date ? [`Imagery: ${t.imagery_date}`] : []),
  ].join('\n');

  return { kind: 'result', grade, reason, rows, footnote, copyText: copy };
}
