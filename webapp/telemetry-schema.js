/**
 * Canonical Unified IoT-Fog-Cloud Telemetry Schema & Normalizer
 *
 * Enforces one consistent data contract across:
 *   - Edge ESP8266+GPS nodes (smartcity/nodes/+/telemetry)
 *   - Legacy /smartcity/* (DHT22, Rain, MQ2) and /sensor/* payloads
 *   - Fog Gateway (bridge.js / fog-gateway-service.js)
 *   - Cloud Backend (webapp/server.js) & Web/Mobile Maps
 *
 * Hardware Digital Polarity Rule (Verified):
 *   - Rain DO: 0 = Clear & Dry, 1 = Rain Detected (active-HIGH)
 *   - MQ-2 DO: 0 = Gas Alert (480 PPM eq.), 1 = Safe Ambient (120 PPM eq.) (active-LOW)
 */

const SAFE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;

function sanitizeNodeId(rawId, fallback = 'node_01') {
  const str = String(rawId || '').trim();
  if (SAFE_ID_REGEX.test(str)) return str;
  const cleaned = str.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  return cleaned || fallback;
}

const DEFAULT_ANAND_COORDS = {
  lat: 22.5645,
  lon: 72.9289
};

function toFiniteNumber(val, fallback) {
  const num = Number(val);
  return Number.isFinite(num) ? num : fallback;
}

function isValidCoordinates(lat, lon) {
  if (lat === null || lat === undefined || lon === null || lon === undefined) return false;
  if (lat === '' || lon === '') return false;
  const la = Number(lat);
  const lo = Number(lon);
  if (!Number.isFinite(la) || !Number.isFinite(lo)) return false;
  if (la < -90 || la > 90 || lo < -180 || lo > 180) return false;
  if (la === 0 && lo === 0) return false;
  return true;
}

function roundCoord(val) {
  return Math.round(Number(val) * 1000000) / 1000000;
}

/**
 * Normalize any raw Edge/Fog/Firebase/REST telemetry packet into the canonical schema.
 */
function normalizeTelemetryPacket(raw = {}, defaults = {}) {
  const now = Date.now();
  const src = raw && typeof raw === 'object' ? raw : {};

  const nodeId = sanitizeNodeId(src.nodeId || defaults.nodeId || (src.sensor ? 'simulation_node' : 'node_01'));
  const layer = String(src.layer || defaults.layer || 'edge');

  // Extract coordinates from canonical `location`, `gps`, `GPS`, or flat lat/lon
  const locObj = src.location || src.gps || src.GPS || src.smartcity?.GPS || {};
  const rawLat = locObj.lat ?? locObj.latitude ?? src.lat ?? src.latitude;
  const rawLon = locObj.lon ?? locObj.lng ?? locObj.longitude ?? src.lon ?? src.longitude;

  const hasValidCoords = isValidCoordinates(rawLat, rawLon);
  const lat = hasValidCoords ? roundCoord(rawLat) : (defaults.lat ?? null);
  const lon = hasValidCoords ? roundCoord(rawLon) : (defaults.lon ?? null);

  const gpsFix = typeof locObj.gpsFix === 'boolean' ? (locObj.gpsFix && hasValidCoords) : hasValidCoords;
  const altM = toFiniteNumber(locObj.altM ?? locObj.altitude, 0);
  const satellites = Math.max(0, Math.round(toFiniteNumber(locObj.satellites, gpsFix ? 7 : 0)));
  const speedKmh = Math.max(0, toFiniteNumber(locObj.speedKmh ?? locObj.speed, 0));

  // Extract sensor readings from canonical `sensors`, `/smartcity`, `/sensor`, or flat fields
  const sObj = src.sensors || {};
  const legacySmartcity = src.smartcity || src;
  const legacyBridge = src.sensor || {};

  const temperature = toFiniteNumber(
    sObj.temperature ?? legacySmartcity?.DHT22?.temperature ?? legacyBridge?.temperature?.value ?? src.temperature,
    26.0
  );
  const humidity = toFiniteNumber(
    sObj.humidity ?? legacySmartcity?.DHT22?.humidity ?? legacyBridge?.humidity?.value ?? src.humidity,
    47.0
  );

  // Rain: verified hardware active-HIGH digital DO (0 = dry/clear, 1 = rain detected)
  const rainRawVal = sObj.rainRaw ?? legacySmartcity?.Rain?.value ?? src.rainRaw ?? 0;
  const rainNum = rainRawVal === true ? 1 : (rainRawVal === false ? 0 : Number(rainRawVal));
  const rainRaw = Number.isFinite(rainNum) ? (rainNum === 0 ? 0 : 1) : 0;
  const rainDetected = typeof sObj.rainDetected === 'boolean' ? sObj.rainDetected : (rainRaw === 1);

  // MQ-2: active-low digital DO (0 = gas alert, 1 = safe); also accepts analog PPM (>1)
  const mq2RawInput = sObj.mq2Raw ?? legacySmartcity?.MQ2?.value ?? src.mq2Raw ?? 1;
  const mq2Coerced = mq2RawInput === true ? 1 : (mq2RawInput === false ? 0 : Number(mq2RawInput));
  const mq2Num = Number.isFinite(mq2Coerced) ? mq2Coerced : 1;
  const isDigital = mq2Num === 0 || mq2Num === 1;
  const gasAlert = typeof sObj.gasAlert === 'boolean'
    ? sObj.gasAlert
    : (isDigital ? mq2Num === 0 : mq2Num >= 300);
  const gasPpm = isDigital ? (mq2Num === 0 ? 480 : 120) : Math.round(mq2Num);

  const pirMotion = Boolean(sObj.pirMotion ?? (legacySmartcity?.PIR?.value === 1));
  const irObstacle = Boolean(sObj.irObstacle ?? (legacySmartcity?.IR?.value === 0));

  const timestamp = toFiniteNumber(src.timestamp, now);

  return {
    nodeId,
    layer,
    timestamp,
    location: {
      lat,
      lon,
      altM,
      satellites,
      speedKmh,
      gpsFix
    },
    sensors: {
      temperature: Math.round(temperature * 100) / 100,
      humidity: Math.round(humidity * 100) / 100,
      rainRaw,
      rainDetected,
      mq2Raw: mq2Num,
      gasPpm,
      gasAlert,
      pirMotion,
      irObstacle
    },
    meta: {
      firmware: src.meta?.firmware || defaults.firmware || 'unified-telemetry-v1',
      ingestPath: src.meta?.ingestPath || defaults.ingestPath || 'fog-gateway',
      landmark: src.meta?.landmark || null
    }
  };
}

/**
 * Convert a canonical TelemetryNode payload to legacy Firebase /smartcity tree shape
 * so legacy dashboards (iot-dashboard.html, sensor-dashboard.html) remain 100% compatible.
 */
function toLegacySmartcityTree(canonical) {
  return {
    DHT22: {
      temperature: canonical.sensors.temperature,
      humidity: canonical.sensors.humidity
    },
    Rain: {
      value: canonical.sensors.rainRaw
    },
    MQ2: {
      value: canonical.sensors.mq2Raw
    },
    GPS: {
      lat: canonical.location.lat,
      lon: canonical.location.lon,
      altM: canonical.location.altM,
      satellites: canonical.location.satellites,
      gpsFix: canonical.location.gpsFix,
      timestamp: canonical.timestamp
    }
  };
}

module.exports = {
  DEFAULT_ANAND_COORDS,
  isValidCoordinates,
  normalizeTelemetryPacket,
  toLegacySmartcityTree
};
