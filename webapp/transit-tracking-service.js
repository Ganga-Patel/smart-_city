/**
 * Live Vehicle / City Bus GPS Tracking Service (Transport Module)
 *
 * Features:
 *  1. Tracks 3 live Anand Municipal / Shuttle Bus routes aligned to Anand corridors (SH 188, Station Rd, Borsad Chokdi, NH 48).
 *  2. Computes Haversine distance, bearing/heading (0-360 deg), live ETA to next stop, and breadcrumb GPS trails.
 *  3. Supports real hardware/MQTT GPS pings (POST /api/transit/ingest & smartcity/vehicles/+/gps) + SSE streaming (/api/transit/stream).
 *  4. Includes Play/Pause/Step live vehicle simulator so all buses glide along Anand roads smoothly without physical GPS hardware.
 */

const fs = require('fs');
const path = require('path');
const { isValidCoordinates } = require('./telemetry-schema');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_HISTORY_PATH = path.join(ROOT_DIR, 'data', 'transit_gps_history.jsonl');
const DEFAULT_ETA_EVAL_PATH = path.join(ROOT_DIR, 'data', 'transit_eta_evaluation.json');
const MAX_TRAIL_POINTS = 28;
const MAX_HISTORY_RECORDS = 1000;
const WALK_SPEED_KMH = 4.8;

const SIMULATION_SCENARIOS = {
  normal: {
    id: 'normal',
    label: 'Normal Urban Flow',
    speedFactor: 1.0,
    dwellSec: 15,
    delayedVehicleId: null
  },
  rush_hour: {
    id: 'rush_hour',
    label: 'Evening Rush Hour (Congested)',
    speedFactor: 0.55,
    dwellSec: 25,
    delayedVehicleId: null
  },
  delay_incident: {
    id: 'delay_incident',
    label: 'Breakdown / Hold Delay (BUS-102)',
    speedFactor: 0.9,
    dwellSec: 18,
    delayedVehicleId: 'BUS-102'
  }
};

const ANAND_TRANSIT_ROUTES = {
  R1: {
    routeId: 'R1',
    routeName: 'Junction – V.V. Nagar Shuttle (SH 188)',
    color: '#0ea5e9',
    stops: [
      { name: 'Anand Railway Junction', lat: 22.5642, lon: 72.9554 },
      { name: 'Station Road Bus Stand', lat: 22.5620, lon: 72.9480 },
      { name: 'Town Hall / City Center', lat: 22.5630, lon: 72.9385 },
      { name: 'NDDB Campus Gate', lat: 22.5595, lon: 72.9355 },
      { name: 'V.V. Nagar Mota Bazaar', lat: 22.5525, lon: 72.9295 },
      { name: 'Bhaikaka Statue / SPU', lat: 22.5480, lon: 72.9215 }
    ]
  },
  R2: {
    routeId: 'R2',
    routeName: 'Amul Dairy – Borsad Chokdi Express',
    color: '#10b981',
    stops: [
      { name: 'Amul Dairy Terminal', lat: 22.5585, lon: 72.9600 },
      { name: 'Ganesh Crossing', lat: 22.5580, lon: 72.9410 },
      { name: 'Sardar Bagh Square', lat: 22.5500, lon: 72.9440 },
      { name: 'Borsad Chokdi Hub', lat: 22.5450, lon: 72.9460 },
      { name: 'Chikhodra Rd Stand', lat: 22.5360, lon: 72.9485 }
    ]
  },
  R3: {
    routeId: 'R3',
    routeName: 'Samarkha NH-48 Corridor Bus',
    color: '#a855f7',
    stops: [
      { name: 'Samarkha Chowkdi North', lat: 22.5930, lon: 72.9820 },
      { name: 'Bakrol Express Gate', lat: 22.5810, lon: 72.9790 },
      { name: 'NDDB Highway Bypass', lat: 22.5690, lon: 72.9765 },
      { name: 'Vadtal Crossing', lat: 22.5550, lon: 72.9745 },
      { name: 'NH-48 South Plaza', lat: 22.5410, lon: 72.9720 }
    ]
  }
};

