const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { createParkingFogService, ANAND_PARKING_LOTS } = require('../webapp/parking-fog-service');

test('Parking Fog service enforces active-low IR polarity and computes lot availability', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartcity-parking-'));
  try {
    const svc = createParkingFogService({
      eventsPath: path.join(tmpDir, 'events.jsonl'),
      benchmarkPath: path.join(tmpDir, 'bench.json')
    });

    const initial = svc.getLotsSummary();
    assert.equal(initial.lots.length, ANAND_PARKING_LOTS.length);
    assert.equal(initial.totals.totalSlots, 20);

    // rawSensor = 0 -> occupied = true
    const occRes = svc.ingestParkingEvent({ lotId: 'lot_railway', slotId: 'A2', rawSensor: 0 });
    assert.equal(occRes.success, true);
    assert.equal(occRes.event.occupied, true);
    assert.ok(occRes.fogProcessMs >= 0);

    // rawSensor = 1 -> occupied = false
    const freeRes = svc.ingestParkingEvent({ lotId: 'lot_railway', slotId: 'A2', rawSensor: 1 });
    assert.equal(freeRes.event.occupied, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Fog vs Cloud benchmark runs cleanly and persists benchmark report', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartcity-bench-'));
  const benchPath = path.join(tmpDir, 'bench.json');

  try {
    const svc = createParkingFogService({
      eventsPath: path.join(tmpDir, 'events.jsonl'),
      benchmarkPath: benchPath
    });

    const report = await svc.runLatencyBenchmark({ iterations: 10, lotId: 'lot_railway', skipNetwork: true });
    assert.equal(report.success, true);
    assert.equal(report.iterations, 10);
    assert.ok(report.fog.meanMs < report.cloud.combined.meanMs);
    assert.ok(report.comparison.speedupFactor > 1);
    assert.ok(fs.existsSync(benchPath));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Parking IR Arduino sketch publishes to smartcity/parking/ with active-low LOW detection', () => {
  const inoPath = path.resolve(__dirname, '..', 'SENSOR', 'parking_ir_node', 'parking_ir_node.ino');
  const src = fs.readFileSync(inoPath, 'utf8');
  assert.ok(src.includes('smartcity/parking/'));
  assert.ok(src.includes('rawVal == LOW'));
  assert.ok(src.includes('PubSubClient'));
});

test('Express parking SSE /api/parking/stream, /api/parking/ingest, and /api/parking/lots work end-to-end', async () => {
  const port = 3196;
  const serverPath = path.resolve(__dirname, '..', 'webapp', 'server.js');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Server startup timed out')), 20000);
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

    // Open SSE stream
    const ac = new AbortController();
    const sseRes = await fetch(`http://localhost:${port}/api/parking/stream`, { signal: ac.signal });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.headers.get('content-type').includes('text/event-stream'));

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let initialChunk = '';
    while (!initialChunk.includes('event: parking')) {
      const { value, done } = await reader.read();
      if (done) break;
      initialChunk += decoder.decode(value, { stream: true });
    }
    assert.ok(initialChunk.includes('lot_railway'));

    // Ingest bay occupancy change and verify SSE + /api/parking/lots reflect it
    const ingestRes = await fetch(`http://localhost:${port}/api/parking/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lotId: 'lot_vv_nagar', slotId: 'B3', rawSensor: 0, source: 'test-ir' })
    });
    assert.equal(ingestRes.status, 200);
    const ingestJson = await ingestRes.json();
    assert.equal(ingestJson.event.occupied, true);

    let updateChunk = '';
    while (!updateChunk.includes('"slotId":"B3","occupied":true')) {
      const { value, done } = await reader.read();
      if (done) break;
      updateChunk += decoder.decode(value, { stream: true });
    }
    ac.abort();

    const lotsRes = await fetch(`http://localhost:${port}/api/parking/lots`);
    assert.equal(lotsRes.status, 200);
    const lotsJson = await lotsRes.json();
    const vv = lotsJson.lots.find((l) => l.lotId === 'lot_vv_nagar');
    assert.equal(vv.slots.find((s) => s.slotId === 'B3').occupied, true);
  } finally {
    child.kill();
  }
});
