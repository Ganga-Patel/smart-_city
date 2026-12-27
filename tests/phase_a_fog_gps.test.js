const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const telemetrySchema = require('../webapp/telemetry-schema');
const { createFogGatewayService } = require('../webapp/fog-gateway-service');

test('Canonical schema enforces active-low MQ2 and active-high Rain polarity', () => {
  // MQ2 = 0 -> gasAlert true, 480 PPM; Rain = 1 -> rainDetected true
  const alertPkt = telemetrySchema.normalizeTelemetryPacket({
    DHT22: { temperature: 31.2, humidity: 64.5 },
    Rain: { value: 1 },
    MQ2: { value: 0 },
    GPS: { lat: 22.5645, lon: 72.9289, satellites: 8 }
  });
  assert.equal(alertPkt.sensors.mq2Raw, 0);
  assert.equal(alertPkt.sensors.gasAlert, true);
  assert.equal(alertPkt.sensors.gasPpm, 480);
  assert.equal(alertPkt.sensors.rainRaw, 1);
  assert.equal(alertPkt.sensors.rainDetected, true);
  assert.equal(alertPkt.location.gpsFix, true);

  // MQ2 = 1 -> gasAlert false, 120 PPM; Rain = 0 -> rainDetected false
  const normalPkt = telemetrySchema.normalizeTelemetryPacket({
    nodeId: 'node_02',
    sensors: { temperature: 27.4, humidity: 55.0, rainRaw: 0, mq2Raw: 1 },
    location: { lat: 22.5516, lon: 72.9300 }
  });
  assert.equal(normalPkt.sensors.mq2Raw, 1);
  assert.equal(normalPkt.sensors.gasAlert, false);
  assert.equal(normalPkt.sensors.gasPpm, 120);
  assert.equal(normalPkt.sensors.rainRaw, 0);
  assert.equal(normalPkt.sensors.rainDetected, false);
});

test('Canonical schema validates coordinate bounds and rejects (0, 0) unfixed GPS', () => {
  assert.equal(telemetrySchema.isValidCoordinates(22.5645, 72.9289), true);
  assert.equal(telemetrySchema.isValidCoordinates(0, 0), false);
  assert.equal(telemetrySchema.isValidCoordinates(95, 72.9), false);
  assert.equal(telemetrySchema.isValidCoordinates(22.5, -190), false);

  const unfixed = telemetrySchema.normalizeTelemetryPacket({
    nodeId: 'node_unfixed',
    location: { lat: 0, lon: 0 },
    sensors: { temperature: 28, humidity: 60 }
  });
  assert.equal(unfixed.location.gpsFix, false);
  assert.equal(unfixed.location.lat, null);
  assert.equal(unfixed.location.lon, null);
});