const INITIAL_FLEET_SPECS = [
  {
    vehicleId: 'BUS-101',
    label: 'Anand City Bus 101',
    vehicleType: 'city-bus',
    routeId: 'R1',
    segmentIndex: 0,
    segmentProgress: 0.35,
    direction: 1,
    speedKmh: 28.4,
    passengers: 24,
    capacity: 45
  },
  {
    vehicleId: 'BUS-102',
    label: 'Anand Electric Bus 102',
    vehicleType: 'ev-bus',
    routeId: 'R2',
    segmentIndex: 1,
    segmentProgress: 0.5,
    direction: 1,
    speedKmh: 24.8,
    passengers: 31,
    capacity: 40
  },
  {
    vehicleId: 'BUS-103',
    label: 'NH-48 Express Shuttle 103',
    vehicleType: 'express-bus',
    routeId: 'R3',
    segmentIndex: 2,
    segmentProgress: 0.2,
    direction: -1,
    speedKmh: 46.2,
    passengers: 18,
    capacity: 50
  }
];

function round(val, digits = 4) {
  const f = Math.pow(10, digits);
  return Math.round(val * f) / f;
}

function haversineKm(lat1, lon1, lat2, lon2) {
  if (!isValidCoordinates(lat1, lon1) || !isValidCoordinates(lat2, lon2)) return 0;
  const R = 6371;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function computeBearingDeg(lat1, lon1, lat2, lon2) {
  if (!isValidCoordinates(lat1, lon1) || !isValidCoordinates(lat2, lon2)) return 0;
  const toRad = d => (d * Math.PI) / 180;
  const toDeg = r => (r * 180) / Math.PI;
  const phi1 = toRad(lat1);
  const phi2 = toRad(lat2);
  const dLon = toRad(lon2 - lon1);
  const y = Math.sin(dLon) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLon);
  return round((toDeg(Math.atan2(y, x)) + 360) % 360, 1);
}

