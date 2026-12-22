const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const path = require('node:path');

const forecastingService = require('../webapp/forecasting-service');

test('computeMetrics computes exact MAE, RMSE, MAPE, R2 and RMSE >= MAE', () => {
  const actuals = [10, 20, 30, 40];
  const predicted = [12, 18, 33, 37];
  const m = forecastingService.computeMetrics(actuals, predicted);

  assert.equal(m.sampleCount, 4);
  assert.equal(m.mae, 2.5);
  assert.ok(m.rmse >= m.mae);
  assert.ok(m.r2 > 0.9 && m.r2 <= 1);
  assert.ok(m.mape > 0);
});

test('solveRidgeOLS recovers clean linear relationship', () => {
  const X = [
    [1, 1],
    [1, 2],
    [1, 3],
    [1, 4],
    [1, 5]
  ];
  const y = [5, 7, 9, 11, 13]; // y = 3 + 2*x
  const weights = forecastingService.solveRidgeOLS(X, y, 0.0001);

  assert.ok(Math.abs(weights[0] - 3) < 0.05);
  assert.ok(Math.abs(weights[1] - 2) < 0.05);
});

test('loadTrafficDataset loads 720 monotonic hourly Anand corridor records', () => {
  const records = forecastingService.loadTrafficDataset();
  assert.equal(records.length, 720);

  for (let i = 1; i < records.length; i++) {
    assert.ok(records[i].timestamp > records[i - 1].timestamp);
    assert.ok(records[i].value >= 8 && records[i].value <= 80);
  }
});

test('Traffic module forecasting & walk-forward evaluation across models', async () => {
  for (const model of ['ridge_ar', 'holt_winters', 'seasonal_naive']) {
    const res = await forecastingService.getModuleForecast({
      module: 'traffic',
      horizon: '6h',
      model,
      forceRefresh: true
    });

    assert.equal(res.success, true);
    assert.equal(res.module, 'traffic');
    assert.equal(res.forecastHorizon, '6h');
    assert.equal(res.forecast.length, 6);
    assert.equal(res.history.length, 24);
    assert.ok(res.metrics.primaryModel.mae > 0);
    assert.ok(res.metrics.primaryModel.rmse >= res.metrics.primaryModel.mae);
    assert.ok(res.dataset.samples === 720);
  }

  for (const horizon of ['1h', '3h', '6h', '24h']) {
    const res = await forecastingService.getModuleForecast({
      module: 'traffic',
      horizon,
      model: 'ridge_ar',
      forceRefresh: true
    });
    assert.ok(
      res.metrics.primaryModel.r2 >= 0.94,
      `Expected traffic ridge_ar ${horizon} R^2 >= 0.94, got ${res.metrics.primaryModel.r2}`
    );
  }
});

test('Temperature module forecasting compares against Weather API & persists registry', async () => {
  const res = await forecastingService.getModuleForecast({
    module: 'temperature',
    horizon: '6h',
    model: 'ridge_ar',
    forceRefresh: true,
    latestHardwareSensor: { isLive: true, temperature: 29.4, humidity: 58 }
  });

  assert.equal(res.success, true);
  assert.equal(res.module, 'temperature');
  assert.equal(res.unit, '°C');
  assert.equal(res.forecast.length, 6);
  assert.ok(res.comparisonBaseline.includes('Open-Meteo'));
  assert.ok(res.metrics.primaryModel.mae >= 0);
  assert.ok(res.metrics.primaryModel.rmse >= res.metrics.primaryModel.mae);
  assert.equal(typeof res.metrics.meanForecastDiffC, 'number');

  // Verify registry persisted
  assert.ok(fs.existsSync(forecastingService.REGISTRY_PATH));
  const registry = forecastingService.readForecastRegistry();
  assert.ok(registry.runs['temperature:ridge_ar:6h']);
  assert.ok(registry.runs['traffic:ridge_ar:6h']);
});

test('Express API /api/forecast and /api/forecast/metrics serve valid JSON', async () => {
  const port = 3199;
  const serverPath = path.resolve(__dirname, '..', 'webapp', 'server.js');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    // Wait until server is listening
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

    const [tempRes, trafficRes, metricsRes] = await Promise.all([
      fetch(`http://localhost:${port}/api/forecast?module=temperature&horizon=6h&model=ridge_ar`),
      fetch(`http://localhost:${port}/api/forecast?module=traffic&horizon=6h&model=holt_winters`),
      fetch(`http://localhost:${port}/api/forecast/metrics`)
    ]);

    assert.equal(tempRes.status, 200);
    assert.equal(trafficRes.status, 200);
    assert.equal(metricsRes.status, 200);

    const tempJson = await tempRes.json();
    const trafficJson = await trafficRes.json();
    const metricsJson = await metricsRes.json();

    assert.equal(tempJson.success, true);
    assert.equal(tempJson.forecast.length, 6);
    assert.equal(trafficJson.success, true);
    assert.equal(trafficJson.forecast.length, 6);
    assert.equal(metricsJson.success, true);
    assert.ok(Object.keys(metricsJson.runs).length >= 2);
  } finally {
    child.kill();
  }
});
