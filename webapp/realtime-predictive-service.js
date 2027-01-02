/**
 * Real-Time Predictive Analysis & Proactive Incident Engine
 *
 * Implements:
 * 1. Streaming Engine:
 *    - Bounded rolling telemetry buffers (120 ticks) for Temperature, Humidity, AQI, and Traffic.
 *    - Online Holt double-exponential smoothing + damped linear slope nowcasting (+5m, +15m, +30m, +60m).
 *    - Live prediction drift tracking (|Actual - Predicted|) & Z-score anomaly flagging.
 *    - Recurring pattern mining (rush-hour & thermal peak windows from benchmark/historical data).
 * 2. Proactive Incident Prediction & Mitigations:
 *    - Estimates time-to-threshold before breaches occur and emits actionable mitigation guidance.
 *    - Supports live telemetry ingestion as well as dataset replay / spike simulation for no-hardware testing.
 */

const fs = require('fs');
const path = require('path');
const forecastingService = require('./forecasting-service');

const MAX_BUFFER_SIZE = 120;
const MAX_RESIDUALS = 40;

const MODULES = ['temperature', 'traffic', 'aqi'];

const THRESHOLDS = {
  temperature: { warning: 36.0, critical: 40.0, unit: '°C', direction: 'above', minDriftDelta: 1.5 },
  traffic: { warning: 55, critical: 75, unit: '%', direction: 'above', minDriftDelta: 8.0 }, // evaluated on congestionPct
  aqi: { warning: 100, critical: 150, unit: 'AQI', direction: 'above', minDriftDelta: 18.0 }
};

function createModuleState(unit) {
  return {
    unit,
    ticks: [],              // { timestamp, value, secondaryValue, source }
    level: null,
    trendPerStep: 0,
    lastPredictedNext: null,
    residuals: [],          // { timestamp, actual, predicted, error, absError }
    lastDrift: null
  };
}

class RealtimePredictiveEngine {
  constructor() {
    this.state = {
      temperature: createModuleState('°C'),
      humidity: createModuleState('%'),
      traffic: createModuleState('km/h'),
      aqi: createModuleState('AQI')
    };
    this.replayIndex = 0;
    this.cachedPatterns = null;
    this.subscribers = new Set();
    this.lastIngestMs = 0;
  }

  /**
   * Mine recurring diurnal & rush-hour patterns from existing datasets.
   */
  getRecurringPatterns() {
    if (this.cachedPatterns) return this.cachedPatterns;

    let trafficPeakWindow = '17:00 – 20:00 IST';
    let trafficOffPeakWindow = '01:00 – 05:00 IST';
    let weekendDropPct = 22;

    try {
      const trafficRecords = forecastingService.loadTrafficDataset();
      const hourStats = Array.from({ length: 24 }, () => ({ sumCong: 0, count: 0 }));
      let wkdaySum = 0, wkdayCnt = 0, wkendSum = 0, wkendCnt = 0;

      for (const r of trafficRecords) {
        const localHour = ((r.hour % 24) + 24) % 24;
        hourStats[localHour].sumCong += r.congestionPct;
        hourStats[localHour].count += 1;
        if (r.isWeekend) {
          wkendSum += r.congestionPct;
          wkendCnt += 1;
        } else {
          wkdaySum += r.congestionPct;
          wkdayCnt += 1;
        }
      }

      const hourlyAvg = hourStats.map((s, hr) => ({
        hr,
        avg: s.count ? s.sumCong / s.count : 0
      }));
      const sortedDesc = [...hourlyAvg].sort((a, b) => b.avg - a.avg);
      const sortedAsc = [...hourlyAvg].sort((a, b) => a.avg - b.avg);

      const topH = sortedDesc[0]?.hr ?? 18;
      const lowH = sortedAsc[0]?.hr ?? 3;
      const pad = (n) => String(n).padStart(2, '0');
      trafficPeakWindow = `${pad(topH)}:00 – ${pad((topH + 2) % 24)}:00 IST`;
      trafficOffPeakWindow = `${pad(lowH)}:00 – ${pad((lowH + 3) % 24)}:00 IST`;

      const wkdayAvg = wkdayCnt ? wkdaySum / wkdayCnt : 30;
      const wkendAvg = wkendCnt ? wkendSum / wkendCnt : 24;
      if (wkdayAvg > 0) {
        weekendDropPct = Math.max(0, Math.round(((wkdayAvg - wkendAvg) / wkdayAvg) * 100));
      }
    } catch (_) {}

    this.cachedPatterns = {
      trafficPeakWindow,
      trafficOffPeakWindow,
      weekendCongestionDropPct: weekendDropPct,
      thermalPeakWindow: '14:00 – 16:30 IST',
      aqiMorningPeakWindow: '08:00 – 10:30 IST'
    };
    return this.cachedPatterns;
  }

