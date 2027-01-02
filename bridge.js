/**
 * Smart City Local Fog Gateway & MQTT-to-Cloud Bridge (Phase A)
 *
 * Subscribes to:
 *  - smartcity/nodes/+/telemetry (Canonical ESP8266+GPS JSON packets)
 *  - smartcity/dht22/temperature & smartcity/dht22/humidity (Legacy Wokwi/MQTT topics)
 *
 * Capabilities:
 *  - Normalizes all telemetry into the canonical schema (webapp/telemetry-schema.js)
 *  - Buffers packets in data/fog_queue.jsonl when Firebase Cloud is offline/unconfigured
 *  - Forwards live packets to the Express backend (/api/fog/ingest) for map & predictive UIs
 */

const fs = require('fs');
const path = require('path');
const mqtt = require('mqtt');
const { initializeApp, cert } = require('firebase-admin/app');
const { getDatabase } = require('firebase-admin/database');
const { FogGatewayService } = require('./webapp/fog-gateway-service');

const SAFE_ID_REGEX = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_MQTT_BYTES = 8192;

function isSafeId(val) {
  return typeof val === 'string' && SAFE_ID_REGEX.test(val);
}

function parsePlainJsonObject(str) {
  const parsed = JSON.parse(str);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

const MQTT_BROKER_URL = process.env.MQTT_BROKER_URL || 'mqtt://broker.hivemq.com:1883';
const FOG_INGEST_URL = process.env.FOG_INGEST_URL || 'http://localhost:3000/api/fog/ingest';
const PARKING_INGEST_URL = process.env.PARKING_INGEST_URL || 'http://localhost:3000/api/parking/ingest';
const TRANSIT_INGEST_URL = process.env.TRANSIT_INGEST_URL || 'http://localhost:3000/api/transit/ingest';
const SERVICE_ACCOUNT_PATH = process.env.FIREBASE_SERVICE_ACCOUNT_PATH || path.join(__dirname, 'smartcity-61fad-firebase-adminsdk-fbsvc-eea2762ce1.json');

let db = null;
if (fs.existsSync(SERVICE_ACCOUNT_PATH)) {
  try {
    const serviceAccount = require(SERVICE_ACCOUNT_PATH);
    initializeApp({
      credential: cert(serviceAccount),
      databaseURL: 'https://smartcity-61fad-default-rtdb.firebaseio.com/'
    });
    db = getDatabase();
    console.log('🔥 [Fog Bridge] Firebase Admin SDK connected');
  } catch (err) {
    console.warn('⚠️ [Fog Bridge] Firebase Admin SDK init failed (running in local store-and-forward mode):', err.message);
  }
} else {
  console.warn('⚠️ [Fog Bridge] Service account JSON absent — running in local Fog store-and-forward mode.');
}

const fogGateway = new FogGatewayService({ db });

async function forwardToWebBackend(rawPacket, targetUrl = FOG_INGEST_URL) {
  try {
    await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rawPacket),
      signal: AbortSignal.timeout(3000)
    });
  } catch (_) {
    // Web backend may not be running standalone; queue still preserves Cloud sync
  }
}

const client = mqtt.connect(MQTT_BROKER_URL);

client.on('connect', () => {
  console.log(`🌫️  [Fog Bridge] Connected to MQTT Broker: ${MQTT_BROKER_URL}`);
  client.subscribe('smartcity/nodes/+/telemetry');
  client.subscribe('smartcity/parking/+/+');
  client.subscribe('smartcity/vehicles/+/gps');
  client.subscribe('smartcity/dht22/temperature');
  client.subscribe('smartcity/dht22/humidity');
});

