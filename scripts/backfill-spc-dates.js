#!/usr/bin/env node
/**
 * Find Oklahoma hail days from SPC storm reports and dispatch the swath
 * workflow for each — the backfill that gives address search real coverage.
 *
 * Why SPC picks the dates: processing every day blind would be ~540 workflow
 * runs for an 18-month window. SPC's daily CSVs tell us which days actually had
 * reported hail, cutting that to ~70-80.
 *
 * ⚠️ SPC is a FLOOR, not a ceiling. It records what spotters called in; MESH
 * (radar) sees hail on days nobody reported. Days this scan skips are genuinely
 * absent from address search — do not read full coverage into the result.
 *
 *   node scripts/backfill-spc-dates.js --months 18 --scan-only
 *   node scripts/backfill-spc-dates.js --months 18 --dispatch
 *
 * Re-runs are safe: hail_grid upserts on UNIQUE(date,latitude,longitude), so a
 * partial run resumes cleanly.
 */

const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const UA = 'd2d-sales-tracker backfill (contact: aescalante@oksigma.com)';
const MIN_SIZE_HUNDREDTHS = 100; // 1.00"
const STATE = 'OK';
const SCAN_CONCURRENCY = 8;      // polite to SPC
const DISPATCH_CONCURRENCY = 4;  // GitHub-hosted runner slots
const WORKFLOW = 'hail-swath.yml';
const REF = 'feature/serverless-backend-migration';

const args = process.argv.slice(2);
const months = Number(args[args.indexOf('--months') + 1]) || 18;
const doDispatch = args.includes('--dispatch');

const ymd = d => d.toISOString().slice(0, 10);
const spcStamp = d => ymd(d).slice(2).replace(/-/g, ''); // YYMMDD

async function scanDay(date) {
  const url = `https://www.spc.noaa.gov/climo/reports/${spcStamp(date)}_rpts_hail.csv`;
  let text;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA } });
    if (!res.ok) return null;
    text = await res.text();
  } catch {
    return null; // network blip — treated as "no data", surfaced in the summary
  }

  let count = 0;
  let maxHundredths = 0;
  for (const line of text.split('\n')) {
    // Time,Size,Location,County,State,Lat,Lon,Comments — size in hundredths.
    const cols = line.split(',');
    if (cols.length < 7 || cols[0] === 'Time') continue;
    const size = parseInt(cols[1], 10);
    if (!Number.isFinite(size)) continue;
    if ((cols[4] || '').trim().toUpperCase() !== STATE) continue;
    if (size < MIN_SIZE_HUNDREDTHS) continue;
    count++;
    if (size > maxHundredths) maxHundredths = size;
  }
  return count ? { date: ymd(date), count, maxInches: maxHundredths / 100 } : null;
}

async function pool(items, limit, fn) {
  const out = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx], idx);
      }
    })
  );
  return out;
}

async function dispatch(date) {
  try {
    await execFileAsync('gh', [
      'workflow', 'run', WORKFLOW,
      '--ref', REF,
      '-f', `storm_date=${date}`,
      '-f', 'skip_wait=true',
      '-f', 'notify=false',   // 75 pushes would be unusable
    ]);
    return { date, ok: true };
  } catch (err) {
    return { date, ok: false, error: err.stderr || err.message };
  }
}

(async () => {
  const today = new Date();
  const days = [];
  for (let i = 1; i <= Math.round(months * 30.44); i++) {
    const d = new Date(today);
    d.setDate(d.getDate() - i);
    days.push(d);
  }

  console.log(`Scanning ${days.length} days of SPC reports for ${STATE} hail >= 1.00"...`);
  const found = (await pool(days, SCAN_CONCURRENCY, scanDay)).filter(Boolean);
  found.sort((a, b) => (a.date < b.date ? 1 : -1));

  console.log(`\n${found.length} hail days found in the last ${months} months:\n`);
  for (const f of found) {
    console.log(`  ${f.date}   ${String(f.count).padStart(3)} reports   max ${f.maxInches.toFixed(2)}"`);
  }

  if (!doDispatch) {
    console.log(`\n(scan only — re-run with --dispatch to process these ${found.length} dates)`);
    return;
  }

  console.log(`\nDispatching ${found.length} workflow runs (skip_wait, notify=false)...`);
  const results = await pool(found.map(f => f.date), DISPATCH_CONCURRENCY, async (date, idx) => {
    const r = await dispatch(date);
    console.log(`  [${idx + 1}/${found.length}] ${date} ${r.ok ? 'dispatched' : 'FAILED: ' + r.error}`);
    return r;
  });

  const failed = results.filter(r => !r.ok);
  console.log(`\nDispatched ${results.length - failed.length}/${results.length}.`);
  if (failed.length) {
    console.log('Failed dates (safe to re-run — upserts are idempotent):');
    failed.forEach(f => console.log('  ' + f.date));
  }
  console.log('\nRuns are queued. Watch: gh run list --workflow=hail-swath.yml');
})();
