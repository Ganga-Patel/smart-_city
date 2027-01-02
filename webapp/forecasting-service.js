/**
 * Multi-Module Predictive Analytics & Forecasting Service (Phase D)
 *
 * Supports:
 * 1. Hardware Temperature Forecasting:
 *    - Logs live Firebase RTDB sensor readings into data/hardware_telemetry.jsonl.
 *    - Trains/evaluates chronological forecasting models (Ridge AR(6), Holt-Winters, Seasonal Naive).
 *    - Compares predicted hardware temperature against Open-Meteo Weather API hourly forecasts.
 * 2. Urban Traffic Forecasting:
 *    - Loads existing benchmark arterial dataset (data/traffic_dataset.csv).
 *    - Predicts speed (km/h) & congestion (%) across selectable horizons (1h, 3h, 6h, 24h).
 * 3. Evaluation Traceability:
 *    - Computes MAE, RMSE, MAPE, and R^2 on an 80/20 chronological walk-forward split.
 *    - Persists dataset, horizon, model, and metrics in data/forecast_registry.json.
 */

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const HARDWARE_LOG_PATH = path.join(DATA_DIR, 'hardware_telemetry.jsonl');
const TRAFFIC_CSV_PATH = path.join(DATA_DIR, 'traffic_dataset.csv');
const REGISTRY_PATH = path.join(DATA_DIR, 'forecast_registry.json');

const HORIZON_MAP = {
  '1h': 1,
  '3h': 3,
  '6h': 6,
  '24h': 24
};

const MODEL_LABELS = {
  ridge_ar: 'Seasonal-AR(6) Fourier Ridge',
  holt_winters: 'Regime Holt-Winters Seasonal',
  seasonal_naive: 'Regime-Matched Seasonal Naive'
};

const SAMPLE_MIN_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes between persisted hardware samples
const FORECAST_CACHE_TTL_MS = 3 * 60 * 1000;  // 3-minute cache per (module, horizon, model, coords)

let lastLoggedSampleMs = 0;
const forecastCache = new Map();
const weatherForecastCache = new Map();

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

/**
 * Append a live Firebase sensor snapshot to data/hardware_telemetry.jsonl (rate-limited).
 * Ignores offline fallback defaults so synthetic defaults never pollute hardware logs.
 */
function appendHardwareSample(firebaseSensor) {
  if (!firebaseSensor || firebaseSensor.isLive !== true) {
    return false;
  }

  const now = Date.now();
  if (now - lastLoggedSampleMs < SAMPLE_MIN_INTERVAL_MS) {
    return false;
  }

  const temp = Number(firebaseSensor.temperature);
  const humidity = Number(firebaseSensor.humidity);
  if (!Number.isFinite(temp) || !Number.isFinite(humidity)) {
    return false;
  }

  try {
    ensureDataDir();
    const record = {
      timestamp: new Date(firebaseSensor.timestamp || now).toISOString(),
      temperature: Math.round(temp * 100) / 100,
      humidity: Math.round(humidity * 100) / 100,
      rainRaw: firebaseSensor.rain?.value ?? 1,
      mq2Raw: firebaseSensor.gas?.value ?? 1,
      source: 'firebase-rtdb'
    };
    fs.appendFileSync(HARDWARE_LOG_PATH, JSON.stringify(record) + '\n', 'utf8');
    lastLoggedSampleMs = now;
    return true;
  } catch (err) {
    console.warn('[Forecasting] Failed to append hardware sample:', err.message);
    return false;
  }
}

/**
 * Read logged hardware samples from data/hardware_telemetry.jsonl and bucket by hour.
 */
function readLoggedHardwareHourly() {
  if (!fs.existsSync(HARDWARE_LOG_PATH)) return [];

  try {
    const lines = fs.readFileSync(HARDWARE_LOG_PATH, 'utf8').split(/\r?\n/).filter(Boolean);
    const hourlyBuckets = new Map();

    for (const line of lines) {
      try {
        const item = JSON.parse(line);
        const dt = new Date(item.timestamp);
        if (isNaN(dt.getTime()) || !Number.isFinite(Number(item.temperature))) continue;
        // Bucket by UTC hour YYYY-MM-DDTHH:00:00.000Z
        const hourKey = new Date(Date.UTC(
          dt.getUTCFullYear(),
          dt.getUTCMonth(),
          dt.getUTCDate(),
          dt.getUTCHours(), 0, 0, 0
        )).toISOString();

        if (!hourlyBuckets.has(hourKey)) {
          hourlyBuckets.set(hourKey, { sumTemp: 0, sumHum: 0, count: 0 });
        }
        const bucket = hourlyBuckets.get(hourKey);
        bucket.sumTemp += Number(item.temperature);
        bucket.sumHum += Number(item.humidity ?? 55);
        bucket.count += 1;
      } catch (_) {
        // Skip malformed lines
      }
    }

    return Array.from(hourlyBuckets.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([timestamp, b]) => {
        const dt = new Date(timestamp);
        return {
          timestamp,
          hour: dt.getUTCHours(),
          dayOfWeek: dt.getUTCDay(),
          isWeekend: (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) ? 1 : 0,
          value: Math.round((b.sumTemp / b.count) * 100) / 100,
          humidity: Math.round((b.sumHum / b.count) * 100) / 100
        };
      });
  } catch (err) {
    console.warn('[Forecasting] Error reading hardware log:', err.message);
    return [];
  }
}