client.on('message', async (topic, message) => {
  if (!message || message.length > MAX_MQTT_BYTES) {
    console.warn(`[Fog Bridge] Dropped oversized MQTT message on ${topic}`);
    return;
  }
  const rawStr = message.toString();

  try {
    // 0. Parking bay occupancy topic: smartcity/parking/<lotId>/<slotId>
    const parkingMatch = topic.match(/^smartcity\/parking\/([^/]+)\/([^/]+)$/);
    if (parkingMatch) {
      const lotId = parkingMatch[1];
      const slotId = parkingMatch[2];
      if (!isSafeId(lotId) || !isSafeId(slotId)) return;

      let parsed = {};
      try {
        parsed = parsePlainJsonObject(rawStr) || {};
      } catch (_) {
        const rawInt = parseInt(rawStr, 10);
        parsed = { rawSensor: Number.isFinite(rawInt) ? rawInt : 1 };
      }
      // Enforce topic-derived IDs so JSON cannot traverse Firebase RTDB paths
      const occupied = typeof parsed.occupied === 'boolean'
        ? parsed.occupied
        : (Number.isFinite(Number(parsed.rawSensor)) ? Number(parsed.rawSensor) === 0 : false);
      const rawSensor = occupied ? 0 : 1;
      const payload = {
        lotId,
        slotId,
        occupied,
        rawSensor,
        source: typeof parsed.source === 'string' ? parsed.source.slice(0, 40) : 'mqtt-parking'
      };
      await forwardToWebBackend(payload, PARKING_INGEST_URL);
      if (db) {
        await db.ref(`parking/${lotId}/${slotId}`).set({
          occupied,
          rawSensor,
          updatedAt: new Date().toISOString()
        });
      }
      console.log(`[Fog Bridge] Parking ${lotId}/${slotId} forwarded`);
      return;
    }

    // 0b. Vehicle/Bus live GPS topic: smartcity/vehicles/<vehicleId>/gps
    const vehicleMatch = topic.match(/^smartcity\/vehicles\/([^/]+)\/gps$/);
    if (vehicleMatch) {
      const vehicleId = vehicleMatch[1];
      if (!isSafeId(vehicleId)) return;
      const parsed = parsePlainJsonObject(rawStr);
      if (!parsed) return;
      const lat = Number(parsed.lat);
      const lon = Number(parsed.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) return;

      const payload = {
        vehicleId,
        lat,
        lon,
        speedKmh: Number.isFinite(Number(parsed.speedKmh)) ? Number(parsed.speedKmh) : 0,
        headingDeg: Number.isFinite(Number(parsed.headingDeg)) ? Number(parsed.headingDeg) : 0,
        satellites: Number.isFinite(Number(parsed.satellites)) ? Number(parsed.satellites) : 0,
        source: 'mqtt-vehicle-gps'
      };
      await forwardToWebBackend(payload, TRANSIT_INGEST_URL);
      if (db) {
        await db.ref(`vehicles/${vehicleId}`).set({
          ...payload,
          updatedAt: new Date().toISOString()
        });
      }
      console.log(`[Fog Bridge] Vehicle ${vehicleId} (${lat}, ${lon}) forwarded`);
      return;
    }

    // 1. Canonical multi-node JSON topic: smartcity/nodes/<nodeId>/telemetry
    const nodeMatch = topic.match(/^smartcity\/nodes\/([^/]+)\/telemetry$/);
    if (nodeMatch) {
      const nodeId = nodeMatch[1];
      if (!isSafeId(nodeId)) return;
      const parsed = parsePlainJsonObject(rawStr);
      if (!parsed) return;
      parsed.nodeId = nodeId;
      const result = await fogGateway.ingestPacket(parsed, { defaults: { ingestPath: 'mqtt-fog-bridge' } });
      await forwardToWebBackend(parsed);
      console.log(`[Fog Bridge] ${nodeId} (${parsed.location?.lat}, ${parsed.location?.lon}) synced=${result.cloudSynced} queue=${result.queueDepth}`);
      return;
    }

    // 2. Legacy single-metric topics
    if (topic === 'smartcity/dht22/temperature') {
      const val = parseFloat(rawStr);
      if (Number.isFinite(val)) {
        const pkt = { nodeId: 'simulation_node', sensors: { temperature: val }, meta: { ingestPath: 'mqtt-legacy' } };
        await fogGateway.ingestPacket(pkt);
        await forwardToWebBackend(pkt);
        if (db) {
          await db.ref('sensor/temperature').set({ value: val, timestamp: Date.now() });
        }
      }
      return;
    }

    if (topic === 'smartcity/dht22/humidity') {
      const val = parseFloat(rawStr);
      if (Number.isFinite(val)) {
        const pkt = { nodeId: 'simulation_node', sensors: { humidity: val }, meta: { ingestPath: 'mqtt-legacy' } };
        await fogGateway.ingestPacket(pkt);
        await forwardToWebBackend(pkt);
        if (db) {
          await db.ref('sensor/humidity').set({ value: val, timestamp: Date.now() });
        }
      }
    }
  } catch (err) {
    console.warn(`[Fog Bridge] Error processing topic ${topic}:`, err.message);
  }
});

client.on('error', (err) => {
  console.warn('[Fog Bridge] MQTT error:', err.message);
});

// Periodically attempt to flush buffered packets if Cloud DB is connected
const flushTimer = setInterval(() => {
  if (db && fogGateway.getQueueDepth() > 0) {
    fogGateway.flushQueue(db).then((res) => {
      if (res.flushedCount > 0) {
        console.log(`✅ [Fog Bridge] Flushed ${res.flushedCount} queued packets (${res.remainingCount} remaining)`);
      }
    }).catch(() => {});
  }
}, 15000);
if (typeof flushTimer.unref === 'function') flushTimer.unref();

module.exports = { fogGateway, client };