  /**
   * Push a single observation into a module's rolling ring buffer & update online Holt state.
   */
  pushTick(moduleKey, value, extra = {}) {
    const mod = this.state[moduleKey];
    if (!mod || !Number.isFinite(Number(value))) return null;

    const numericVal = Math.round(Number(value) * 100) / 100;
    const timestamp = extra.timestamp || Date.now();
    const prevTick = mod.ticks[mod.ticks.length - 1];
    const dtMinutes = prevTick ? Math.max(0.05, (timestamp - prevTick.timestamp) / 60000) : 1.0;

    // 1. Evaluate prior 1-step prediction drift before updating filter
    if (mod.lastPredictedNext !== null) {
      const error = Math.round((numericVal - mod.lastPredictedNext) * 1000) / 1000;
      const absError = Math.abs(error);
      mod.residuals.push({
        timestamp,
        actual: numericVal,
        predicted: mod.lastPredictedNext,
        error,
        absError
      });
      if (mod.residuals.length > MAX_RESIDUALS) {
        mod.residuals.shift();
      }
      mod.lastDrift = {
        actual: numericVal,
        predicted: mod.lastPredictedNext,
        error,
        absError,
        zScore: this.computeResidualZScore(mod.residuals, absError)
      };
    }

    // 2. Online Holt double-exponential smoothing update
    const alpha = 0.42;
    const beta = 0.18;
    if (mod.level === null) {
      mod.level = numericVal;
      mod.trendPerStep = 0;
    } else {
      const prevLevel = mod.level;
      mod.level = alpha * numericVal + (1 - alpha) * (mod.level + mod.trendPerStep);
      mod.trendPerStep = beta * (mod.level - prevLevel) + (1 - beta) * mod.trendPerStep;
    }

    // Store next 1-step expectation for drift check on next tick
    mod.lastPredictedNext = Math.round((mod.level + mod.trendPerStep) * 100) / 100;

    const tick = {
      timestamp,
      value: numericVal,
      dtMinutes,
      secondaryValue: extra.secondaryValue ?? null,
      source: extra.source || 'live-api'
    };
    mod.ticks.push(tick);
    if (mod.ticks.length > MAX_BUFFER_SIZE) {
      mod.ticks.shift();
    }

    return tick;
  }

  computeResidualZScore(residuals, latestAbsError) {
    if (residuals.length < 5) return 0;
    const vals = residuals.slice(0, -1).map(r => r.absError);
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const variance = vals.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / vals.length;
    const std = Math.max(0.05, Math.sqrt(variance));
    return Math.round(((latestAbsError - mean) / std) * 100) / 100;
  }

  /**
   * Compute slope per hour over recent rolling ticks (ordinary least squares).
   */
  computeSlopePerHour(ticks) {
    if (!ticks || ticks.length < 2) return 0;
    const recent = ticks.slice(-15);
    const t0 = recent[0].timestamp;
    const xs = recent.map(t => (t.timestamp - t0) / 3600000); // hours
    const ys = recent.map(t => t.value);

    const n = xs.length;
    const meanX = xs.reduce((a, b) => a + b, 0) / n;
    const meanY = ys.reduce((a, b) => a + b, 0) / n;

    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      num += (xs[i] - meanX) * (ys[i] - meanY);
      den += (xs[i] - meanX) * (xs[i] - meanX);
    }

