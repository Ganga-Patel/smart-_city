/**
 * Standalone No-Hardware Vehicle GPS MQTT/HTTP Simulator
 *
 * Publishes simulated GPS telemetry frames for Anand City Buses to:
 *   MQTT topic: smartcity/vehicles/<vehicleId>/gps
 *   and HTTP fallback: POST http://localhost:3000/api/transit/ingest
 *
 * Usage:
 *   node scripts/simulate_bus_gps.js [--steps 10] [--interval 2000]
 */

const mqtt = require('mqtt');
const { createTransitTrackingService } = require('../webapp/transit-tracking-service');

const MQTT_BROKER_URL = process.env.MQTT_BROKER_URL || 'mqtt://broker.hivemq.com:1883';
const TRANSIT_INGEST_URL = process.env.TRANSIT_INGEST_URL || 'http://localhost:3000/api/transit/ingest';

const args = process.argv.slice(2);
const stepsArg = args.includes('--steps') ? Number(args[args.indexOf('--steps') + 1]) : 10;
const intervalArg = args.includes('--interval') ? Number(args[args.indexOf('--interval') + 1]) : 2000;
const maxSteps = Number.isFinite(stepsArg) && stepsArg > 0 ? stepsArg : 10;
const intervalMs = Number.isFinite(intervalArg) && intervalArg >= 500 ? intervalArg : 2000;

const localSim = createTransitTrackingService();
const client = mqtt.connect(MQTT_BROKER_URL);
let mqttConnected = false;

client.on('connect', () => {
  mqttConnected = true;
  console.log(`[BusSim] Connected to MQTT broker ${MQTT_BROKER_URL}`);
});

client.on('error', () => {
  mqttConnected = false;
});

async function publishTick(stepNo) {
  const fleet = localSim.stepFleet();
  for (const bus of fleet.vehicles) {
    const payload = {
      vehicleId: bus.vehicleId,
      routeId: bus.routeId,
      lat: bus.lat,
      lon: bus.lon,
      speedKmh: bus.speedKmh,
      headingDeg: bus.headingDeg,
      passengers: bus.passengers,
      capacity: bus.capacity,
      satellites: 9,
      source: mqttConnected ? 'mqtt-bus-sim' : 'http-bus-sim'
    };

    if (mqttConnected) {
      client.publish(`smartcity/vehicles/${bus.vehicleId}/gps`, JSON.stringify(payload));
    }

    try {
      await fetch(TRANSIT_INGEST_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(2500)
      });
    } catch (_) {
      // Server may be stopped in standalone MQTT-only runs
    }
  }
  console.log(`[BusSim] Step ${stepNo}/${maxSteps} published (${fleet.vehicles.map(b => `${b.vehicleId}@${b.lat},${b.lon}`).join(' | ')})`);
}

let currentStep = 0;
const timer = setInterval(async () => {
  currentStep += 1;
  await publishTick(currentStep);
  if (currentStep >= maxSteps) {
    clearInterval(timer);
    client.end(true);
    process.exit(0);
  }
}, intervalMs);

publishTick(++currentStep);
