const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  createHealthcareEmergencyService,
  parseOverpassElements,
  buildOverpassQuery
} = require('../webapp/healthcare-emergency-service');

test('Overpass parser normalizes OSM nodes and ways cleanly and sorts by distance + ambulance ETA', async () => {
  const sampleElements = [
    {
      type: 'node',
      id: 101,
      lat: 22.5618,
      lon: 72.9442,
      tags: { amenity: 'hospital', name: 'General Civil Hospital Anand', emergency: 'yes', phone: '02692-240108' }
    },
    {
      type: 'way',
      id: 202,
      center: { lat: 22.5484, lon: 72.8936 },
      tags: { amenity: 'hospital', name: 'Shree Krishna Hospital Karamsad', opening_hours: '24/7' }
    },
    {
      type: 'node',
      id: 303,
      lat: 22.5632,
      lon: 72.9412,
      tags: { amenity: 'fire_station', name: 'Anand Fire Station' }
    }
  ];

  const ql = buildOverpassQuery(22.5645, 72.9289, 5000);
  assert.ok(ql.includes('around:5000,22.5645,72.9289'));

  const parsed = parseOverpassElements(sampleElements);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[1].lat, 22.5484);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartcity-health-'));
  try {
    const svc = createHealthcareEmergencyService({
      dispatchLogPath: path.join(tmpDir, 'dispatch.jsonl'),
      fetchFn: async () => ({
        ok: true,
        json: async () => ({ elements: sampleElements })
      })
    });

    const res = await svc.getNearbyHealthcare({ placeId: 'anand_center', speedKmh: 30 });
    assert.equal(res.success, true);
    assert.equal(res.source, 'overpass-live');
    assert.equal(res.hospitals.length, 2);
    assert.ok(res.hospitals[0].distanceKm <= res.hospitals[1].distanceKm);
    assert.ok(res.nearestEmergency.hospital.ambulanceEtaMin >= 1);
    assert.equal(res.fireStations[0].name, 'Anand Fire Station');
    assert.ok(res.emergencyHelplines.some(h => h.number === '108'));
    assert.ok(res.emergencyHelplines.some(h => h.number === '112'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Healthcare service falls back cleanly across 3 preset places when Overpass is unavailable and logs SOS dispatch', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartcity-health-fb-'));
  const dispatchPath = path.join(tmpDir, 'dispatch.jsonl');

  try {
    const svc = createHealthcareEmergencyService({
      dispatchLogPath: dispatchPath,
      fetchFn: async () => {
        throw new Error('Simulated Overpass rate limit');
      }
    });

    for (const placeId of ['anand_center', 'vv_nagar_karamsad', 'vadodara_central']) {
      const nearby = await svc.getNearbyHealthcare({ placeId });
      assert.equal(nearby.source, 'verified-local-cache');
      assert.ok(nearby.hospitals.length >= 1, `${placeId} should have local fallback hospitals`);
      assert.ok(nearby.nearestEmergency.hospital, `${placeId} should resolve nearest emergency hospital`);
    }

    const sos = await svc.previewEmergencyDispatch({ placeId: 'anand_center', incidentType: 'medical' });
    assert.equal(sos.success, true);
    assert.equal(sos.dispatch.helpline, '108');
    assert.ok(fs.existsSync(dispatchPath), 'SOS dispatch preview should write audit log');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Express APIs /api/healthcare/places, /api/healthcare/nearby, and /api/healthcare/sos-preview work end-to-end', async () => {
  const port = 3193;
  const serverPath = path.resolve(__dirname, '..', 'webapp', 'server.js');
  const dispatchBackup = path.resolve(__dirname, '..', 'data', 'emergency_dispatch_log.jsonl');
  const hadLog = fs.existsSync(dispatchBackup);
  const prevLog = hadLog ? fs.readFileSync(dispatchBackup, 'utf8') : null;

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

    const placesRes = await fetch(`http://localhost:${port}/api/healthcare/places`);
    assert.equal(placesRes.status, 200);
    const placesJson = await placesRes.json();
    assert.equal(placesJson.presetPlaces.length, 3);

    const nearbyRes = await fetch(`http://localhost:${port}/api/healthcare/nearby?placeId=vv_nagar_karamsad`);
    assert.equal(nearbyRes.status, 200);
    const nearbyJson = await nearbyRes.json();
    assert.equal(nearbyJson.success, true);
    assert.ok(nearbyJson.hospitals.length >= 1);

    const sosRes = await fetch(`http://localhost:${port}/api/healthcare/sos-preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ placeId: 'anand_center', incidentType: 'fire_gas' })
    });
    assert.equal(sosRes.status, 200);
    const sosJson = await sosRes.json();
    assert.equal(sosJson.success, true);
    assert.equal(sosJson.dispatch.helpline, '101');
  } finally {
    child.kill();
    if (hadLog) {
      fs.writeFileSync(dispatchBackup, prevLog, 'utf8');
    } else if (fs.existsSync(dispatchBackup)) {
      fs.rmSync(dispatchBackup, { force: true });
    }
  }
});