test('Fog Gateway store-and-forward queue buffers offline packets and flushes in FIFO order', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartcity-fog-'));
  const tmpQueue = path.join(tmpDir, 'fog_queue.jsonl');

  try {
    let cloudOnline = false;
    const syncedOrder = [];

    const gateway = createFogGatewayService({
      queuePath: tmpQueue,
      cloudSyncFn: async (pkt) => {
        if (!cloudOnline) {
          throw new Error('Simulated Cloud RTDB outage');
        }
        syncedOrder.push(pkt.nodeId + ':' + pkt.sensors.temperature);
        return true;
      }
    });

    for (let i = 1; i <= 5; i++) {
      const res = await gateway.ingestPacket({
        nodeId: `esp_${i}`,
        location: { lat: 22.56 + i * 0.001, lon: 72.93 + i * 0.001, satellites: 7 },
        sensors: { temperature: 25 + i, humidity: 55, rainRaw: 1, mq2Raw: 1 }
      });
      assert.equal(res.cloudSynced, false);
      assert.equal(res.queued, true);
    }

    assert.equal(gateway.getQueueDepth(), 5);
    assert.equal(gateway.getLiveNodes().count, 5);

    // Recover Cloud and flush in strict FIFO order
    cloudOnline = true;
    const flushRes = await gateway.flushQueue();
    assert.equal(flushRes.success, true);
    assert.equal(flushRes.flushedCount, 5);
    assert.equal(flushRes.remainingCount, 0);
    assert.equal(gateway.getQueueDepth(), 0);
    assert.deepEqual(syncedOrder, [
      'esp_1:26',
      'esp_2:27',
      'esp_3:28',
      'esp_4:29',
      'esp_5:30'
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Merged ESP+GPS Arduino sketch has zero pin conflicts and firebase-service.js uses active-low MQ2', () => {
  const inoPath = path.resolve(__dirname, '..', 'SENSOR', 'smartcity_esp_node', 'smartcity_esp_node.ino');
  const inoSource = fs.readFileSync(inoPath, 'utf8');

  const pinMatches = {
    DHTPIN: inoSource.match(/#define\s+DHTPIN\s+(\S+)/)?.[1],
    RAIN_PIN: inoSource.match(/#define\s+RAIN_PIN\s+(\S+)/)?.[1],
    MQ2_PIN: inoSource.match(/#define\s+MQ2_PIN\s+(\S+)/)?.[1],
    GPS_RX_PIN: inoSource.match(/#define\s+GPS_RX_PIN\s+(\S+)/)?.[1],
    GPS_TX_PIN: inoSource.match(/#define\s+GPS_TX_PIN\s+(\S+)/)?.[1]
  };

  assert.equal(pinMatches.DHTPIN, 'D3');
  assert.equal(pinMatches.RAIN_PIN, 'D2');
  assert.equal(pinMatches.MQ2_PIN, 'D1'); // Moved off D5!
  assert.equal(pinMatches.GPS_RX_PIN, '12'); // D6
  assert.equal(pinMatches.GPS_TX_PIN, '14'); // D5

  const uniquePins = new Set(Object.values(pinMatches));
  assert.equal(uniquePins.size, 5, 'Expected 5 distinct GPIO/pin assignments with zero conflicts');

  const fbSvcPath = path.resolve(__dirname, '..', 'webapp', 'public', 'js', 'firebase-service.js');
  const fbSource = fs.readFileSync(fbSvcPath, 'utf8');
  assert.ok(fbSource.includes('normalized.gasRaw === 0 ? 480 : 120'));
  assert.ok(fbSource.includes('normalized.gasRaw === 0'));
  assert.ok(!fbSource.includes('normalized.gasRaw === 1 ? 480 : 120'));
});

test('Express API /api/fog/ingest, /api/nodes/simulate, and /api/nodes/live track ESP+GPS nodes', async () => {
  const port = 3197;
  const serverPath = path.resolve(__dirname, '..', 'webapp', 'server.js');
  const queueBackup = path.resolve(__dirname, '..', 'data', 'fog_queue.jsonl');
  const hadQueueBefore = fs.existsSync(queueBackup);
  const prevQueueContent = hadQueueBefore ? fs.readFileSync(queueBackup, 'utf8') : null;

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

    // Simulate 2 steps along Anand patrol route -> builds 2-point GPS trail
    const sim1 = await fetch(`http://localhost:${port}/api/nodes/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'anand_patrol', nodeId: 'esp_patrol_test' })
    });
    const sim2 = await fetch(`http://localhost:${port}/api/nodes/simulate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'anand_patrol', nodeId: 'esp_patrol_test' })
    });
    assert.equal(sim1.status, 200);
    assert.equal(sim2.status, 200);

    // Direct /api/fog/ingest with active-low gas alert
    const ingestRes = await fetch(`http://localhost:${port}/api/fog/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        nodeId: 'esp_gas_probe',
        lat: 22.5532,
        lon: 72.9242,
        temperature: 33.1,
        humidity: 60.0,
        rainRaw: 1,
        mq2Raw: 0,
        forceQueue: false
      })
    });
    assert.equal(ingestRes.status, 200);
    const ingestJson = await ingestRes.json();
    assert.equal(ingestJson.packet.sensors.gasAlert, true);
    assert.equal(ingestJson.packet.sensors.gasPpm, 480);

    const liveRes = await fetch(`http://localhost:${port}/api/nodes/live`);
    assert.equal(liveRes.status, 200);
    const liveJson = await liveRes.json();
    assert.equal(liveJson.success, true);

    const patrolNode = liveJson.nodes.find((n) => n.nodeId === 'esp_patrol_test');
    const gasNode = liveJson.nodes.find((n) => n.nodeId === 'esp_gas_probe');
    assert.ok(patrolNode, 'Simulated patrol node should appear in /api/nodes/live');
    assert.ok(patrolNode.trail.length >= 2, 'Patrol node should build GPS breadcrumb trail');
    assert.equal(typeof patrolNode.trail[0].lat, 'number');
    assert.equal(typeof patrolNode.trail[0].lon, 'number');
    assert.ok(gasNode, 'Ingested gas node should appear in /api/nodes/live');
    assert.equal(gasNode.sensors.gasAlert, true);
  } finally {
    child.kill();
    if (hadQueueBefore) {
      fs.writeFileSync(queueBackup, prevQueueContent, 'utf8');
    } else if (fs.existsSync(queueBackup)) {
      fs.rmSync(queueBackup, { force: true });
    }
  }
});
