const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');

const { RealtimePredictiveEngine } = require('../webapp/realtime-predictive-service');

test('Ring buffer stays bounded at 120 ticks and computes slope + nowcasts', () => {
  const engine = new RealtimePredictiveEngine();
  const baseMs = Date.now() - 130 * 60000;

  for (let i = 0; i < 130; i++) {
    engine.pushTick('temperature', 25 + i * 0.05, {
      timestamp: baseMs + i * 60000,
      source: 'unit-test'
    });
  }

  const summary = engine.getPredictiveSummary('temperature');
  assert.equal(summary.bufferCount, 120);
  assert.equal(summary.nowcast.length, 4);
  assert.deepEqual(summary.nowcast.map(n => n.horizonMinutes), [5, 15, 30, 60]);
  assert.ok(summary.trendSlopePerHour > 2.5);
  assert.equal(summary.trendDirection, 'rising');
  assert.ok(summary.drift.rollingMae !== null);
});

test('Proactive incident prediction triggers HEAT_THRESHOLD_PREDICTED before breach', () => {
  const engine = new RealtimePredictiveEngine();
  const res = engine.simulateIncidentScenario('heat_ramp');
  const incidents = res.summary.proactiveIncidents;

  const heatPred = incidents.find(i => i.id === 'HEAT_THRESHOLD_PREDICTED');
  assert.ok(heatPred, 'Expected HEAT_THRESHOLD_PREDICTED incident');
  assert.equal(heatPred.status, 'PREDICTED');
  assert.ok(heatPred.predictedInMinutes > 0 && heatPred.predictedInMinutes <= 60);
  assert.ok(heatPred.recommendedAction.length > 10);
});

test('Proactive incident prediction triggers TRAFFIC_BOTTLENECK_PREDICTED on congestion buildup', () => {
  const engine = new RealtimePredictiveEngine();
  // Seed pre-existing live tick to verify monotonic timestamp handling prevents -25 slope clamp
  engine.pushTick('traffic', 41, { timestamp: Date.now(), source: 'mappls-traffic', secondaryValue: 21 });
  const res = engine.simulateIncidentScenario('traffic_jam');
  const incidents = res.summary.proactiveIncidents;

  assert.ok(res.summary.trendSlopePerHour < 0 && res.summary.trendSlopePerHour > -25, `Expected realistic slope, got ${res.summary.trendSlopePerHour}`);
  const trafficPred = incidents.find(i => i.id === 'TRAFFIC_BOTTLENECK_PREDICTED' || i.id === 'TRAFFIC_CONGESTION_ACTIVE');
  assert.ok(trafficPred, 'Expected proactive traffic bottleneck incident');
  assert.ok(trafficPred.recommendedAction.includes('NH 48') || trafficPred.recommendedAction.includes('Station Rd'));
});

test('Drift anomaly detection flags sudden telemetry spike with Z-score', () => {
  const engine = new RealtimePredictiveEngine();
  const res = engine.simulateIncidentScenario('spike');
  const driftInc = res.summary.proactiveIncidents.find(i => i.id === 'DRIFT_ANOMALY_TEMPERATURE');

  assert.ok(driftInc, 'Expected DRIFT_ANOMALY_TEMPERATURE');
  assert.ok(driftInc.zScore >= 2.2);
});

test('Dataset replay mode steps through traffic_dataset.csv cleanly', () => {
  const engine = new RealtimePredictiveEngine();
  const step1 = engine.stepDatasetReplay();
  const step2 = engine.stepDatasetReplay();

  assert.ok(step1 && step2);
  assert.equal(step1.index, 0);
  assert.equal(step2.index, 1);

  const summary = engine.getPredictiveSummary('traffic');
  assert.equal(summary.bufferCount, 2);
  assert.equal(summary.source, 'dataset-replay');
  assert.equal(summary.patterns.trafficPeakWindow, '18:00 – 20:00 IST');
});

test('Live Express SSE /api/realtime/predictive-stream and POST /api/realtime/simulate-tick', async () => {
  const port = 3198;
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

    // 1. Trigger heat_ramp simulation
    const simRes = await fetch(`http://localhost:${port}/api/realtime/simulate-tick`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'heat_ramp' })
    });
    assert.equal(simRes.status, 200);
    const simJson = await simRes.json();
    assert.equal(simJson.success, true);

    // 2. Verify SSE stream emits predictive event
    const ac = new AbortController();
    const sseRes = await fetch(`http://localhost:${port}/api/realtime/predictive-stream?module=temperature&mode=live`, {
      signal: ac.signal
    });
    assert.equal(sseRes.status, 200);
    assert.ok(sseRes.headers.get('content-type').includes('text/event-stream'));

    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let collected = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      collected += decoder.decode(value, { stream: true });
      if (collected.includes('event: predictive') && collected.includes('\n\n')) {
        break;
      }
    }
    ac.abort();

    assert.ok(collected.includes('event: predictive'));
    assert.ok(collected.includes('HEAT_THRESHOLD_PREDICTED'));
  } finally {
    child.kill();
  }
});