    if (den < 1e-8) return 0;
    const slope = num / den;
    // Clamp extreme instantaneous spikes from tiny elapsed dt
    return Math.round(Math.max(-25, Math.min(25, slope)) * 100) / 100;
  }

  /**
   * Generate damped short-term nowcast points (+5m, +15m, +30m, +60m).
   */
  buildNowcastSeries(moduleKey) {
    const mod = this.state[moduleKey];
    if (!mod || mod.ticks.length === 0) return [];

    const latest = mod.ticks[mod.ticks.length - 1];
    const slopePerHour = this.computeSlopePerHour(mod.ticks);
    const horizonsMin = [5, 15, 30, 60];

    // Residual spread for confidence envelope
    const absErrs = mod.residuals.map(r => r.absError);
    const avgErr = absErrs.length > 0 ? absErrs.reduce((a, b) => a + b, 0) / absErrs.length : 0.4;

    return horizonsMin.map((mins) => {
      // Damping factor avoids linear overshoot over 60m
      const hours = mins / 60;
      const dampedHours = hours * (1 - 0.15 * hours);
      let projected = latest.value + slopePerHour * dampedHours;

      if (moduleKey === 'traffic') {
        projected = Math.max(8, Math.min(80, projected));
      } else if (moduleKey === 'aqi') {
        projected = Math.max(5, Math.min(500, projected));
      } else if (moduleKey === 'humidity') {
        projected = Math.max(5, Math.min(100, projected));
      }

      const band = Math.round(Math.max(0.2, avgErr) * Math.sqrt(mins / 15) * 100) / 100;
      const ts = new Date(latest.timestamp + mins * 60000).toISOString();

      return {
        horizonMinutes: mins,
        label: `+${mins}m`,
        timestamp: ts,
        predicted: Math.round(projected * 100) / 100,
        lower: Math.round((projected - band) * 100) / 100,
        upper: Math.round((projected + band) * 100) / 100
      };
    });
  }

  /**
   * Ingest a live unified dashboard payload from smartcity-service.js.
   */
  ingestLiveSnapshot(unifiedData) {
    if (!unifiedData) return;
    const now = Date.now();
    // Throttle duplicate calls inside 2 seconds
    if (now - this.lastIngestMs < 2000) return;
    this.lastIngestMs = now;

    // Temperature: prefer live hardware sensor if live, else live cityWeather
    const fb = unifiedData.firebaseSensor;
    const cw = unifiedData.cityWeather;
    const tempVal = (fb?.isLive && Number.isFinite(Number(fb.temperature)))
      ? Number(fb.temperature)
      : Number(cw?.temperature);

    const tempSource = (fb?.isLive && Number.isFinite(Number(fb.temperature)))
      ? 'firebase-hardware'
      : 'weather-api';

    if (Number.isFinite(tempVal)) {
      this.pushTick('temperature', tempVal, {
        timestamp: now,
        source: tempSource,
        secondaryValue: cw?.feelsLike ?? null
      });
    }

    const humVal = (fb?.isLive && Number.isFinite(Number(fb.humidity)))
      ? Number(fb.humidity)
      : Number(cw?.humidity);
    if (Number.isFinite(humVal)) {
      this.pushTick('humidity', humVal, { timestamp: now, source: tempSource });
    }

    const aqiVal = Number(unifiedData.airQuality?.aqi);
    if (Number.isFinite(aqiVal)) {
      this.pushTick('aqi', aqiVal, { timestamp: now, source: 'air-quality-api' });
    }

    const traffic = unifiedData.traffic;
    if (traffic && Number.isFinite(Number(traffic.currentSpeed))) {
      this.pushTick('traffic', Number(traffic.currentSpeed), {
        timestamp: now,
        source: traffic.isRealData ? 'mappls-traffic' : 'traffic-baseline',
        secondaryValue: Number(traffic.congestionIndex ?? 0)
      });
    }

    this.notifySubscribers();
  }

  /**
   * Step one tick from data/traffic_dataset.csv + diurnal thermal curve (no-hardware replay mode).
   */
  stepDatasetReplay() {
    const records = forecastingService.loadTrafficDataset();
    if (!records || records.length === 0) return null;

    const idx = this.replayIndex % records.length;
    this.replayIndex += 1;
    const rec = records[idx];
    const now = Date.now();

    // Synthesize corresponding diurnal Anand temperature for the replay hour
    const hr = rec.hour;
    const temp = Math.round((27.8 + 5.6 * Math.sin(((hr - 3.5) / 24) * 2 * Math.PI)) * 100) / 100;
    const aqi = Math.round(52 + rec.congestionPct * 0.95);

    this.pushTick('traffic', rec.value, {
      timestamp: now,
      source: 'dataset-replay',
      secondaryValue: rec.congestionPct
    });
    this.pushTick('temperature', temp, {
      timestamp: now,
      source: 'dataset-replay'
    });
    this.pushTick('aqi', aqi, {
      timestamp: now,
      source: 'dataset-replay'
    });

    this.notifySubscribers();
    return { index: idx, record: rec, temp, aqi };
  }

  /**
   * Inject synthetic ramp or spike ticks for testing proactive incident detection & drift alerts.
   */
  simulateIncidentScenario(preset = 'heat_ramp', customPayload = null) {
    const activeMod = (customPayload?.activeModule === 'traffic' || customPayload?.activeModule === 'aqi')
      ? customPayload.activeModule
      : 'temperature';

    if (preset === 'reset') {
      this.state.temperature = createModuleState('°C');
      this.state.humidity = createModuleState('%');
      this.state.traffic = createModuleState('km/h');
      this.state.aqi = createModuleState('AQI');
      this.notifySubscribers();
      return { preset, activeModule: activeMod, summary: this.getPredictiveSummary(activeMod) };
    }

    const getNextStartMs = (moduleKey) => {
      const last = this.state[moduleKey]?.ticks?.slice(-1)[0];
      return Math.max(Date.now(), (last?.timestamp || 0) + 60000);
    };

    if (preset === 'heat_ramp') {
      // Reset temperature buffer so ramp slope is clean and monotonic forward in time
      this.state.temperature = createModuleState('°C');
      const startMs = getNextStartMs('temperature');
      const temps = [32.4, 33.1, 33.9, 34.7, 35.4];
      temps.forEach((v, i) => {
        this.pushTick('temperature', v, {
          timestamp: startMs + i * 10 * 60000,
          source: 'simulated-ramp'
        });
      });
      this.notifySubscribers();
      return { preset, activeModule: 'temperature', summary: this.getPredictiveSummary('temperature') };
    }

    if (preset === 'traffic_jam') {
      this.state.traffic = createModuleState('km/h');
      const startMs = getNextStartMs('traffic');
      const speeds = [40, 36.5, 33, 29.5, 26.5];
      speeds.forEach((spd, i) => {
        const cong = Math.round((1 - spd / 52) * 100);
        this.pushTick('traffic', spd, {
          timestamp: startMs + i * 10 * 60000,
          source: 'simulated-jam',
          secondaryValue: cong
        });
      });
      this.notifySubscribers();
      return { preset, activeModule: 'traffic', summary: this.getPredictiveSummary('traffic') };
    }

    if (preset === 'spike') {
      const targetMod = activeMod;
      const startMs = getNextStartMs(targetMod);
      if (targetMod === 'traffic') {
        const baseSpd = this.state.traffic.ticks.slice(-1)[0]?.value ?? 36;
        for (let i = 0; i < 6; i++) {
          const spd = baseSpd + (i % 2 === 0 ? 0.3 : -0.3);
          this.pushTick('traffic', spd, {
            timestamp: startMs + i * 60000,
            source: 'simulated-baseline',
            secondaryValue: Math.round((1 - spd / 52) * 100)
          });
        }
        const spikeSpd = Math.max(8, baseSpd - 18);
        this.pushTick('traffic', spikeSpd, {
          timestamp: startMs + 6 * 60000,
          source: 'simulated-spike',
          secondaryValue: Math.round((1 - spikeSpd / 52) * 100)
        });
      } else {
        const baseTemp = this.state.temperature.ticks.slice(-1)[0]?.value ?? 28.5;
        for (let i = 0; i < 6; i++) {
          this.pushTick('temperature', baseTemp + (i % 2 === 0 ? 0.1 : -0.1), {
            timestamp: startMs + i * 60000,
            source: 'simulated-baseline'
          });
        }
        this.pushTick('temperature', baseTemp + 9.5, {
          timestamp: startMs + 6 * 60000,
          source: 'simulated-spike'
        });
      }
      this.notifySubscribers();
      return { preset, activeModule: targetMod, summary: this.getPredictiveSummary(targetMod) };
    }

    if (
      customPayload &&
      typeof customPayload.module === 'string' &&
      Object.prototype.hasOwnProperty.call(this.state, customPayload.module) &&
      Number.isFinite(Number(customPayload.value))
    ) {
      const modKey = customPayload.module;
      const startMs = getNextStartMs(modKey);
      const secVal = customPayload.secondaryValue !== undefined && customPayload.secondaryValue !== null && customPayload.secondaryValue !== ''
        ? Number(customPayload.secondaryValue)
        : null;
      this.pushTick(modKey, Number(customPayload.value), {
        timestamp: startMs,
        source: 'simulated-custom',
        secondaryValue: Number.isFinite(secVal) ? secVal : null
      });
      this.notifySubscribers();
      return { preset, activeModule: modKey, summary: this.getPredictiveSummary(modKey) };
    }

    this.notifySubscribers();
    return { preset, activeModule: activeMod, summary: this.getPredictiveSummary(activeMod) };
  }

  /**
   * Evaluate proactive incident predictions & mitigation actions across all modules.
   */
  evaluateProactiveIncidents() {
    const incidents = [];

    // 1. Thermal / Heat Breach Prediction
    const tempMod = this.state.temperature;
    if (tempMod.ticks.length > 0) {
      const latestTemp = tempMod.ticks[tempMod.ticks.length - 1].value;
      const slopeHr = this.computeSlopePerHour(tempMod.ticks);
      const nowcasts = this.buildNowcastSeries('temperature');
      const proj60 = nowcasts[nowcasts.length - 1]?.predicted ?? latestTemp;
      const cfg = THRESHOLDS.temperature;

      if (latestTemp >= cfg.warning) {
        const isCrit = latestTemp >= cfg.critical;
        incidents.push({
          id: 'HEAT_THRESHOLD_ACTIVE',
          module: 'temperature',
          severity: isCrit ? 'critical' : 'warning',
          status: 'ACTIVE',
          title: isCrit ? 'Critical Heat Threshold Exceeded' : 'Elevated Heat Threshold Reached',
          predictedInMinutes: 0,
          currentValue: latestTemp,
          projectedValue: proj60,
          threshold: isCrit ? cfg.critical : cfg.warning,
          unit: '°C',
          recommendedAction: 'Trigger public heat advisory, activate shaded cooling stations, and monitor transformer loads.'
        });
      } else if (slopeHr > 0.25 && proj60 >= cfg.warning) {
        const minsToBreach = Math.max(1, Math.round(((cfg.warning - latestTemp) / slopeHr) * 60));
        incidents.push({
          id: 'HEAT_THRESHOLD_PREDICTED',
          module: 'temperature',
          severity: 'warning',
          status: 'PREDICTED',
          title: `Heat Threshold (${cfg.warning}°C) Predicted in ~${minsToBreach} min`,
          predictedInMinutes: minsToBreach,
          currentValue: latestTemp,
          projectedValue: proj60,
          threshold: cfg.warning,
          unit: '°C',
          recommendedAction: 'Pre-issue municipal heat alert and schedule HVAC/grid load balancing before peak.'
        });
      }

      this.checkDriftAnomaly('temperature', tempMod, cfg.minDriftDelta, incidents);
    }

    // 2. Traffic Bottleneck / Congestion Prediction
    const trafMod = this.state.traffic;
    if (trafMod.ticks.length > 0) {
      const latestTick = trafMod.ticks[trafMod.ticks.length - 1];
      const freeFlow = 52;
      const curCong = latestTick.secondaryValue != null
        ? latestTick.secondaryValue
        : Math.max(0, Math.min(100, Math.round((1 - latestTick.value / freeFlow) * 100)));

      const congTicks = trafMod.ticks.map(t => ({
        timestamp: t.timestamp,
        value: t.secondaryValue != null
          ? t.secondaryValue
          : Math.max(0, Math.min(100, (1 - t.value / freeFlow) * 100))
      }));
      const congSlopeHr = this.computeSlopePerHour(congTicks);
      const projCong60 = Math.min(100, Math.round((curCong + congSlopeHr * 0.85) * 10) / 10);
      const cfg = THRESHOLDS.traffic;

      if (curCong >= cfg.warning) {
        const isCrit = curCong >= cfg.critical;
        incidents.push({
          id: 'TRAFFIC_CONGESTION_ACTIVE',
          module: 'traffic',
          severity: isCrit ? 'critical' : 'warning',
          status: 'ACTIVE',
          title: isCrit ? 'Severe Arterial Congestion Active' : 'High Traffic Congestion Active',
          predictedInMinutes: 0,
          currentValue: curCong,
          projectedValue: projCong60,
          threshold: isCrit ? cfg.critical : cfg.warning,
          unit: '%',
          recommendedAction: 'Divert SH 188 & Station Rd traffic toward NH 48 Samarkha Expressway; extend arterial green phases.'
        });
      } else if (congSlopeHr > 2.0 && projCong60 >= cfg.warning) {
        const minsToBreach = Math.max(1, Math.round(((cfg.warning - curCong) / congSlopeHr) * 60));
        incidents.push({
          id: 'TRAFFIC_BOTTLENECK_PREDICTED',
          module: 'traffic',
          severity: 'warning',
          status: 'PREDICTED',
          title: `Congestion Bottleneck (>=${cfg.warning}%) Predicted in ~${minsToBreach} min`,
          predictedInMinutes: minsToBreach,
          currentValue: curCong,
          projectedValue: projCong60,
          threshold: cfg.warning,
          unit: '%',
          recommendedAction: 'Pre-emptively adjust Borsad Chokdi / Station Rd signal timings and push commuter reroute notice.'
        });
      }

      this.checkDriftAnomaly('traffic', trafMod, cfg.minDriftDelta, incidents);
    }

    // 3. Air Quality Degradation Prediction
    const aqiMod = this.state.aqi;
    if (aqiMod.ticks.length > 0) {
      const latestAqi = aqiMod.ticks[aqiMod.ticks.length - 1].value;
      const slopeHr = this.computeSlopePerHour(aqiMod.ticks);
      const nowcasts = this.buildNowcastSeries('aqi');
      const proj60 = nowcasts[nowcasts.length - 1]?.predicted ?? latestAqi;
      const cfg = THRESHOLDS.aqi;

      if (latestAqi >= cfg.warning) {
        const isCrit = latestAqi >= cfg.critical;
        incidents.push({
          id: 'AQI_HAZARD_ACTIVE',
          module: 'aqi',
          severity: isCrit ? 'critical' : 'warning',
          status: 'ACTIVE',
          title: isCrit ? 'Unhealthy Air Quality Active' : 'Sensitive-Group AQI Threshold Exceeded',
          predictedInMinutes: 0,
          currentValue: latestAqi,
          projectedValue: proj60,
          threshold: isCrit ? cfg.critical : cfg.warning,
          unit: 'AQI',
          recommendedAction: 'Issue respiratory advisory for sensitive groups and enforce dust/idling restrictions at junctions.'
        });
      } else if (slopeHr > 4.0 && proj60 >= cfg.warning) {
        const minsToBreach = Math.max(1, Math.round(((cfg.warning - latestAqi) / slopeHr) * 60));
        incidents.push({
          id: 'AQI_SPIKE_PREDICTED',
          module: 'aqi',
          severity: 'warning',
          status: 'PREDICTED',
          title: `AQI Degradation (>=${cfg.warning}) Predicted in ~${minsToBreach} min`,
          predictedInMinutes: minsToBreach,
          currentValue: latestAqi,
          projectedValue: proj60,
          threshold: cfg.warning,
          unit: 'AQI',
          recommendedAction: 'Alert local monitoring zones and curb heavy-vehicle idling along Station Road.'
        });
      }

      this.checkDriftAnomaly('aqi', aqiMod, cfg.minDriftDelta, incidents);
    }

    // Sort critical first, then shortest predictedInMinutes
    const rank = { critical: 0, warning: 1, info: 2 };
    incidents.sort((a, b) => (rank[a.severity] - rank[b.severity]) || (a.predictedInMinutes - b.predictedInMinutes));

    return incidents;
  }

  checkDriftAnomaly(moduleKey, mod, minDelta, incidents) {
    const drift = mod.lastDrift;
    if (!drift) return;
    if (drift.absError >= minDelta && (drift.zScore >= 2.2 || mod.residuals.length < 5)) {
      incidents.push({
        id: `DRIFT_ANOMALY_${moduleKey.toUpperCase()}`,
        module: moduleKey,
        severity: 'warning',
        status: 'ACTIVE',
        title: `Sudden ${moduleKey.toUpperCase()} Prediction Drift (|Δ|=${drift.absError})`,
        predictedInMinutes: 0,
        currentValue: drift.actual,
        projectedValue: drift.predicted,
        threshold: minDelta,
        unit: mod.unit,
        zScore: drift.zScore,
        recommendedAction: 'Flag sudden spike for sensor validation or Fog-level outlier isolation (Phase C security hook).'
      });
    }
  }

  /**
   * Build full real-time predictive summary payload for a target module.
   */
  getPredictiveSummary(moduleKey = 'temperature') {
    const validModule = MODULES.includes(moduleKey) ? moduleKey : 'temperature';
    const mod = this.state[validModule];
    const latestTick = mod.ticks[mod.ticks.length - 1] || null;
    const slopePerHour = this.computeSlopePerHour(mod.ticks);
    const nowcast = this.buildNowcastSeries(validModule);
    const incidents = this.evaluateProactiveIncidents();
    const patterns = this.getRecurringPatterns();

    const absErrs = mod.residuals.map(r => r.absError);
    const liveMae = absErrs.length > 0
      ? Math.round((absErrs.reduce((a, b) => a + b, 0) / absErrs.length) * 1000) / 1000
      : null;

    return {
      success: true,
      module: validModule,
      unit: mod.unit,
      timestamp: new Date().toISOString(),
      bufferCount: mod.ticks.length,
      currentValue: latestTick?.value ?? null,
      secondaryValue: latestTick?.secondaryValue ?? null,
      source: latestTick?.source ?? 'awaiting-stream',
      trendSlopePerHour: slopePerHour,
      trendDirection: slopePerHour > 0.15 ? 'rising' : (slopePerHour < -0.15 ? 'falling' : 'stable'),
      nowcast,
      recentTicks: mod.ticks.slice(-20).map(t => ({
        timestamp: new Date(t.timestamp).toISOString(),
        label: new Date(t.timestamp).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' }),
        value: t.value,
        secondaryValue: t.secondaryValue
      })),
      drift: {
        latest: mod.lastDrift,
        rollingMae: liveMae,
        evaluatedTicks: mod.residuals.length
      },
      patterns,
      proactiveIncidents: incidents
    };
  }

  subscribe(listener) {
    this.subscribers.add(listener);
    return () => this.subscribers.delete(listener);
  }

  notifySubscribers() {
    for (const fn of this.subscribers) {
      try {
        fn();
      } catch (_) {}
    }
  }
}

const singleton = new RealtimePredictiveEngine();
const replayEngine = new RealtimePredictiveEngine();

module.exports = singleton;
module.exports.replayEngine = replayEngine;
module.exports.RealtimePredictiveEngine = RealtimePredictiveEngine;
module.exports.THRESHOLDS = THRESHOLDS;
