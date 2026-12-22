const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { createFogSecurityService } = require('../webapp/fog-security-service');
const { createFogGatewayService } = require('../webapp/fog-gateway-service');

test('ACO Feature Selection + K-Means improves F1 and cuts False Positives vs unweighted baseline', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartcity-sec-'));
  const benchPath = path.join(tmpDir, 'security_aco_benchmark.json');
  const incPath = path.join(tmpDir, 'security_incidents.jsonl');

  try {
    const sec = createFogSecurityService({ benchmarkPath: benchPath, incidentsPath: incPath });
    const report = sec.runAcoOptimization({ persist: true });

    assert.equal(report.selectedFeatures.length, 5);
    assert.ok(report.acoMetrics.f1 > report.baselineMetrics.f1, 'ACO+KMeans F1 should exceed raw baseline');
    assert.ok(
      report.acoMetrics.falsePositiveRate < report.baselineMetrics.falsePositiveRate,
      'ACO+KMeans false positive rate should be lower than raw baseline'
    );
    assert.ok(fs.existsSync(benchPath), 'Benchmark JSON report should be written to disk');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Fog Security detects Spoof, Flood DoS, GPS Teleport, and Stuck Sensor attacks while keeping clean patrols TRUSTED', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartcity-sec-atk-'));
  try {
    const sec = createFogSecurityService({
      benchmarkPath: path.join(tmpDir, 'bench.json'),
      incidentsPath: path.join(tmpDir, 'inc.jsonl')
    });
    const syncedPackets = [];
    const gw = createFogGatewayService({
      queuePath: path.join(tmpDir, 'queue.jsonl'),
      securityService: sec,
      cloudSyncFn: async (pkt) => {
        syncedPackets.push(pkt.nodeId);
        return true;
      }
    });

    // Normal Anand patrol clicks must stay TRUSTED even if clicked rapidly
    const p1 = await gw.simulateNode({ preset: 'anand_patrol', nodeId: 'node_clean' });
    const p2 = await gw.simulateNode({ preset: 'anand_patrol', nodeId: 'node_clean' });
    assert.equal(p1.quarantined, false);
    assert.equal(p2.quarantined, false);
    assert.equal(p2.node.securityState, 'TRUSTED');

    // Legit MQ2 digital alert (480 PPM) must not be falsely quarantined as a cyberattack
    const gasPkt = await gw.simulateNode({ preset: 'gas_alert', nodeId: 'node_gas_ok' });
    assert.equal(gasPkt.node.securityState, 'TRUSTED');

    // Inject all 4 cyber/fault attack presets
    const atk1 = await gw.simulateAttack({ preset: 'sensor_spoof', nodeId: 'atk_spoof' });
    assert.equal(atk1.nodeSecurity.attackType, 'SENSOR_SPOOF');
    assert.equal(atk1.nodeSecurity.securityState, 'QUARANTINED');

    const atk2 = await gw.simulateAttack({ preset: 'packet_flood', nodeId: 'atk_flood' });
    assert.equal(atk2.nodeSecurity.attackType, 'FLOOD_DOS');
    assert.equal(atk2.nodeSecurity.securityState, 'QUARANTINED');

    const atk3 = await gw.simulateAttack({ preset: 'gps_teleport', nodeId: 'atk_gps' });
    assert.equal(atk3.nodeSecurity.attackType, 'GPS_TELEPORT');
    assert.equal(atk3.nodeSecurity.securityState, 'QUARANTINED');

    const atk4 = await gw.simulateAttack({ preset: 'stuck_fault', nodeId: 'atk_stuck' });
    assert.equal(atk4.nodeSecurity.attackType, 'STUCK_FAULT');
    assert.equal(atk4.nodeSecurity.securityState, 'QUARANTINED');

    // Follow-up packet from quarantined node must be blocked before Cloud sync
    const countBefore = syncedPackets.length;
    const blockedRes = await gw.ingestPacket({
      nodeId: 'atk_spoof',
      lat: 22.564,
      lon: 72.955,
      temperature: 29.0,
      humidity: 58,
      rainRaw: 1,
      mq2Raw: 1
    });
    assert.equal(blockedRes.quarantined, true);
    assert.equal(blockedRes.cloudSynced, false);
    assert.equal(syncedPackets.length, countBefore, 'Quarantined node must not trigger cloudSyncFn');

    // Operator release restores TRUSTED state and Cloud sync
    const released = sec.releaseNode('atk_spoof');
    assert.equal(released.securityState, 'TRUSTED');
    const cleanAfterRelease = await gw.ingestPacket({
      nodeId: 'atk_spoof',
      lat: 22.564,
      lon: 72.955,
      temperature: 29.2,
      humidity: 58,
      rainRaw: 1,
      mq2Raw: 1
    });
    assert.equal(cleanAfterRelease.quarantined, false);
    assert.equal(cleanAfterRelease.cloudSynced, true);
    assert.equal(syncedPackets.length, countBefore + 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Express Security SSE /api/security/stream, simulate-attack, aco/train, and release work end-to-end', async () => {
  const port = 3195;
  const serverPath = path.resolve(__dirname, '..', 'webapp', 'server.js');
  const benchFile = path.resolve(__dirname, '..', 'data', 'security_aco_benchmark.json');
  const hadBench = fs.existsSync(benchFile);
  const prevBench = hadBench ? fs.readFileSync(benchFile, 'utf8') : null;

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
    const sseRes = await fetch(`http://localhost:${port}/api/security/stream`, { signal: abortCtrl.signal });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();

    // Inject GPS Teleport attack via REST API
    const atkRes = await fetch(`http://localhost:${port}/api/security/simulate-attack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'gps_teleport', nodeId: 'sec_e2e_node' })
    });
    assert.equal(atkRes.status, 200);
    const atkJson = await atkRes.json();
    assert.equal(atkJson.success, true);
    assert.equal(atkJson.quarantined, true);
    assert.equal(atkJson.nodeSecurity.attackType, 'GPS_TELEPORT');

    let buffer = '';
    let sawQuarantinedEvent = false;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !sawQuarantinedEvent) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      if (buffer.includes('sec_e2e_node') && buffer.includes('QUARANTINED')) {
        sawQuarantinedEvent = true;
      }
    }
    abortCtrl.abort();
    assert.ok(sawQuarantinedEvent, 'SSE /api/security/stream should push quarantined node update');

    // Train ACO benchmark endpoint
    const trainRes = await fetch(`http://localhost:${port}/api/security/aco/train`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ iterations: 12 })
    });
    assert.equal(trainRes.status, 200);
    const trainJson = await trainRes.json();
    assert.equal(trainJson.success, true);
    assert.ok(trainJson.benchmark.acoMetrics.f1 > 85);

    // Release quarantined node via REST API
    const relRes = await fetch(`http://localhost:${port}/api/security/release/sec_e2e_node`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(relRes.status, 200);
    const relJson = await relRes.json();
    assert.equal(relJson.nodeSecurity.securityState, 'TRUSTED');
  } finally {
    child.kill();
    if (hadBench) {
      fs.writeFileSync(benchFile, prevBench, 'utf8');
    } else if (fs.existsSync(benchFile)) {
      fs.rmSync(benchFile, { force: true });
    }
  }
});