function formatEtaText(etaSec) {
  const sec = Math.max(0, Math.round(etaSec));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

class TransitTrackingService {
  constructor(options = {}) {
    this.historyPath = options.historyPath || DEFAULT_HISTORY_PATH;
    this.etaEvalPath = options.etaEvalPath || DEFAULT_ETA_EVAL_PATH;
    this.db = options.db || null;
    this.vehicles = new Map();
    this.subscribers = new Set();
    this.simTimer = null;
    this.simIntervalMs = 2000;
    this.stepCounter = 0;
    this.scenario = 'normal';
    this.delayedVehicleId = null;
    this.simClockSec = {};
    this.etaCheckpoints = new Map();
    this.etaErrorSamples = [];

    this.initDefaultFleet();
  }

  getScenarioConfig() {
    const base = SIMULATION_SCENARIOS[this.scenario] || SIMULATION_SCENARIOS.normal;
    return {
      ...base,
      delayedVehicleId: this.scenario === 'delay_incident' ? (this.delayedVehicleId || base.delayedVehicleId) : null
    };
  }

  setSimulationScenario(scenario = 'normal', delayedVehicleId = null) {
    const key = SIMULATION_SCENARIOS[scenario] ? scenario : 'normal';
    this.scenario = key;
    this.delayedVehicleId = key === 'delay_incident' ? (delayedVehicleId || 'BUS-102') : null;
    this.notifySubscribers();
    return this.getFleetSummary();
  }

  setFirebaseDb(db) {
    this.db = db || null;
  }

  subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  notifySubscribers() {
    const summary = this.getFleetSummary();
    for (const fn of this.subscribers) {
      try {
        fn(summary);
      } catch (_) {}
    }
  }

  initDefaultFleet() {
    const now = Date.now();
    for (const spec of INITIAL_FLEET_SPECS) {
      const route = ANAND_TRANSIT_ROUTES[spec.routeId];
      const stops = route.stops;
      const a = stops[spec.segmentIndex];
      const b = stops[Math.min(stops.length - 1, spec.segmentIndex + 1)];
      const lat = round(a.lat + (b.lat - a.lat) * spec.segmentProgress, 6);
      const lon = round(a.lon + (b.lon - a.lon) * spec.segmentProgress, 6);
      const nextStopIdx = spec.direction > 0 ? Math.min(stops.length - 1, spec.segmentIndex + 1) : spec.segmentIndex;
      const headingDeg = spec.direction > 0
        ? computeBearingDeg(a.lat, a.lon, b.lat, b.lon)
        : computeBearingDeg(b.lat, b.lon, a.lat, a.lon);

      this.vehicles.set(spec.vehicleId, {
        ...spec,
        routeName: route.routeName,
        routeColor: route.color,
        lat,
        lon,
        headingDeg,
        nextStopIndex: nextStopIdx,
        nextStopName: stops[nextStopIdx].name,
        satellites: 9,
        source: 'fog-transit-init',
        lastUpdatedAt: new Date(now).toISOString(),
        lastUpdatedMs: now,
        trail: [{ lat, lon, timestamp: now }]
      });
    }
  }

  appendHistoryRecord(rec) {
    try {
      const dir = path.dirname(this.historyPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      let lines = [];
      if (fs.existsSync(this.historyPath)) {
        lines = fs.readFileSync(this.historyPath, 'utf8').split(/\r?\n/).filter(Boolean);
      }
      lines.push(JSON.stringify(rec));
      if (lines.length > MAX_HISTORY_RECORDS) {
        lines = lines.slice(-MAX_HISTORY_RECORDS);
      }
      fs.writeFileSync(this.historyPath, lines.join('\n') + '\n', 'utf8');
    } catch (_) {}
  }

  mirrorToFirebaseAsync(vehicle) {
    if (!this.db) return;
    try {
      this.db.ref(`vehicles/${vehicle.vehicleId}`).set({
        vehicleId: vehicle.vehicleId,
        routeId: vehicle.routeId,
        lat: vehicle.lat,
        lon: vehicle.lon,
        speedKmh: vehicle.speedKmh,
        headingDeg: vehicle.headingDeg,
        nextStopName: vehicle.nextStopName,
        passengers: vehicle.passengers,
        capacity: vehicle.capacity,
        lastUpdatedAt: vehicle.lastUpdatedAt
      }).catch(() => {});
    } catch (_) {}
  }

  computeEtaAndStatus(vehicle) {
    const route = ANAND_TRANSIT_ROUTES[vehicle.routeId];
    const scen = this.getScenarioConfig();
    const isDelayed = scen.delayedVehicleId === vehicle.vehicleId;

    let distanceToNextKm = 0.45;
    let nextStopName = vehicle.nextStopName || 'Terminus';
    if (route && route.stops.length > 0) {
      const stop = route.stops[vehicle.nextStopIndex] || route.stops[0];
      nextStopName = stop.name;
      distanceToNextKm = haversineKm(vehicle.lat, vehicle.lon, stop.lat, stop.lon);
    }

    const effectiveSpeed = isDelayed
      ? 0
      : Math.max(8, (Number(vehicle.speedKmh) || 24) * scen.speedFactor);
    const etaSec = isDelayed
      ? 480
      : Math.max(10, Math.round((distanceToNextKm / effectiveSpeed) * 3600));
    const etaText = isDelayed ? '8m+ (Hold)' : formatEtaText(etaSec);

    const baseOcc = Math.round(((vehicle.passengers || 0) / Math.max(1, vehicle.capacity || 45)) * 100);
    const occPct = Math.min(100, this.scenario === 'rush_hour' ? Math.round(baseOcc * 1.2) : baseOcc);
    const loadStatus = isDelayed
      ? 'DELAYED'
      : (occPct >= 85 ? 'CROWDED' : (effectiveSpeed >= 35 ? 'EXPRESS' : 'ON TIME'));

    return {
      distanceToNextKm: round(distanceToNextKm, 2),
      nextStopName,
      effectiveSpeedKmh: round(effectiveSpeed, 1),
      etaSeconds: etaSec,
      etaText,
      occupancyPct: occPct,
      status: loadStatus,
      delayed: isDelayed
    };
  }

  /**
   * Trace remaining route segments (including terminus turnaround) to any target stop
   * and compute path-following road distance, stops away, intermediate dwell, and traffic ETA.
   */
  computePathEtaToStop(vehicle, targetStopIndex) {
    const route = ANAND_TRANSIT_ROUTES[vehicle.routeId];
    if (!route || !Array.isArray(route.stops) || route.stops.length < 2) {
      return { stopsAway: 0, routeDistanceKm: 0, etaSeconds: 30, etaText: '30s', delayed: false };
    }

    const stops = route.stops;
    const tgtIdx = Math.max(0, Math.min(stops.length - 1, targetStopIndex));
    let curSeg = Number.isInteger(vehicle.segmentIndex) ? vehicle.segmentIndex : 0;
    const prog = Number.isFinite(vehicle.segmentProgress) ? vehicle.segmentProgress : 0;
    let curDir = vehicle.direction === -1 ? -1 : 1;

    // Immediate arrival check
    const alreadyAtTarget =
      (curDir === 1 && curSeg + 1 === tgtIdx && prog >= 0.95) ||
      (curDir === -1 && curSeg === tgtIdx && prog <= 0.05);

    let distAccum = 0;
    let stopsAway = 0;

    if (!alreadyAtTarget) {
      const seg0Km = haversineKm(stops[curSeg].lat, stops[curSeg].lon, stops[curSeg + 1].lat, stops[curSeg + 1].lon);
      distAccum += curDir === 1 ? seg0Km * (1 - prog) : seg0Km * prog;
      stopsAway += 1;
      let arrivedIdx = curDir === 1 ? curSeg + 1 : curSeg;

      const maxSteps = stops.length * 2 + 2;
      let guard = 0;
      while (arrivedIdx !== tgtIdx && guard < maxSteps) {
        guard += 1;
        if (curDir === 1) {
          if (curSeg < stops.length - 2) curSeg += 1;
          else curDir = -1;
        } else {
          if (curSeg > 0) curSeg -= 1;
          else curDir = 1;
        }
        const segKm = haversineKm(stops[curSeg].lat, stops[curSeg].lon, stops[curSeg + 1].lat, stops[curSeg + 1].lon);
        distAccum += segKm;
        stopsAway += 1;
        arrivedIdx = curDir === 1 ? curSeg + 1 : curSeg;
      }
    }

    const scen = this.getScenarioConfig();
    const isDelayed = scen.delayedVehicleId === vehicle.vehicleId;
    const effectiveSpeed = isDelayed ? 0 : Math.max(8, (Number(vehicle.speedKmh) || 24) * scen.speedFactor);
    const intermediateStops = Math.max(0, stopsAway - 1);
    const dwellTotalSec = intermediateStops * scen.dwellSec;

    const etaSeconds = isDelayed
      ? Math.max(480, Math.round((distAccum / Math.max(8, (vehicle.speedKmh || 24) * 0.5)) * 3600) + 420)
      : Math.max(10, Math.round((distAccum / effectiveSpeed) * 3600 + dwellTotalSec));

    return {
      stopsAway,
      routeDistanceKm: round(distAccum, 2),
      dwellSeconds: dwellTotalSec,
      effectiveSpeedKmh: round(effectiveSpeed, 1),
      etaSeconds,
      etaText: isDelayed ? `${formatEtaText(etaSeconds)} (Hold)` : formatEtaText(etaSeconds),
      delayed: isDelayed
    };
  }

  getAllStopsList() {
    const list = [];
    for (const route of Object.values(ANAND_TRANSIT_ROUTES)) {
      route.stops.forEach((s, idx) => {
        list.push({
          stopKey: `${route.routeId}:${idx}`,
          routeId: route.routeId,
          routeName: route.routeName,
          routeColor: route.color,
          stopIndex: idx,
          name: s.name,
          lat: s.lat,
          lon: s.lon
        });
      });
    }
    return list;
  }

  /**
   * Compute Citizen Arrival ETA to a chosen bus stop OR arbitrary [lat, lon] pickup location.
   */
  getCitizenEtaForLocation(query = {}) {
    const allStops = this.getAllStopsList();
    if (allStops.length === 0) {
      return { success: false, error: 'No transit stops configured' };
    }

    const reqLat = query.lat !== undefined ? Number(query.lat) : NaN;
    const reqLon = query.lon !== undefined ? Number(query.lon) : NaN;
    const hasCoords = isValidCoordinates(reqLat, reqLon);
    let targetStop = allStops[0];
    let walkDistanceKm = 0;
    let walkSeconds = 0;

    if (query.stopKey) {
      const match = allStops.find(s => s.stopKey === query.stopKey);
      if (match) targetStop = match;
    } else if (query.stopName) {
      const q = String(query.stopName).trim().toLowerCase();
      const match = allStops.find(s => s.name.toLowerCase().includes(q));
      if (match) targetStop = match;
    } else if (hasCoords) {
      let bestDist = Infinity;
      for (const s of allStops) {
        if (query.routeId && s.routeId !== query.routeId) continue;
        const d = haversineKm(reqLat, reqLon, s.lat, s.lon);
        if (d < bestDist) {
          bestDist = d;
          targetStop = s;
        }
      }
      walkDistanceKm = round(bestDist, 2);
      walkSeconds = Math.round((bestDist / WALK_SPEED_KMH) * 3600);
    }

    const matchingVehicles = Array.from(this.vehicles.values())
      .filter(v => v.routeId === targetStop.routeId);

    const arrivals = matchingVehicles.map((v) => {
      const formatted = this.formatVehicle(v);
      const pathEta = this.computePathEtaToStop(v, targetStop.stopIndex);
      const seatsAvailable = Math.max(0, (v.capacity || 45) - (v.passengers || 0));
      const catchable = !hasCoords || pathEta.etaSeconds >= Math.max(0, walkSeconds - 15);

      return {
        vehicleId: v.vehicleId,
        label: v.label,
        routeId: v.routeId,
        routeName: v.routeName,
        routeColor: v.routeColor,
        currentLat: v.lat,
        currentLon: v.lon,
        speedKmh: pathEta.effectiveSpeedKmh,
        headingDeg: v.headingDeg,
        status: formatted.status,
        delayed: pathEta.delayed,
        stopsAway: pathEta.stopsAway,
        routeDistanceKm: pathEta.routeDistanceKm,
        dwellSeconds: pathEta.dwellSeconds,
        etaSeconds: pathEta.etaSeconds,
        etaText: pathEta.etaText,
        seatsAvailable,
        capacity: v.capacity,
        occupancyPct: formatted.occupancyPct,
        catchable
      };
    }).sort((a, b) => a.etaSeconds - b.etaSeconds);

    return {
      success: true,
      timestamp: new Date().toISOString(),
      scenario: this.getScenarioConfig(),
      citizenLocation: hasCoords ? { lat: round(reqLat, 6), lon: round(reqLon, 6) } : null,
      targetStop,
      walking: {
        distanceKm: walkDistanceKm,
        walkSeconds,
        walkText: formatEtaText(walkSeconds)
      },
      arrivals,
      etaAccuracy: this.getEtaAccuracySummary()
    };
  }

  getEtaAccuracySummary() {
    if (this.etaErrorSamples.length === 0) {
      return {
        sampleCount: 0,
        maeSeconds: null,
        rmseSeconds: null,
        recentSamples: []
      };
    }
    const n = this.etaErrorSamples.length;
    const mae = this.etaErrorSamples.reduce((a, s) => a + s.absErrorSec, 0) / n;
    const rmse = Math.sqrt(this.etaErrorSamples.reduce((a, s) => a + s.absErrorSec * s.absErrorSec, 0) / n);
    return {
      sampleCount: n,
      maeSeconds: round(mae, 1),
      rmseSeconds: round(rmse, 1),
      recentSamples: this.etaErrorSamples.slice(-8)
    };
  }

  persistEtaEvaluation() {
    try {
      const dir = path.dirname(this.etaEvalPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        this.etaEvalPath,
        JSON.stringify({
          updatedAt: new Date().toISOString(),
          scenario: this.scenario,
          ...this.getEtaAccuracySummary()
        }, null, 2),
        'utf8'
      );
    } catch (_) {}
  }

  /**
   * Ingest a real or simulated vehicle GPS update.
   */
  ingestVehicleGps(payload = {}, options = {}) {
    const rawId = payload.vehicleId || payload.busId || 'BUS-101';
    const vehicleId = String(rawId).trim().replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) || 'BUS-101';
    const lat = Number(payload.lat ?? payload.latitude);
    const lon = Number(payload.lon ?? payload.longitude);

    if (!isValidCoordinates(lat, lon)) {
      throw new Error(`Invalid vehicle GPS coordinates for ${vehicleId}`);
    }

    const now = Number.isFinite(Number(payload.timestamp)) ? Number(payload.timestamp) : Date.now();
    const existing = this.vehicles.get(vehicleId);
    const routeId = payload.routeId || existing?.routeId || 'R1';
    const route = ANAND_TRANSIT_ROUTES[routeId] || ANAND_TRANSIT_ROUTES.R1;

    let speedKmh = Number(payload.speedKmh ?? payload.speed);
    if (!Number.isFinite(speedKmh)) {
      if (existing) {
        const dtHr = Math.max((now - existing.lastUpdatedMs) / 3600000, 1 / 3600);
        const dist = haversineKm(existing.lat, existing.lon, lat, lon);
        speedKmh = dist > 0.002 ? Math.min(85, round(dist / dtHr, 1)) : existing.speedKmh;
      } else {
        speedKmh = 26.5;
      }
    }

    let headingDeg = Number(payload.headingDeg ?? payload.heading);
    if (!Number.isFinite(headingDeg)) {
      headingDeg = existing ? computeBearingDeg(existing.lat, existing.lon, lat, lon) : 0;
    }

    // Determine nearest upcoming stop along route
    let nextStopIndex = existing?.nextStopIndex ?? 0;
    let minStopDist = Infinity;
    route.stops.forEach((s, idx) => {
      const d = haversineKm(lat, lon, s.lat, s.lon);
      if (d < minStopDist) {
        minStopDist = d;
        nextStopIndex = idx;
      }
    });
    if (Number.isInteger(payload.nextStopIndex)) {
      nextStopIndex = Math.max(0, Math.min(route.stops.length - 1, payload.nextStopIndex));
    }

    const trail = existing ? [...existing.trail] : [];
    const lastPt = trail[trail.length - 1];
    if (!lastPt || Math.abs(lastPt.lat - lat) > 1e-6 || Math.abs(lastPt.lon - lon) > 1e-6) {
      trail.push({ lat: round(lat, 6), lon: round(lon, 6), timestamp: now });
      if (trail.length > MAX_TRAIL_POINTS) trail.shift();
    }

    const maxSegIdx = Math.max(0, route.stops.length - 2);
    const rawSegIdx = Number.isInteger(payload.segmentIndex) ? payload.segmentIndex : (existing?.segmentIndex ?? 0);
    const clampedSegIdx = Math.max(0, Math.min(maxSegIdx, rawSegIdx));
    const rawSegProg = Number.isFinite(Number(payload.segmentProgress)) ? Number(payload.segmentProgress) : (existing?.segmentProgress ?? 0);
    const clampedSegProg = Math.max(0, Math.min(1, rawSegProg));
    const clampedSpeed = Math.max(0, Math.min(140, speedKmh));
    const clampedHeading = ((headingDeg % 360) + 360) % 360;
    const rawCap = Math.max(1, Math.min(200, Math.round(Number(payload.capacity) || existing?.capacity || 45)));
    const rawPax = Number.isFinite(Number(payload.passengers ?? payload.passengerCount))
      ? Math.round(Number(payload.passengers ?? payload.passengerCount))
      : (existing?.passengers ?? 22);
    const clampedPax = Math.max(0, Math.min(rawCap, rawPax));
    const clampedSats = Math.max(0, Math.min(40, Math.round(Number(payload.satellites) || existing?.satellites || 9)));

    const updated = {
      vehicleId,
      label: String(payload.label || existing?.label || `Transit ${vehicleId}`).slice(0, 80),
      vehicleType: String(payload.vehicleType || existing?.vehicleType || 'city-bus').slice(0, 32),
      routeId: route.routeId,
      routeName: route.routeName,
      routeColor: route.color,
      segmentIndex: clampedSegIdx,
      segmentProgress: clampedSegProg,
      direction: payload.direction === -1 || payload.direction === 1 ? payload.direction : (existing?.direction ?? 1),
      lat: round(lat, 6),
      lon: round(lon, 6),
      speedKmh: round(clampedSpeed, 1),
      headingDeg: round(clampedHeading, 1),
      nextStopIndex,
      nextStopName: route.stops[nextStopIndex]?.name || 'Terminus',
      passengers: clampedPax,
      capacity: rawCap,
      satellites: clampedSats,
      source: String(payload.source || 'gps-ingest').slice(0, 40),
      lastUpdatedAt: new Date(now).toISOString(),
      lastUpdatedMs: now,
      trail
    };

    if (!this.vehicles.has(vehicleId) && this.vehicles.size >= 200) {
      const oldestKey = this.vehicles.keys().next().value;
      if (oldestKey !== undefined) this.vehicles.delete(oldestKey);
    }
    this.vehicles.set(vehicleId, updated);
    this.appendHistoryRecord({
      timestamp: updated.lastUpdatedAt,
      vehicleId: updated.vehicleId,
      routeId: updated.routeId,
      lat: updated.lat,
      lon: updated.lon,
      speedKmh: updated.speedKmh
    });
    this.mirrorToFirebaseAsync(updated);
    if (!options.silent) {
      this.notifySubscribers();
    }

    return {
      success: true,
      vehicle: this.formatVehicle(updated),
      summary: this.getFleetSummary()
    };
  }

  /**
   * Advance all corridor-bound fleet vehicles one smooth GPS step along their Anand routes.
   */
  stepFleet() {
    this.stepCounter += 1;
    const stepFrac = 0.24; // Smooth progression between stops
    const scen = this.getScenarioConfig();

    for (const v of this.vehicles.values()) {
      const route = ANAND_TRANSIT_ROUTES[v.routeId];
      if (!route || route.stops.length < 2) continue;

      if (scen.delayedVehicleId === v.vehicleId) {
        // Hold breakdown/incident vehicle stationary with DELAYED status
        this.simClockSec[v.vehicleId] = (this.simClockSec[v.vehicleId] || 0) + 20;
        this.ingestVehicleGps({
          vehicleId: v.vehicleId,
          label: v.label,
          vehicleType: v.vehicleType,
          routeId: v.routeId,
          segmentIndex: v.segmentIndex,
          segmentProgress: v.segmentProgress,
          direction: v.direction,
          nextStopIndex: v.nextStopIndex,
          lat: v.lat,
          lon: v.lon,
          speedKmh: v.speedKmh,
          headingDeg: v.headingDeg,
          passengers: v.passengers,
          capacity: v.capacity,
          satellites: 9,
          source: 'fleet-delay-sim'
        }, { silent: true });
        continue;
      }

      const stops = route.stops;
      const prevSeg = v.segmentIndex ?? 0;
      const prevDir = v.direction || 1;
      let seg = prevSeg;
      let prog = v.segmentProgress ?? 0;
      let dir = prevDir;

      // Seed an upstream ETA prediction checkpoint when departing a stop segment
      const targetStopIdx = prevDir > 0 ? prevSeg + 1 : prevSeg;
      if (!this.etaCheckpoints.has(v.vehicleId)) {
        const pred = this.computePathEtaToStop(v, targetStopIdx);
        this.etaCheckpoints.set(v.vehicleId, {
          stopIndex: targetStopIdx,
          stopName: stops[targetStopIdx]?.name || 'Stop',
          issuedSimSec: this.simClockSec[v.vehicleId] || 0,
          predictedEtaSec: pred.etaSeconds
        });
      }

      prog += dir * stepFrac;
      let crossedStop = false;
      if (prog >= 1) {
        crossedStop = true;
        if (seg < stops.length - 2) {
          seg += 1;
          prog = prog - 1;
        } else {
          dir = -1;
          prog = 1 - (prog - 1);
        }
      } else if (prog <= 0) {
        crossedStop = true;
        if (seg > 0) {
          seg -= 1;
          prog = 1 + prog;
        } else {
          dir = 1;
          prog = Math.abs(prog);
        }
      }

      prog = Math.max(0, Math.min(1, prog));
      const a = stops[seg];
      const b = stops[seg + 1];
      const lat = round(a.lat + (b.lat - a.lat) * prog, 6);
      const lon = round(a.lon + (b.lon - a.lon) * prog, 6);
      const headingDeg = dir > 0
        ? computeBearingDeg(a.lat, a.lon, b.lat, b.lon)
        : computeBearingDeg(b.lat, b.lon, a.lat, a.lon);
      const nextStopIndex = dir > 0 ? seg + 1 : seg;

      // Realistic nominal speed; scenario speedFactor applied once in ETA & formatted output
      const baseSpeed = v.routeId === 'R3' ? 46 : (v.routeId === 'R1' ? 27 : 24);
      const speedWave = Math.sin((this.stepCounter + seg) * 0.9) * 3.8;
      const speedKmh = round(Math.max(12, baseSpeed + speedWave), 1);
      const effectiveSpeed = Math.max(8, speedKmh * scen.speedFactor);

      const segKm = haversineKm(a.lat, a.lon, b.lat, b.lon);
      const stepDistKm = Math.max(0.05, segKm * stepFrac);
      const jitterFactor = 0.94 + (((this.stepCounter + seg) % 5) * 0.03); // realistic traffic micro-variance
      const elapsedDeltaSec = ((stepDistKm / effectiveSpeed) * 3600 * jitterFactor) + (crossedStop ? scen.dwellSec * 0.25 : 0);
      this.simClockSec[v.vehicleId] = (this.simClockSec[v.vehicleId] || 0) + elapsedDeltaSec;

      if (crossedStop && this.etaCheckpoints.has(v.vehicleId)) {
        const cp = this.etaCheckpoints.get(v.vehicleId);
        const actualSec = Math.max(5, round(this.simClockSec[v.vehicleId] - cp.issuedSimSec, 1));
        const absErrorSec = round(Math.abs(actualSec - cp.predictedEtaSec), 1);
        this.etaErrorSamples.push({
          vehicleId: v.vehicleId,
          stopName: cp.stopName,
          predictedSec: cp.predictedEtaSec,
          actualSec,
          absErrorSec
        });
        if (this.etaErrorSamples.length > 50) this.etaErrorSamples.shift();
        this.etaCheckpoints.delete(v.vehicleId);
        this.persistEtaEvaluation();
      }

      let passengers = v.passengers;
      if (prog < 0.2 || prog > 0.8) {
        const delta = ((this.stepCounter + v.vehicleId.charCodeAt(v.vehicleId.length - 1)) % 5) - 2;
        passengers = Math.max(4, Math.min(v.capacity, passengers + delta));
      }

      this.ingestVehicleGps({
        vehicleId: v.vehicleId,
        label: v.label,
        vehicleType: v.vehicleType,
        routeId: v.routeId,
        segmentIndex: seg,
        segmentProgress: prog,
        direction: dir,
        nextStopIndex,
        lat,
        lon,
        speedKmh,
        headingDeg,
        passengers,
        capacity: v.capacity,
        satellites: 9,
        source: 'fleet-gps-tracker'
      }, { silent: true });
    }

    this.notifySubscribers();
    return this.getFleetSummary();
  }

  startAutoSimulation(intervalMs = 2000) {
    this.stopAutoSimulation();
    this.simIntervalMs = Math.max(800, Math.min(15000, Number(intervalMs) || 2000));
    this.simTimer = setInterval(() => {
      this.stepFleet();
    }, this.simIntervalMs);
    if (typeof this.simTimer.unref === 'function') this.simTimer.unref();
    this.notifySubscribers();
    return this.getFleetSummary();
  }

  stopAutoSimulation() {
    if (this.simTimer) {
      clearInterval(this.simTimer);
      this.simTimer = null;
    }
    this.notifySubscribers();
    return this.getFleetSummary();
  }

  formatVehicle(v) {
    const dyn = this.computeEtaAndStatus(v);
    return {
      vehicleId: v.vehicleId,
      label: v.label,
      vehicleType: v.vehicleType,
      routeId: v.routeId,
      routeName: v.routeName,
      routeColor: v.routeColor,
      lat: v.lat,
      lon: v.lon,
      speedKmh: dyn.effectiveSpeedKmh,
      headingDeg: v.headingDeg,
      nextStopName: dyn.nextStopName,
      distanceToNextKm: dyn.distanceToNextKm,
      etaSeconds: dyn.etaSeconds,
      etaText: dyn.etaText,
      passengers: v.passengers,
      capacity: v.capacity,
      occupancyPct: dyn.occupancyPct,
      status: dyn.status,
      satellites: v.satellites,
      source: v.source,
      lastUpdatedAt: v.lastUpdatedAt,
      trail: v.trail
    };
  }

  getFleetSummary() {
    const vehicles = Array.from(this.vehicles.values())
      .map(v => this.formatVehicle(v))
      .sort((a, b) => a.vehicleId.localeCompare(b.vehicleId));

    const avgSpeedKmh = vehicles.length
      ? round(vehicles.reduce((acc, v) => acc + v.speedKmh, 0) / vehicles.length, 1)
      : 0;
    const totalPassengers = vehicles.reduce((acc, v) => acc + v.passengers, 0);

    return {
      success: true,
      timestamp: new Date().toISOString(),
      autoTrackingActive: Boolean(this.simTimer),
      intervalMs: this.simIntervalMs,
      scenario: this.getScenarioConfig(),
      etaAccuracy: this.getEtaAccuracySummary(),
      stops: this.getAllStopsList(),
      totals: {
        activeBuses: vehicles.length,
        avgSpeedKmh,
        totalPassengers,
        routesCount: Object.keys(ANAND_TRANSIT_ROUTES).length
      },
      routes: Object.values(ANAND_TRANSIT_ROUTES),
      vehicles
    };
  }
}

function createTransitTrackingService(options = {}) {
  return new TransitTrackingService(options);
}

const singleton = new TransitTrackingService();

module.exports = singleton;
module.exports.TransitTrackingService = TransitTrackingService;
module.exports.createTransitTrackingService = createTransitTrackingService;
module.exports.ANAND_TRANSIT_ROUTES = ANAND_TRANSIT_ROUTES;
