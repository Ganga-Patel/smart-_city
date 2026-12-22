/**
 * Generates a reproducible 30-day (720-hour) urban traffic benchmark dataset
 * calibrated to Anand, Gujarat arterial corridors (SH 188, Station Rd, NH 48, Borsad Chokdi).
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.resolve(__dirname, '..', 'data');
const OUT_CSV = path.join(DATA_DIR, 'traffic_dataset.csv');

// Deterministic PRNG (Mulberry32) so dataset is 100% reproducible
function createRng(seed = 20261203) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function generateTrafficDataset() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  const rng = createRng(420729);
  const totalHours = 30 * 24; // 720 hourly records
  const startDate = new Date(Date.UTC(2026, 10, 3, 0, 0, 0)); // 30 days prior to 2026-12-03
  const freeFlowKmh = 52;

  const header = [
    'timestamp',
    'hour',
    'day_of_week',
    'is_weekend',
    'speed_kmh',
    'free_flow_kmh',
    'congestion_pct',
    'delay_sec',
    'sh188_speed',
    'station_rd_speed',
    'nh48_speed',
    'borsad_speed'
  ].join(',');

  const rows = [header];
  let prevNoise = 0;

  for (let i = 0; i < totalHours; i++) {
    const dt = new Date(startDate.getTime() + i * 3600 * 1000);
    const hour = dt.getUTCHours();
    const dow = dt.getUTCDay();
    const isWeekend = (dow === 0 || dow === 6) ? 1 : 0;

    // Diurnal congestion curve (Anand morning rush 9-11h, evening rush 17-20h)
    const morningPeak = 28 * Math.exp(-Math.pow((hour - 9.8) / 2.1, 2));
    const eveningPeak = 36 * Math.exp(-Math.pow((hour - 18.2) / 2.4, 2));
    const middayFlow = 12 * Math.exp(-Math.pow((hour - 13.5) / 3.0, 2));
    const baseNight = 7;

    const weekendFactor = isWeekend ? 0.78 : 1.0;
    // Autocorrelated temporal noise (AR(1) rho=0.65)
    prevNoise = 0.65 * prevNoise + (rng() - 0.5) * 7.0;

    const rawCongestion = (baseNight + morningPeak + eveningPeak + middayFlow) * weekendFactor + prevNoise;
    const congestionPct = Math.round(clamp(rawCongestion, 4, 88));
    const speedKmh = Math.round(clamp(freeFlowKmh * (1 - congestionPct / 100), 10, freeFlowKmh));

    // Free-flow travel time for a 3.0 km arterial segment vs current speed
    const freeFlowSec = (3.0 / (freeFlowKmh / 3.6));
    const curSec = (3.0 / (speedKmh / 3.6));
    const delaySec = Math.max(0, Math.round(curSec - freeFlowSec));

    const sh188 = Math.round(clamp(50 * (1 - (congestionPct * 1.02) / 100) + (rng() - 0.5) * 2, 10, 50));
    const stationRd = Math.round(clamp(40 * (1 - (congestionPct * 1.15) / 100) + (rng() - 0.5) * 2, 8, 40));
    const nh48 = Math.round(clamp(80 * (1 - (congestionPct * 0.45) / 100) + (rng() - 0.5) * 3, 35, 80));
    const borsad = Math.round(clamp(45 * (1 - (congestionPct * 1.08) / 100) + (rng() - 0.5) * 2, 9, 45));

    rows.push([
      dt.toISOString(),
      hour,
      dow,
      isWeekend,
      speedKmh,
      freeFlowKmh,
      congestionPct,
      delaySec,
      sh188,
      stationRd,
      nh48,
      borsad
    ].join(','));
  }

  fs.writeFileSync(OUT_CSV, rows.join('\n') + '\n', 'utf8');
  console.log(`Generated ${totalHours} rows at ${OUT_CSV}`);
}

if (require.main === module) {
  generateTrafficDataset();
}

module.exports = { generateTrafficDataset, OUT_CSV };