/**
 * Fetch hourly weather history (past 7 days) & future forecast (next 48h) from Open-Meteo.
 */
async function fetchOpenMeteoHourlyBundle(lat = 22.5645, lon = 72.9289) {
  const key = `${Number(lat).toFixed(2)},${Number(lon).toFixed(2)}`;
  const cached = weatherForecastCache.get(key);
  if (cached && Date.now() - cached.timestamp < FORECAST_CACHE_TTL_MS) {
    return cached.data;
  }

  const safeLat = (lat !== '' && lat !== null && lat !== false && Number.isFinite(Number(lat)) && Number(lat) >= -90 && Number(lat) <= 90) ? Number(lat) : 22.5645;
  const safeLon = (lon !== '' && lon !== null && lon !== false && Number.isFinite(Number(lon)) && Number(lon) >= -180 && Number(lon) <= 180) ? Number(lon) : 72.9289;
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${safeLat}&longitude=${safeLon}&hourly=temperature_2m,relative_humidity_2m&past_days=7&forecast_days=2&timezone=GMT`;

  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(6500) });
    if (res.ok) {
      const json = await res.json();
      const times = json?.hourly?.time || [];
      const temps = json?.hourly?.temperature_2m || [];
      const hums = json?.hourly?.relative_humidity_2m || [];

      const nowMs = Date.now();
      const past = [];
      const future = [];

      for (let i = 0; i < times.length; i++) {
        const tsStr = times[i].endsWith('Z') ? times[i] : `${times[i]}Z`;
        const dt = new Date(tsStr);
        const tempVal = Number(temps[i]);
        const humVal = Number(hums[i]);
        if (isNaN(dt.getTime()) || !Number.isFinite(tempVal)) continue;

        const entry = {
          timestamp: dt.toISOString(),
          hour: dt.getUTCHours(),
          dayOfWeek: dt.getUTCDay(),
          isWeekend: (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) ? 1 : 0,
          value: Math.round(tempVal * 100) / 100,
          humidity: Number.isFinite(humVal) ? Math.round(humVal * 100) / 100 : 60
        };

        if (dt.getTime() <= nowMs) {
          past.push(entry);
        } else {
          future.push(entry);
        }
      }

      if (past.length >= 48) {
        const data = { past, future, isLiveApi: true };
        if (weatherForecastCache.size >= 100) {
          const oldest = weatherForecastCache.keys().next().value;
          if (oldest !== undefined) weatherForecastCache.delete(oldest);
        }
        weatherForecastCache.set(key, { data, timestamp: Date.now() });
        return data;
      }
    }
  } catch (err) {
    console.warn('[Forecasting] Open-Meteo hourly fetch failed, using diurnal fallback:', err.message);
  }

  // Deterministic offline diurnal fallback (7d past + 48h future) for Anand climate
  const nowHourMs = Math.floor(Date.now() / 3600000) * 3600000;
  const past = [];
  const future = [];
  for (let offset = -168; offset <= 48; offset++) {
    const dt = new Date(nowHourMs + offset * 3600000);
    const hr = dt.getUTCHours();
    // Anand local IST is UTC+5:30 -> peak around 09:30 UTC (15:00 IST)
    const temp = 27.5 + 5.2 * Math.sin(((hr - 3.5) / 24) * 2 * Math.PI);
    const entry = {
      timestamp: dt.toISOString(),
      hour: hr,
      dayOfWeek: dt.getUTCDay(),
      isWeekend: (dt.getUTCDay() === 0 || dt.getUTCDay() === 6) ? 1 : 0,
      value: Math.round(temp * 100) / 100,
      humidity: Math.round((62 - 14 * Math.sin(((hr - 3.5) / 24) * 2 * Math.PI)) * 10) / 10
    };
    if (offset <= 0) past.push(entry);
    else future.push(entry);
  }

  const fallback = { past, future, isLiveApi: false };
  weatherForecastCache.set(key, { data: fallback, timestamp: Date.now() });
  return fallback;
}

/**
 * Load existing traffic dataset from data/traffic_dataset.csv.
 */
function loadTrafficDataset() {
  if (!fs.existsSync(TRAFFIC_CSV_PATH)) {
    throw new Error('Traffic dataset file not found');
  }

  const lines = fs.readFileSync(TRAFFIC_CSV_PATH, 'utf8').split(/\r?\n/).filter(Boolean);
  if (lines.length < 2) {
    throw new Error('Traffic dataset CSV is empty');
  }

  const headers = lines[0].split(',').map(h => h.trim());
  const idx = (name) => headers.indexOf(name);

  const records = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    if (cols.length < 7) continue;
    const timestamp = cols[idx('timestamp')];
    const speed = parseFloat(cols[idx('speed_kmh')]);
    const freeFlow = parseFloat(cols[idx('free_flow_kmh')]) || 52;
    const congestion = parseFloat(cols[idx('congestion_pct')]);
    const hour = parseInt(cols[idx('hour')], 10);
    const dow = parseInt(cols[idx('day_of_week')], 10);
    const isWeekend = parseInt(cols[idx('is_weekend')], 10) || 0;

    if (!Number.isFinite(speed)) continue;
    records.push({
      timestamp,
      hour: Number.isFinite(hour) ? hour : new Date(timestamp).getUTCHours(),
      dayOfWeek: Number.isFinite(dow) ? dow : new Date(timestamp).getUTCDay(),
      isWeekend,
      value: speed,
      freeFlowSpeed: freeFlow,
      congestionPct: Number.isFinite(congestion) ? congestion : Math.round((1 - speed / freeFlow) * 100)
    });
  }

  return records;
}

// =========================================================================
// MATH, MODELING & EVALUATION HELPERS
// =========================================================================

/**
 * Compute standard regression evaluation metrics: MAE, RMSE, MAPE, R^2.
 */
function computeMetrics(actuals, predicted) {
  const n = Math.min(actuals.length, predicted.length);
  if (n === 0) {
    return { mae: null, rmse: null, mape: null, r2: null, sampleCount: 0 };
  }

  let sumAbs = 0;
  let sumSq = 0;
  let sumApe = 0;
  let meanActual = 0;

  for (let i = 0; i < n; i++) {
    meanActual += actuals[i];
  }
  meanActual /= n;

  let ssTot = 0;
  for (let i = 0; i < n; i++) {
    const err = actuals[i] - predicted[i];
    sumAbs += Math.abs(err);
    sumSq += err * err;
    const denom = Math.max(Math.abs(actuals[i]), 1e-6);
    sumApe += Math.abs(err / denom) * 100;
    const diffMean = actuals[i] - meanActual;
    ssTot += diffMean * diffMean;
  }

  const mae = Math.round((sumAbs / n) * 1000) / 1000;
  const rmse = Math.round(Math.sqrt(sumSq / n) * 1000) / 1000;
  const mape = Math.round((sumApe / n) * 100) / 100;
  const r2 = ssTot > 1e-9 ? Math.round((1 - sumSq / ssTot) * 1000) / 1000 : 1.0;

  return { mae, rmse, mape, r2, sampleCount: n };
}

/**
 * Solve (X^T X + lambda * I) * w = X^T y via Gaussian elimination with partial pivoting.
 */
function solveRidgeOLS(X, y, lambda = 1.0) {
  const n = X.length;
  const p = X[0].length;

  // Build A = X^T X + lambda I, b = X^T y
  const A = Array.from({ length: p }, () => new Array(p).fill(0));
  const b = new Array(p).fill(0);

  for (let i = 0; i < n; i++) {
    const row = X[i];
    const target = y[i];
    for (let j = 0; j < p; j++) {
      b[j] += row[j] * target;
      for (let k = 0; k < p; k++) {
        A[j][k] += row[j] * row[k];
      }
    }
  }

  // Regularize all weights except intercept (index 0)
  for (let j = 1; j < p; j++) {
    A[j][j] += lambda;
  }
  A[0][0] += 1e-6;

  // Gaussian elimination with partial pivoting
  for (let col = 0; col < p; col++) {
    let maxRow = col;
    for (let r = col + 1; r < p; r++) {
      if (Math.abs(A[r][col]) > Math.abs(A[maxRow][col])) {
        maxRow = r;
      }
    }
    if (maxRow !== col) {
      [A[col], A[maxRow]] = [A[maxRow], A[col]];
      [b[col], b[maxRow]] = [b[maxRow], b[col]];
    }

    const pivot = Math.abs(A[col][col]) < 1e-9 ? 1e-9 : A[col][col];
    for (let r = col + 1; r < p; r++) {
      const factor = A[r][col] / pivot;
      b[r] -= factor * b[col];
      for (let k = col; k < p; k++) {
        A[r][k] -= factor * A[col][k];
      }
    }
  }

  const weights = new Array(p).fill(0);
  for (let i = p - 1; i >= 0; i--) {
    let sum = b[i];
    for (let k = i + 1; k < p; k++) {
      sum -= A[i][k] * weights[k];
    }
    weights[i] = sum / (Math.abs(A[i][i]) < 1e-9 ? 1e-9 : A[i][i]);
  }

  return weights;
}

const AR_LAGS = [1, 2, 3, 6, 12, 24];

function getModelConfig(modelOptions = {}) {
  const regimeAware = Boolean(modelOptions.regimeAware);
  return {
    regimeAware,
    harmonics: regimeAware ? 6 : 3,
    weekendInteraction: regimeAware,
    seasonalLambda: regimeAware ? 0.25 : 0.5,
    arLambda: 3.0
  };
}

/**
 * Build multi-harmonic diurnal Fourier basis with optional weekday/weekend regime interactions.
 */
function buildSeasonalFeatures(hour, isWeekend, config) {
  const theta = (2 * Math.PI * (hour % 24)) / 24;
  const wk = config.weekendInteraction ? (isWeekend ? 1 : 0) : 0;
  const features = config.weekendInteraction ? [1.0, wk] : [1.0];

  for (let k = 1; k <= config.harmonics; k++) {
    const s = Math.sin(k * theta);
    const c = Math.cos(k * theta);
    features.push(s, c);
    if (config.weekendInteraction) {
      features.push(wk * s, wk * c);
    }
  }
  return features;
}

function evalSeasonalBaseline(hour, isWeekend, seasonalWeights, config) {
  const features = buildSeasonalFeatures(hour, isWeekend, config);
  let sum = 0;
  for (let j = 0; j < features.length; j++) {
    sum += seasonalWeights[j] * features[j];
  }
  return sum;
}

function buildResidualArFeatures(residuals, idx) {
  return [
    1.0,
    residuals[idx - 1],
    residuals[idx - 2],
    residuals[idx - 3],
    residuals[idx - 6],
    residuals[idx - 12],
    residuals[idx - 24]
  ];
}

/**
 * Two-stage Seasonal-AR(6) Ridge:
 *  1) Multi-harmonic regime-aware seasonal baseline S(hour, isWeekend)
 *  2) Autoregressive Ridge on deseasonalized residuals r_t = y_t - S_t
 */
function trainRidgeArModel(records, modelOptions = {}) {
  const config = getModelConfig(modelOptions);
  const maxLag = 24;
  if (records.length - maxLag < 10) {
    throw new Error('Insufficient training samples for Seasonal-AR(6) Ridge model');
  }

  const Xs = records.map(r => buildSeasonalFeatures(r.hour, r.isWeekend || 0, config));
  const ys = records.map(r => r.value);
  const seasonalWeights = solveRidgeOLS(Xs, ys, config.seasonalLambda);

  const residuals = records.map(
    r => r.value - evalSeasonalBaseline(r.hour, r.isWeekend || 0, seasonalWeights, config)
  );

  const Xr = [];
  const yr = [];
  for (let i = maxLag; i < residuals.length; i++) {
    Xr.push(buildResidualArFeatures(residuals, i));
    yr.push(residuals[i]);
  }

  const arWeights = solveRidgeOLS(Xr, yr, config.arLambda);
  return { seasonalWeights, arWeights, config };
}

function predictRidgeArMultiStep(records, model, horizonSteps) {
  const { seasonalWeights, arWeights, config } = model;
  const residualBuffer = records.map(
    r => r.value - evalSeasonalBaseline(r.hour, r.isWeekend || 0, seasonalWeights, config)
  );
  const lastRecord = records[records.length - 1];
  const lastMs = new Date(lastRecord.timestamp).getTime();
  const predictions = [];

  for (let step = 1; step <= horizonSteps; step++) {
    const dt = new Date(lastMs + step * 3600 * 1000);
    const hr = dt.getUTCHours();
    const dow = dt.getUTCDay();
    const isWeekend = (dow === 0 || dow === 6) ? 1 : 0;
    const features = buildResidualArFeatures(residualBuffer, residualBuffer.length);
    let rPred = 0;
    for (let k = 0; k < arWeights.length; k++) {
      rPred += arWeights[k] * features[k];
    }
    residualBuffer.push(rPred);

    const pred = evalSeasonalBaseline(hr, isWeekend, seasonalWeights, config) + rPred;
    predictions.push({
      timestamp: dt.toISOString(),
      predicted: Math.round(pred * 100) / 100
    });
  }

  return predictions;
}

/**
 * Additive Holt-Winters seasonal smoothing (24h standard or weekday/weekend regime-split).
 */
function predictHoltWintersMultiStep(records, horizonSteps, modelOptions = {}) {
  const seasonLen = 24;
  const n = records.length;
  if (n < seasonLen * 2) {
    return predictSeasonalNaiveMultiStep(records, horizonSteps, modelOptions);
  }

  if (modelOptions.regimeAware) {
    const alpha = 0.20;
    const beta = 0.01;
    const gamma = 0.30;
    const initN = Math.min(n, 168);
    let level = 0;
    for (let i = 0; i < initN; i++) level += records[i].value;
    level /= initN;

    const wkdaySum = new Array(seasonLen).fill(0);
    const wkdayCnt = new Array(seasonLen).fill(0);
    const wkendSum = new Array(seasonLen).fill(0);
    const wkendCnt = new Array(seasonLen).fill(0);

    for (let i = 0; i < initN; i++) {
      const h = ((records[i].hour % seasonLen) + seasonLen) % seasonLen;
      if (records[i].isWeekend) {
        wkendSum[h] += records[i].value - level;
        wkendCnt[h] += 1;
      } else {
        wkdaySum[h] += records[i].value - level;
        wkdayCnt[h] += 1;
      }
    }

    const sWkday = wkdaySum.map((s, h) => (wkdayCnt[h] ? s / wkdayCnt[h] : 0));
    const sWkend = wkendSum.map((s, h) => (wkendCnt[h] ? s / wkendCnt[h] : 0));
    let trend = 0;

    for (let i = 0; i < n; i++) {
      const r = records[i];
      const h = ((r.hour % seasonLen) + seasonLen) % seasonLen;
      const sArr = r.isWeekend ? sWkend : sWkday;
      const prevLevel = level;
      level = alpha * (r.value - sArr[h]) + (1 - alpha) * (level + trend);
      trend = beta * (level - prevLevel) + (1 - beta) * trend;
      sArr[h] = gamma * (r.value - level) + (1 - gamma) * sArr[h];
    }

    const lastMs = new Date(records[n - 1].timestamp).getTime();
    const predictions = [];
    for (let step = 1; step <= horizonSteps; step++) {
      const dt = new Date(lastMs + step * 3600 * 1000);
      const h = dt.getUTCHours();
      const dow = dt.getUTCDay();
      const isWk = (dow === 0 || dow === 6) ? 1 : 0;
      const pred = level + step * trend + (isWk ? sWkend[h] : sWkday[h]);
      predictions.push({
        timestamp: dt.toISOString(),
        predicted: Math.round(pred * 100) / 100
      });
    }
    return predictions;
  }

  const values = records.map(r => r.value);
  const alpha = 0.35;
  const beta = 0.05;
  const gamma = 0.25;

  // Initial level & trend
  let level = values.slice(0, seasonLen).reduce((a, b) => a + b, 0) / seasonLen;
  const secondMean = values.slice(seasonLen, seasonLen * 2).reduce((a, b) => a + b, 0) / seasonLen;
  let trend = (secondMean - level) / seasonLen;

  const seasonals = new Array(seasonLen).fill(0);
  for (let i = 0; i < seasonLen; i++) {
    seasonals[i] = values[i] - level;
  }

  for (let i = seasonLen; i < n; i++) {
    const val = values[i];
    const sIdx = i % seasonLen;
    const prevLevel = level;
    level = alpha * (val - seasonals[sIdx]) + (1 - alpha) * (level + trend);
    trend = beta * (level - prevLevel) + (1 - beta) * trend;
    seasonals[sIdx] = gamma * (val - level) + (1 - gamma) * seasonals[sIdx];
  }

  const lastMs = new Date(records[n - 1].timestamp).getTime();
  const predictions = [];
  for (let step = 1; step <= horizonSteps; step++) {
    const dt = new Date(lastMs + step * 3600 * 1000);
    const sIdx = (n - 1 + step) % seasonLen;
    const pred = level + step * trend + seasonals[sIdx];
    predictions.push({
      timestamp: dt.toISOString(),
      predicted: Math.round(pred * 100) / 100
    });
  }

  return predictions;
}

/**
 * Seasonal Naive baseline: 24h lookback (or most recent matching hour + weekday/weekend regime).
 */
function predictSeasonalNaiveMultiStep(records, horizonSteps, modelOptions = {}) {
  const seasonLen = 24;
  const n = records.length;
  const lastMs = new Date(records[n - 1].timestamp).getTime();
  const predictions = [];

  for (let step = 1; step <= horizonSteps; step++) {
    const dt = new Date(lastMs + step * 3600 * 1000);
    let val;
    if (modelOptions.regimeAware) {
      const targetHour = dt.getUTCHours();
      const dow = dt.getUTCDay();
      const targetWk = (dow === 0 || dow === 6) ? 1 : 0;
      let matchIdx = n - 1;
      while (matchIdx >= 0 && !(records[matchIdx].hour === targetHour && (records[matchIdx].isWeekend || 0) === targetWk)) {
        matchIdx--;
      }
      val = matchIdx >= 0 ? records[matchIdx].value : records[n - 1].value;
    } else {
      const lookbackIdx = Math.max(0, n - seasonLen + ((step - 1) % seasonLen));
      val = records[lookbackIdx].value;
    }
    predictions.push({
      timestamp: dt.toISOString(),
      predicted: Math.round(val * 100) / 100
    });
  }

  return predictions;
}

/**
 * Dispatch multi-step prediction by model key.
 */
function runModelForecast(records, modelKey, horizonSteps, modelOptions = {}) {
  if (modelKey === 'holt_winters') {
    return predictHoltWintersMultiStep(records, horizonSteps, modelOptions);
  }
  if (modelKey === 'seasonal_naive') {
    return predictSeasonalNaiveMultiStep(records, horizonSteps, modelOptions);
  }
  // Default: ridge_ar (Seasonal-AR(6) Fourier Ridge)
  const model = trainRidgeArModel(records, modelOptions);
  return predictRidgeArMultiStep(records, model, horizonSteps);
}

/**
 * Chronological 80/20 walk-forward backtest at the target horizon H.
 */
function evaluateWalkForward(records, modelKey, horizonSteps, modelOptions = {}) {
  const splitIdx = Math.max(48, Math.floor(records.length * 0.8));
  if (splitIdx + horizonSteps >= records.length) {
    throw new Error('Dataset too small for 80/20 chronological split at requested horizon');
  }

  const trainRecords = records.slice(0, splitIdx);
  let trainedModel = null;
  if (modelKey === 'ridge_ar') {
    trainedModel = trainRidgeArModel(trainRecords, modelOptions);
  }

  const actuals = [];
  const predicted = [];
  const samplePoints = [];

  for (let origin = splitIdx; origin + horizonSteps < records.length; origin++) {
    const context = records.slice(0, origin + 1);
    const steps = modelKey === 'ridge_ar'
      ? predictRidgeArMultiStep(context, trainedModel, horizonSteps)
      : runModelForecast(context, modelKey, horizonSteps, modelOptions);

    const targetIdx = origin + horizonSteps;
    const act = records[targetIdx].value;
    const pred = steps[horizonSteps - 1].predicted;

    actuals.push(act);
    predicted.push(pred);
    samplePoints.push({
      timestamp: records[targetIdx].timestamp,
      actual: act,
      predicted: pred
    });
  }

  const metrics = computeMetrics(actuals, predicted);
  return {
    metrics,
    trainCount: splitIdx,
    testCount: actuals.length,
    backtestTail: samplePoints.slice(-24)
  };
}

// =========================================================================
// REGISTRY PERSISTENCE (data/forecast_registry.json)
// =========================================================================

function readForecastRegistry() {
  if (!fs.existsSync(REGISTRY_PATH)) {
    return { updatedAt: null, runs: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' ? { updatedAt: parsed.updatedAt || null, runs: parsed.runs || {} } : { updatedAt: null, runs: {} };
  } catch (_) {
    return { updatedAt: null, runs: {} };
  }
}

function writeRegistryEntry(entry) {
  try {
    ensureDataDir();
    const reg = readForecastRegistry();
    const key = `${entry.module}:${entry.modelKey || entry.model}:${entry.forecastHorizon}`;
    reg.runs[key] = entry;
    reg.updatedAt = new Date().toISOString();
    fs.writeFileSync(REGISTRY_PATH, JSON.stringify(reg, null, 2), 'utf8');
  } catch (err) {
    console.warn('[Forecasting] Failed to write forecast_registry.json:', err.message);
  }
}

// =========================================================================
// PUBLIC ORCHESTRATION API
// =========================================================================

function formatHourLabel(isoString) {
  const dt = new Date(isoString);
  if (isNaN(dt.getTime())) return isoString;
  return dt.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' });
}

/**
 * Generate forecast, Weather API comparison (when temperature), and evaluation metrics.
 */
async function getModuleForecast(options = {}) {
  const moduleName = options.module === 'traffic' ? 'traffic' : 'temperature';
  const horizonKey = HORIZON_MAP[options.horizon] ? options.horizon : '6h';
  const horizonSteps = HORIZON_MAP[horizonKey];
  const modelKey = MODEL_LABELS[options.model] ? options.model : 'ridge_ar';
  const rawLat = options.lat;
  const rawLon = options.lon;
  const lat = (rawLat !== '' && rawLat !== null && rawLat !== false && rawLat !== undefined && Number.isFinite(Number(rawLat)) && Number(rawLat) >= -90 && Number(rawLat) <= 90)
    ? Number(rawLat)
    : 22.5645;
  const lon = (rawLon !== '' && rawLon !== null && rawLon !== false && rawLon !== undefined && Number.isFinite(Number(rawLon)) && Number(rawLon) >= -180 && Number(rawLon) <= 180)
    ? Number(rawLon)
    : 72.9289;
  const forceRefresh = Boolean(options.forceRefresh);

  const cacheKey = `${moduleName}:${horizonKey}:${modelKey}:${lat.toFixed(2)},${lon.toFixed(2)}`;
  const cached = forecastCache.get(cacheKey);
  if (!forceRefresh && cached && Date.now() - cached.timestamp < FORECAST_CACHE_TTL_MS) {
    return cached.data;
  }

  const pruneForecastCache = () => {
    if (forecastCache.size >= 100) {
      const oldest = forecastCache.keys().next().value;
      if (oldest !== undefined) forecastCache.delete(oldest);
    }
  };

  if (moduleName === 'temperature') {
    const result = await buildTemperatureForecast(horizonKey, horizonSteps, modelKey, lat, lon, options.latestHardwareSensor);
    pruneForecastCache();
    forecastCache.set(cacheKey, { data: result, timestamp: Date.now() });
    return result;
  }

  const result = buildTrafficForecast(horizonKey, horizonSteps, modelKey);
  pruneForecastCache();
  forecastCache.set(cacheKey, { data: result, timestamp: Date.now() });
  return result;
}

async function buildTemperatureForecast(horizonKey, horizonSteps, modelKey, lat, lon, latestHardwareSensor = null) {
  const loggedHourly = readLoggedHardwareHourly();
  const openMeteo = await fetchOpenMeteoHourlyBundle(lat, lon);

  // Determine whether sufficient continuous hardware history exists (>= 48 hourly buckets)
  const hasFullLiveLog = loggedHourly.length >= 48;
  let series = loggedHourly;
  let provenance = 'Firebase RTDB Hardware Log (data/hardware_telemetry.jsonl)';
  let microclimateBiasC = 0.0;

  if (!hasFullLiveLog) {
    // Anchor 7-day Anand ambient series to live hardware sensor microclimate offset if live sensor available
    const latestApiTemp = openMeteo.past[openMeteo.past.length - 1]?.value ?? 28.0;
    if (latestHardwareSensor && latestHardwareSensor.isLive && Number.isFinite(Number(latestHardwareSensor.temperature))) {
      microclimateBiasC = Math.round((Number(latestHardwareSensor.temperature) - latestApiTemp) * 100) / 100;
    }

    series = openMeteo.past.map((pt) => ({
      ...pt,
      value: Math.round((pt.value + microclimateBiasC) * 100) / 100
    }));

    provenance = latestHardwareSensor?.isLive
      ? `Calibrated Hardware Bootstrap (${loggedHourly.length} live RTDB samples + 7d Anand baseline, offset ${microclimateBiasC >= 0 ? '+' : ''}${microclimateBiasC}°C)`
      : `Anand 7d Baseline (${loggedHourly.length} live RTDB samples logged; awaiting live ESP8266 stream)`;
  }

  const modelOptions = { regimeAware: false };
  const backtest = evaluateWalkForward(series, modelKey, horizonSteps, modelOptions);
  const futurePredictions = runModelForecast(series, modelKey, horizonSteps, modelOptions);

  // Build Weather API comparison on the same future timestamps & historical test window
  const residualStd = Math.max(0.4, backtest.metrics.rmse || 0.8);
  const futureApiByHour = new Map(openMeteo.future.map(f => [f.timestamp.slice(0, 13), f.value]));
  const pastApiByHour = new Map(openMeteo.past.map(p => [p.timestamp.slice(0, 13), p.value]));

  const forecastPoints = futurePredictions.map((pt, idx) => {
    const hourPrefix = pt.timestamp.slice(0, 13);
    const apiVal = futureApiByHour.has(hourPrefix)
      ? futureApiByHour.get(hourPrefix)
      : (openMeteo.future[idx]?.value ?? null);
    const band = Math.round(residualStd * Math.sqrt((idx + 1) / horizonSteps) * 1.28 * 100) / 100;

    return {
      timestamp: pt.timestamp,
      label: formatHourLabel(pt.timestamp),
      predicted: pt.predicted,
      lower: Math.round((pt.predicted - band) * 100) / 100,
      upper: Math.round((pt.predicted + band) * 100) / 100,
      weatherApiForecast: apiVal,
      deltaVsWeatherApi: apiVal !== null ? Math.round((pt.predicted - apiVal) * 100) / 100 : null
    };
  });

  // Evaluate Weather API baseline against actual series on the test window
  const splitIdx = backtest.trainCount;
  const apiActuals = [];
  const apiPreds = [];
  for (let i = splitIdx; i < series.length; i++) {
    const apiVal = pastApiByHour.get(series[i].timestamp.slice(0, 13));
    if (typeof apiVal === 'number') {
      apiActuals.push(series[i].value);
      apiPreds.push(apiVal);
    }
  }
  const weatherApiMetrics = computeMetrics(apiActuals, apiPreds);

  const diffs = forecastPoints.map(p => p.deltaVsWeatherApi).filter(v => v !== null);
  const meanForecastDiffC = diffs.length > 0
    ? Math.round((diffs.reduce((a, b) => a + b, 0) / diffs.length) * 100) / 100
    : microclimateBiasC;

  const historyTail = series.slice(-24).map(r => ({
    timestamp: r.timestamp,
    label: formatHourLabel(r.timestamp),
    value: r.value,
    weatherApiValue: pastApiByHour.get(r.timestamp.slice(0, 13)) ?? null
  }));

  const datasetMeta = {
    name: hasFullLiveLog ? 'Anand ESP8266 DHT Hardware Telemetry' : 'Anand Hardware + Open-Meteo 7-Day Telemetry',
    provenance,
    liveHardwareSamples: loggedHourly.length,
    samples: series.length,
    intervalMinutes: 60,
    dateRange: {
      start: series[0]?.timestamp,
      end: series[series.length - 1]?.timestamp
    },
    trainTestSplit: `80/20 chronological (${backtest.trainCount} train / ${backtest.testCount} test)`
  };

  const registryEntry = {
    module: 'temperature',
    unit: '°C',
    dataset: datasetMeta,
    forecastHorizon: horizonKey,
    horizonSteps,
    model: MODEL_LABELS[modelKey],
    modelKey,
    comparisonBaseline: 'Open-Meteo Hourly Weather API Forecast',
    metrics: {
      primaryModel: backtest.metrics,
      weatherApiBaseline: weatherApiMetrics,
      meanForecastDiffC
    },
    evaluatedAt: new Date().toISOString()
  };

  writeRegistryEntry(registryEntry);

  return {
    success: true,
    ...registryEntry,
    history: historyTail,
    forecast: forecastPoints,
    backtestTail: backtest.backtestTail
  };
}

function buildTrafficForecast(horizonKey, horizonSteps, modelKey) {
  const records = loadTrafficDataset();
  const freeFlow = records[records.length - 1]?.freeFlowSpeed || 52;
  const modelOptions = { regimeAware: true };
  const backtest = evaluateWalkForward(records, modelKey, horizonSteps, modelOptions);
  const futurePredictions = runModelForecast(records, modelKey, horizonSteps, modelOptions);

  const residualStd = Math.max(1.5, backtest.metrics.rmse || 3.0);

  const forecastPoints = futurePredictions.map((pt, idx) => {
    const speed = Math.max(8, Math.min(freeFlow, Math.round(pt.predicted * 10) / 10));
    const band = Math.round(residualStd * Math.sqrt((idx + 1) / horizonSteps) * 1.28 * 10) / 10;
    const congestionPct = Math.max(0, Math.min(100, Math.round((1 - speed / freeFlow) * 100)));

    return {
      timestamp: pt.timestamp,
      label: formatHourLabel(pt.timestamp),
      predicted: speed,
      lower: Math.max(5, Math.round((speed - band) * 10) / 10),
      upper: Math.min(freeFlow, Math.round((speed + band) * 10) / 10),
      congestionPct
    };
  });

  const historyTail = records.slice(-24).map(r => ({
    timestamp: r.timestamp,
    label: formatHourLabel(r.timestamp),
    value: r.value,
    congestionPct: r.congestionPct
  }));

  const datasetMeta = {
    name: 'Anand Arterial Traffic Benchmark Dataset',
    provenance: 'data/traffic_dataset.csv (SH 188, Station Rd, NH 48, Borsad Chokdi)',
    samples: records.length,
    intervalMinutes: 60,
    dateRange: {
      start: records[0]?.timestamp,
      end: records[records.length - 1]?.timestamp
    },
    trainTestSplit: `80/20 chronological (${backtest.trainCount} train / ${backtest.testCount} test)`
  };

  const registryEntry = {
    module: 'traffic',
    unit: 'km/h',
    freeFlowSpeed: freeFlow,
    dataset: datasetMeta,
    forecastHorizon: horizonKey,
    horizonSteps,
    model: MODEL_LABELS[modelKey],
    modelKey,
    comparisonBaseline: null,
    metrics: {
      primaryModel: backtest.metrics
    },
    evaluatedAt: new Date().toISOString()
  };

  writeRegistryEntry(registryEntry);

  return {
    success: true,
    ...registryEntry,
    history: historyTail,
    forecast: forecastPoints,
    backtestTail: backtest.backtestTail
  };
}

/**
 * Evaluate all supported (module, model, horizon) combinations and return registry.
 */
async function evaluateAllModels(options = {}) {
  const horizons = options.horizons || ['1h', '6h', '24h'];
  const models = options.models || ['ridge_ar', 'holt_winters', 'seasonal_naive'];
  const modules = options.modules || ['temperature', 'traffic'];

  for (const mod of modules) {
    for (const model of models) {
      for (const horizon of horizons) {
        await getModuleForecast({
          module: mod,
          model,
          horizon,
          forceRefresh: true,
          latestHardwareSensor: options.latestHardwareSensor
        });
      }
    }
  }

  return readForecastRegistry();
}

module.exports = {
  appendHardwareSample,
  readLoggedHardwareHourly,
  loadTrafficDataset,
  computeMetrics,
  solveRidgeOLS,
  evaluateWalkForward,
  getModuleForecast,
  evaluateAllModels,
  readForecastRegistry,
  HORIZON_MAP,
  MODEL_LABELS,
  HARDWARE_LOG_PATH,
  TRAFFIC_CSV_PATH,
  REGISTRY_PATH
};
