const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { createTransitTrackingService } = require('../webapp/transit-tracking-service');

test('Transit tracking service initializes 3 Anand buses, steps smoothly along corridors, and rejects invalid GPS', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartcity-transit-'));
  const historyPath = path.join(tmpDir, 'transit_gps_history.jsonl');

  try {
    const svc = createTransitTrackingService({ historyPath });
    const initial = svc.getFleetSummary();
    assert.equal(initial.vehicles.length, 3);
    assert.equal(initial.routes.length, 3);

    const bus1Before = initial.vehicles.find(v => v.vehicleId === 'BUS-101');
    assert.ok(bus1Before);
    assert.ok(bus1Before.etaSeconds >= 10);

    const stepped = svc.stepFleet();
    const bus1After = stepped.vehicles.find(v => v.vehicleId === 'BUS-101');
    assert.ok(
      bus1After.lat !== bus1Before.lat || bus1After.lon !== bus1Before.lon,
      'Stepping fleet must advance bus coordinates along Anand corridor'
    );
    assert.ok(bus1After.trail.length >= 2);
    assert.ok(fs.existsSync(historyPath), 'GPS history log should be written');

    // Invalid (0, 0) unfixed GPS must be rejected
    assert.throws(() => svc.ingestVehicleGps({ vehicleId: 'BUS-BAD', lat: 0, lon: 0 }));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Vehicle GPS Arduino sketch publishes to smartcity/vehicles/ with NEO-6M TinyGPS++', () => {
  const inoPath = path.resolve(__dirname, '..', 'SENSOR', 'vehicle_gps_tracker', 'vehicle_gps_tracker.ino');
  const src = fs.readFileSync(inoPath, 'utf8');
  assert.ok(src.includes('smartcity/vehicles/'));
  assert.ok(src.includes('TinyGPS++'));
  assert.ok(src.includes('/api/transit/ingest'));
});

test('Express transit APIs /api/transit/vehicles, /api/transit/ingest, /api/transit/simulate, and /api/transit/stream work end-to-end', async () => {
  const port = 3194;
  const serverPath = path.resolve(__dirname, '..', 'webapp', 'server.js');
  const historyBackup = path.resolve(__dirname, '..', 'data', 'transit_gps_history.jsonl');
  const hadHistory = fs.existsSync(historyBackup);
  const prevHistory = hadHistory ? fs.readFileSync(historyBackup, 'utf8') : null;

  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Server startup timed out')), 15000);
      child.stdout.on('data', (chunk) => {
        if (chunk.toString().includes(`http://localhost:${port}`)) {
          clearTimeout(timeout);
          resolve();
        }
      });
      child.on('exit', (code) => {
        clearTimeout(timeout);
        reject(new Error(`Server exited early with code ${code}`));
      });
    });

    const abortCtrl = new AbortController();
    const sseRes = await fetch(`http://localhost:${port}/api/transit/stream`, { signal: abortCtrl.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    // Custom vehicle GPS ping via HTTP ingest
    const ingestRes = await fetch(`http://localhost:${port}/api/transit/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        vehicleId: 'BUS-E2E',
        routeId: 'R1',
        lat: 22.5612,
        lon: 72.9445,
        speedKmh: 33.5,
        passengerCount: 29,
        capacity: 45
      })
    });
    assert.equal(ingestRes.status, 200);
    const ingestJson = await ingestRes.json();
    assert.equal(ingestJson.success, true);
    assert.equal(ingestJson.vehicle.vehicleId, 'BUS-E2E');

    let buffer = '';
    let sawVehicleEvent = false;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !sawVehicleEvent) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes('BUS-E2E') && buffer.includes('22.5612')) {
        sawVehicleEvent = true;
      }
    }
    abortCtrl.abort();
    assert.ok(sawVehicleEvent, 'SSE /api/transit/stream should emit custom vehicle GPS ping');

    const simStep = await fetch(`http://localhost:${port}/api/transit/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'step' })
    });
    assert.equal(simStep.status, 200);
    const stepJson = await simStep.json();
    assert.ok(stepJson.vehicles.length >= 3);

    // Citizen location ETA lookup near V.V. Nagar Mota Bazaar
    const etaNormalRes = await fetch(`http://localhost:${port}/api/transit/eta?lat=22.5525&lon=72.9295`);
    assert.equal(etaNormalRes.status, 200);
    const etaNormalJson = await etaNormalRes.json();
    assert.equal(etaNormalJson.success, true);
    assert.ok(etaNormalJson.targetStop.name.includes('Mota Bazaar'));
    assert.ok(etaNormalJson.arrivals.length >= 1);

    // Switch simulation to rush_hour -> ETA must strictly increase
    const rushRes = await fetch(`http://localhost:${port}/api/transit/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'scenario', scenario: 'rush_hour' })
    });
    assert.equal(rushRes.status, 200);
    const etaRushRes = await fetch(`http://localhost:${port}/api/transit/eta?lat=22.5525&lon=72.9295`);
    const etaRushJson = await etaRushRes.json();
    assert.ok(
      etaRushJson.arrivals[0].etaSeconds > etaNormalJson.arrivals[0].etaSeconds,
      'Rush hour congestion scenario must lengthen citizen ETA'
    );
  } finally {
    child.kill();
    if (hadHistory) {
      fs.writeFileSync(historyBackup, prevHistory, 'utf8');
    } else if (fs.existsSync(historyBackup)) {
      fs.rmSync(historyBackup, { force: true });
    }
  }
});

test('Transit citizen path-ETA handles multi-stop turnaround, delay scenarios, and records stop-crossing ETA accuracy', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartcity-eta-'));
  const historyPath = path.join(tmpDir, 'history.jsonl');
  const etaEvalPath = path.join(tmpDir, 'eta_eval.json');

  try {
    const svc = createTransitTrackingService({ historyPath, etaEvalPath });

    // Query upstream stop (R1:4 Mota Bazaar -> BUS-101 is multiple stops away)
    const normalEta = svc.getCitizenEtaForLocation({ stopKey: 'R1:4' });
    assert.equal(normalEta.success, true);
    assert.equal(normalEta.arrivals[0].vehicleId, 'BUS-101');
    assert.ok(normalEta.arrivals[0].stopsAway >= 3);

    // Rush hour extends ETA
    svc.setSimulationScenario('rush_hour');
    const rushEta = svc.getCitizenEtaForLocation({ stopKey: 'R1:4' });
    assert.ok(rushEta.arrivals[0].etaSeconds > normalEta.arrivals[0].etaSeconds);

    // Delay incident holds BUS-102 in DELAYED state
    svc.setSimulationScenario('delay_incident', 'BUS-102');
    const delayEta = svc.getCitizenEtaForLocation({ stopKey: 'R2:3' });
    assert.equal(delayEta.arrivals[0].vehicleId, 'BUS-102');
    assert.equal(delayEta.arrivals[0].status, 'DELAYED');

    // Reset to normal and step enough times to cross >= 1 stop checkpoint -> records MAE/RMSE
    svc.setSimulationScenario('normal');
    for (let i = 0; i < 6; i++) svc.stepFleet();
    const acc = svc.getEtaAccuracySummary();
    assert.ok(acc.sampleCount >= 1, 'Crossing simulated stops should record arrival ETA accuracy');
    assert.ok(typeof acc.maeSeconds === 'number' && acc.maeSeconds >= 0);
    assert.ok(fs.existsSync(etaEvalPath), 'ETA evaluation report should persist to disk');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
