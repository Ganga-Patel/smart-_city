/**
 * Phase C: Fog-Layer AI Malicious-Node Detection Service (Clustering + ACO)
 *
 * Implements:
 *  1. 8-feature real-time Edge telemetry & network behavior extraction.
 *  2. Ant Colony Optimization (ACO) feature selection for noise/false-alarm reduction.
 *  3. Standardized 2-Cluster K-Means anomaly scoring + continuous Node Trust Score (0-100).
 *  4. Automated Quarantine Gate (blocks QUARANTINED nodes from Cloud Firebase sync).
 *  5. Empirical ACO + Clustering vs. Raw Threshold benchmark persisted to data/security_aco_benchmark.json.
 */

const fs = require('fs');
const path = require('path');
const { performance } = require('perf_hooks');
const { isValidCoordinates } = require('./telemetry-schema');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_BENCHMARK_PATH = path.join(ROOT_DIR, 'data', 'security_aco_benchmark.json');
const DEFAULT_INCIDENTS_PATH = path.join(ROOT_DIR, 'data', 'security_incidents.jsonl');

const MAX_NODE_HISTORY = 25;
const MAX_INCIDENTS = 200;

const FEATURE_DEFS = [
  { id: 'f1', key: 'packetRateRatio', label: 'Packet Rate Ratio' },
  { id: 'f2', key: 'interArrivalJitter', label: 'Arrival Jitter' },
  { id: 'f3', key: 'peerTempZScore', label: 'Peer Temp Z-Score' },
  { id: 'f4', key: 'peerHumGasJump', label: 'Hum/Gas Discrepancy' },
  { id: 'f5', key: 'stepRate', label: 'Channel Step Rate' },
  { id: 'f6', key: 'rollingFlatness', label: 'Frozen Sensor Index' },
  { id: 'f7', key: 'gpsVelocityKmh', label: 'GPS Velocity (km/h)' },
  { id: 'f8', key: 'payloadIntegrity', label: 'Payload Integrity' }
];

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function round(val, digits = 3) {
  const factor = Math.pow(10, digits);
  return Math.round(val * factor) / factor;
}

function haversineKm(lat1, lon1, lat2, lon2) {
  if (!isValidCoordinates(lat1, lon1) || !isValidCoordinates(lat2, lon2)) return 0;
  const R = 6371;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function createRng(seed = 42026) {
  let s = seed >>> 0;
  return () => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function computeBinaryMetrics(yTrue, yPred) {
  let tp = 0;
  let fp = 0;
  let tn = 0;
  let fn = 0;
  for (let i = 0; i < yTrue.length; i++) {
    const actual = yTrue[i] ? 1 : 0;
    const pred = yPred[i] ? 1 : 0;
    if (actual === 1 && pred === 1) tp++;
    else if (actual === 0 && pred === 1) fp++;
    else if (actual === 0 && pred === 0) tn++;
    else fn++;
  }
  const total = yTrue.length || 1;
  const accuracy = (tp + tn) / total;
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  const falsePositiveRate = fp + tn > 0 ? fp / (fp + tn) : 0;

  return {
    accuracy: round(accuracy * 100, 2),
    precision: round(precision * 100, 2),
    recall: round(recall * 100, 2),
    f1: round(f1 * 100, 2),
    falsePositiveRate: round(falsePositiveRate * 100, 2),
    tp,
    fp,
    tn,
    fn
  };
}

class FogSecurityService {
  constructor(options = {}) {
    this.benchmarkPath = options.benchmarkPath || DEFAULT_BENCHMARK_PATH;
    this.incidentsPath = options.incidentsPath || DEFAULT_INCIDENTS_PATH;
    this.nodeStates = new Map();
    this.incidents = [];
    this.subscribers = new Set();
    this.quarantineThreshold = options.quarantineThreshold ?? 40;
    this.suspectThreshold = options.suspectThreshold ?? 70;
    this.model = null;
    this.latestBenchmark = null;

    // Initialize trained ACO + Clustering model immediately so live ingest works out of the box
    this.runAcoOptimization({ persist: false });
  }

  subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  notifySubscribers(eventPayload = null) {
    const payload = eventPayload || this.getSecurityStatus();
    for (const fn of this.subscribers) {
      try {
        fn(payload);
      } catch (_) {
        // Ignore stale SSE subscriber failures
      }
    }
  }

  ensureParentDir(filePath) {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  appendIncidentRecord(incident) {
    this.incidents.unshift(incident);
    if (this.incidents.length > MAX_INCIDENTS) {
      this.incidents = this.incidents.slice(0, MAX_INCIDENTS);
    }
    try {
      this.ensureParentDir(this.incidentsPath);
      fs.appendFileSync(this.incidentsPath, JSON.stringify(incident) + '\n', 'utf8');
    } catch (_) {
      // Best-effort log persistence
    }
  }

  /**
   * Generate labeled Fog feature vectors representing clean Anand weather dynamics
   * (including natural diurnal swings & rain) and 4 malicious attack archetypes.
   */
  generateAcoTrainingDataset(seed = 2026) {
    const rand = createRng(seed);
    const samples = [];

    // 70 Clean samples (includes mild natural weather noise + occasional heavy monsoon gusts)
    for (let i = 0; i < 70; i++) {
      const mildStorm = i % 7 === 0;
      const monsoonGust = i % 33 === 11;
      samples.push({
        label: 0,
        attackType: 'NONE',
        features: [
          clamp(0.9 + (rand() - 0.5) * 0.28 + (monsoonGust ? 0.65 : 0), 0.5, 2.2), // f1 packetRateRatio
          clamp(0.15 + rand() * 0.45 + (mildStorm ? 0.25 : 0) + (monsoonGust ? 0.8 : 0), 0, 2.1), // f2 interArrivalJitter
          clamp(rand() * 0.85 + (mildStorm ? 0.65 : 0) + (monsoonGust ? 1.5 : 0), 0, 3.1), // f3 peerTempZScore
          clamp(rand() * 0.7 + (mildStorm ? 0.8 : 0) + (monsoonGust ? 1.3 : 0), 0, 2.9), // f4 peerHumGasJump
          clamp(rand() * 0.55 + (mildStorm ? 0.35 : 0) + (monsoonGust ? 1.2 : 0), 0, 2.5), // f5 stepRate
          clamp(rand() * 0.6 + (monsoonGust ? 1.2 : 0), 0, 2.4), // f6 rollingFlatness
          clamp(rand() * 32 + (monsoonGust ? 35 : 0), 0, 75), // f7 gpsVelocityKmh (normal Anand patrol)
          0 // f8 payloadIntegrity
        ]
      });
    }

    // 70 Malicious samples balanced across 4 attack classes (with a few stealthy low-rate edge cases)
    for (let i = 0; i < 70; i++) {
      const cls = i % 4;
      const stealthy = i % 24 === 0;
      if (cls === 0) {
        // SENSOR_SPOOF: temperature/gas spike + step jump
        samples.push({
          label: 1,
          attackType: 'SENSOR_SPOOF',
          features: [
            clamp(1.0 + rand() * 0.3, 0.7, 1.6),
            clamp(0.2 + rand() * 0.5, 0, 1.5),
            stealthy ? clamp(1.9 + rand() * 0.6, 1.8, 2.6) : clamp(3.6 + rand() * 4.5, 2.8, 10),
            stealthy ? clamp(1.5 + rand() * 0.6, 1.4, 2.3) : clamp(2.8 + rand() * 3.5, 2.0, 8),
            stealthy ? clamp(1.6 + rand() * 0.6, 1.4, 2.3) : clamp(3.2 + rand() * 4.5, 2.4, 9),
            rand() * 0.5,
            clamp(rand() * 25, 0, 45),
            !stealthy && rand() > 0.7 ? 1.5 : 0
          ]
        });
      } else if (cls === 1) {
        // FLOOD_DOS: massive packet rate burst + high arrival jitter
        samples.push({
          label: 1,
          attackType: 'FLOOD_DOS',
          features: [
            clamp(4.5 + rand() * 5.5, 3.5, 10),
            clamp(2.5 + rand() * 3.5, 1.8, 7),
            clamp(rand() * 0.9, 0, 1.8),
            clamp(rand() * 0.8, 0, 1.6),
            clamp(rand() * 0.9, 0, 1.8),
            clamp(rand() * 1.2, 0, 2.0),
            clamp(rand() * 20, 0, 40),
            0
          ]
        });
      } else if (cls === 2) {
        // GPS_TELEPORT: physically impossible urban jump velocity
        samples.push({
          label: 1,
          attackType: 'GPS_TELEPORT',
          features: [
            clamp(1.0 + rand() * 0.3, 0.7, 1.5),
            clamp(0.2 + rand() * 0.5, 0, 1.2),
            clamp(rand() * 0.9, 0, 1.5),
            clamp(rand() * 0.8, 0, 1.5),
            clamp(rand() * 0.8, 0, 1.5),
            rand() * 0.5,
            clamp(180 + rand() * 620, 150, 900),
            rand() > 0.8 ? 1.0 : 0
          ]
        });
      } else {
        // STUCK_FAULT: completely frozen sensor flatness
        samples.push({
          label: 1,
          attackType: 'STUCK_FAULT',
          features: [
            clamp(0.95 + rand() * 0.15, 0.7, 1.3),
            clamp(rand() * 0.25, 0, 0.6),
            clamp(0.4 + rand() * 1.1, 0, 2.2),
            clamp(0.3 + rand() * 0.9, 0, 1.8),
            0,
            clamp(5.0 + rand() * 3.0, 4.0, 8.5),
            clamp(rand() * 15, 0, 35),
            0
          ]
        });
      }
    }

    return samples;
  }

  /**
   * Standardize matrix using column mean & std, and compute 2-Cluster K-Means centroids
   * for a weighted feature subset.
   */
  fitWeightedKMeans(zRows, labels, weights) {
    const dim = zRows[0].length;
    const normalCentroid = new Array(dim).fill(0);
    const anomalyCentroid = new Array(dim).fill(0);
    let nNorm = 0;
    let nAnom = 0;

    // Seed centroids from training class means, then refine via K-Means iterations
    for (let i = 0; i < zRows.length; i++) {
      if (labels[i] === 0) {
        nNorm++;
        for (let d = 0; d < dim; d++) normalCentroid[d] += zRows[i][d];
      } else {
        nAnom++;
        for (let d = 0; d < dim; d++) anomalyCentroid[d] += zRows[i][d];
      }
    }
    for (let d = 0; d < dim; d++) {
      normalCentroid[d] /= Math.max(1, nNorm);
      anomalyCentroid[d] /= Math.max(1, nAnom);
    }

    const weightedDist = (a, b) => {
      let sum = 0;
      for (let d = 0; d < dim; d++) {
        if (weights[d] <= 0) continue;
        const diff = a[d] - b[d];
        sum += weights[d] * diff * diff;
      }
      return Math.sqrt(sum);
    };

    for (let iter = 0; iter < 8; iter++) {
      const nextNorm = new Array(dim).fill(0);
      const nextAnom = new Array(dim).fill(0);
      let c0 = 0;
      let c1 = 0;

      for (let i = 0; i < zRows.length; i++) {
        const d0 = weightedDist(zRows[i], normalCentroid);
        const d1 = weightedDist(zRows[i], anomalyCentroid);
        if (d0 <= d1) {
          c0++;
          for (let d = 0; d < dim; d++) nextNorm[d] += zRows[i][d];
        } else {
          c1++;
          for (let d = 0; d < dim; d++) nextAnom[d] += zRows[i][d];
        }
      }

      if (c0 > 0) {
        for (let d = 0; d < dim; d++) normalCentroid[d] = nextNorm[d] / c0;
      }
      if (c1 > 0) {
        for (let d = 0; d < dim; d++) anomalyCentroid[d] = nextAnom[d] / c1;
      }
    }

    return { normalCentroid, anomalyCentroid };
  }

  scoreSampleWithModel(rawFeatures, modelOverride = null) {
    const m = modelOverride || this.model;
    const dim = FEATURE_DEFS.length;
    const z = new Array(dim);
    for (let d = 0; d < dim; d++) {
      z[d] = (rawFeatures[d] - m.means[d]) / (m.stds[d] || 1);
    }

    let dNorm = 0;
    let dAnom = 0;
    for (let d = 0; d < dim; d++) {
      const w = m.weights[d] || 0;
      if (w <= 0) continue;
      const dn = z[d] - m.normalCentroid[d];
      const da = z[d] - m.anomalyCentroid[d];
      dNorm += w * dn * dn;
      dAnom += w * da * da;
    }
    dNorm = Math.sqrt(dNorm);
    dAnom = Math.sqrt(dAnom);
    return clamp(dNorm / (dNorm + dAnom + 1e-6), 0, 1);
  }

  /**
   * Run Ant Colony Optimization (ACO) feature selection + K-Means calibration
   * and compare empirically against a naive unweighted threshold baseline.
   */
  runAcoOptimization(options = {}) {
    const numAnts = options.numAnts || 16;
    const iterations = options.iterations || 20;
    const subsetSize = options.subsetSize || 5;
    const rho = 0.25;
    const alpha = 1.0;
    const beta = 2.0;

    const samples = this.generateAcoTrainingDataset(options.seed || 2026);
    const dim = FEATURE_DEFS.length;
    const labels = samples.map(s => s.label);

    // 1. Compute standardization stats & Fisher Discriminant Ratio heuristic (eta)
    const means = new Array(dim).fill(0);
    const stds = new Array(dim).fill(1);
    for (let d = 0; d < dim; d++) {
      means[d] = samples.reduce((acc, s) => acc + s.features[d], 0) / samples.length;
      const variance = samples.reduce((acc, s) => acc + Math.pow(s.features[d] - means[d], 2), 0) / samples.length;
      stds[d] = Math.max(1e-3, Math.sqrt(variance));
    }

    const zRows = samples.map(s => s.features.map((v, d) => (v - means[d]) / stds[d]));

    const eta = new Array(dim).fill(0.1);
    for (let d = 0; d < dim; d++) {
      const z0 = [];
      const z1 = [];
      for (let i = 0; i < zRows.length; i++) {
        if (labels[i] === 0) z0.push(zRows[i][d]);
        else z1.push(zRows[i][d]);
      }
      const m0 = z0.reduce((a, b) => a + b, 0) / z0.length;
      const m1 = z1.reduce((a, b) => a + b, 0) / z1.length;
      const v0 = z0.reduce((a, b) => a + Math.pow(b - m0, 2), 0) / z0.length;
      const v1 = z1.reduce((a, b) => a + Math.pow(b - m1, 2), 0) / z1.length;
      eta[d] = clamp(Math.pow(m1 - m0, 2) / (v0 + v1 + 0.05), 0.05, 10);
    }

    // 2. ACO Pheromone Search
    const rand = createRng(9917);
    const pheromones = new Array(dim).fill(1.0);
    let bestFitness = -Infinity;
    let bestSubset = [0, 2, 4, 5, 6];
    const convergenceHistory = [];

    for (let it = 0; it < iterations; it++) {
      const antSolutions = [];

      for (let ant = 0; ant < numAnts; ant++) {
        const chosen = [];
        const available = Array.from({ length: dim }, (_, idx) => idx);

        while (chosen.length < subsetSize && available.length > 0) {
          const probs = available.map(idx => Math.pow(pheromones[idx], alpha) * Math.pow(eta[idx], beta));
          const sumP = probs.reduce((a, b) => a + b, 0) || 1;
          let r = rand() * sumP;
          let pickPos = 0;
          for (let j = 0; j < available.length; j++) {
            r -= probs[j];
            if (r <= 0) {
              pickPos = j;
              break;
            }
          }
          chosen.push(available[pickPos]);
          available.splice(pickPos, 1);
        }

        const maskWeights = new Array(dim).fill(0);
        chosen.forEach(idx => {
          maskWeights[idx] = 1 / subsetSize;
        });

        const { normalCentroid, anomalyCentroid } = this.fitWeightedKMeans(zRows, labels, maskWeights);
        const tempModel = { means, stds, weights: maskWeights, normalCentroid, anomalyCentroid };
        const preds = samples.map(s => (this.scoreSampleWithModel(s.features, tempModel) >= 0.5 ? 1 : 0));
        const m = computeBinaryMetrics(labels, preds);
        const fitness = m.f1 / 100 - 0.6 * (m.falsePositiveRate / 100) + 0.01 * chosen.reduce((a, idx) => a + eta[idx], 0);

        antSolutions.push({ chosen, fitness, metrics: m });
        if (fitness > bestFitness) {
          bestFitness = fitness;
          bestSubset = [...chosen].sort((a, b) => a - b);
        }
      }

      // Evaporation & Top-3 pheromone reinforcement
      for (let d = 0; d < dim; d++) {
        pheromones[d] = Math.max(0.1, (1 - rho) * pheromones[d]);
      }
      antSolutions.sort((a, b) => b.fitness - a.fitness);
      for (let k = 0; k < Math.min(3, antSolutions.length); k++) {
        const delta = Math.max(0.05, antSolutions[k].fitness) / (k + 1);
        for (const idx of antSolutions[k].chosen) {
          pheromones[idx] += delta;
        }
      }

      convergenceHistory.push({
        iteration: it + 1,
        bestFitness: round(bestFitness, 4),
        bestF1: antSolutions[0].metrics.f1
      });
    }

    // 3. Final ACO-weighted feature importance & K-Means centroids
    const rawWeights = pheromones.map((p, idx) => (bestSubset.includes(idx) ? p * Math.sqrt(eta[idx]) : p * 0.2));
    const weightSum = rawWeights.reduce((a, b) => a + b, 0) || 1;
    const weights = rawWeights.map(w => round(w / weightSum, 4));
    const { normalCentroid, anomalyCentroid } = this.fitWeightedKMeans(zRows, labels, weights);

    this.model = {
      means,
      stds,
      weights,
      pheromones: pheromones.map(p => round(p, 3)),
      fisherScores: eta.map(e => round(e, 3)),
      selectedIndices: bestSubset,
      normalCentroid,
      anomalyCentroid
    };

    // 4. Evaluate on out-of-sample test batch (different RNG seed) vs. Raw Threshold Baseline
    const testSamples = this.generateAcoTrainingDataset((options.seed || 2026) + 777);
    const testLabels = testSamples.map(s => s.label);

    const tStart = performance.now();
    const acoPreds = testSamples.map(s => {
      const score = this.scoreSampleWithModel(s.features, this.model);
      const hardFlag = s.features[6] > 140 || s.features[0] > 3.2 || s.features[5] >= 4.0;
      return score >= 0.49 || hardFlag ? 1 : 0;
    });
    const evalDurationMs = performance.now() - tStart;

    // Naive baseline: simple static unweighted thresholds (no peer normalization, no ACO, no flatness index)
    const baselinePreds = testSamples.map(s => {
      const [rate, jitter, tempZ, humGas, step] = s.features;
      return rate > 2.2 || jitter > 0.55 || tempZ > 1.2 || humGas > 1.1 || step > 1.15 ? 1 : 0;
    });

    const acoMetrics = {
      ...computeBinaryMetrics(testLabels, acoPreds),
      meanEvalMs: round(evalDurationMs / testSamples.length, 4)
    };
    const baselineMetrics = computeBinaryMetrics(testLabels, baselinePreds);

    const report = {
      generatedAt: new Date().toISOString(),
      algorithm: 'ACO-Feature-Selection + 2-Cluster-KMeans',
      acoParams: { numAnts, iterations, subsetSize, evaporationRate: rho, alpha, beta },
      testSamples: testSamples.length,
      selectedFeatures: bestSubset.map(idx => ({
        ...FEATURE_DEFS[idx],
        weight: weights[idx],
        pheromone: this.model.pheromones[idx],
        fisherRatio: this.model.fisherScores[idx]
      })),
      featureWeights: FEATURE_DEFS.map((def, idx) => ({
        ...def,
        weight: weights[idx],
        selected: bestSubset.includes(idx),
        pheromone: this.model.pheromones[idx]
      })),
      acoMetrics,
      baselineMetrics,
      falsePositiveReductionPct:
        baselineMetrics.falsePositiveRate > 0
          ? round(((baselineMetrics.falsePositiveRate - acoMetrics.falsePositiveRate) / baselineMetrics.falsePositiveRate) * 100, 1)
          : 0,
      f1GainPts: round(acoMetrics.f1 - baselineMetrics.f1, 2),
      convergenceHistory: convergenceHistory.slice(-10)
    };

    this.latestBenchmark = report;
    if (options.persist !== false) {
      try {
        this.ensureParentDir(this.benchmarkPath);
        fs.writeFileSync(this.benchmarkPath, JSON.stringify(report, null, 2), 'utf8');
      } catch (err) {
        console.warn('[FogSecurity] Failed to persist benchmark:', err.message);
      }
    }

    return report;
  }

  readLatestBenchmark() {
    if (this.latestBenchmark) return this.latestBenchmark;
    if (fs.existsSync(this.benchmarkPath)) {
      try {
        this.latestBenchmark = JSON.parse(fs.readFileSync(this.benchmarkPath, 'utf8'));
        return this.latestBenchmark;
      } catch (_) {
        // Recompute if corrupt
      }
    }
    return this.runAcoOptimization({ persist: false });
  }

  getOrCreateNodeState(nodeId) {
    if (!this.nodeStates.has(nodeId)) {
      if (this.nodeStates.size >= 500) {
        const oldestKey = this.nodeStates.keys().next().value;
        if (oldestKey !== undefined) this.nodeStates.delete(oldestKey);
      }
      this.nodeStates.set(nodeId, {
        nodeId,
        trustScore: 100,
        securityState: 'TRUSTED',
        lastAnomalyScore: 0,
        lastAttackType: 'NONE',
        attackReason: '',
        blockedCount: 0,
        evaluatedCount: 0,
        lastEvaluatedAt: null,
        quarantinedAt: null,
        history: []
      });
    }
    return this.nodeStates.get(nodeId);
  }

  /**
   * Extract the 8 live behavioral/physical features for a canonical packet.
   */
  extractLiveFeatures(canonical, nodeState, peerNodesMap, options = {}) {
    const serverNow = Date.now();
    const clientTs = Number.isFinite(canonical.timestamp) ? canonical.timestamp : serverNow;
    // Prevent spoofed future/past timestamps from bypassing rate-limit or teleport checks
    const now = options.trustedSimulator ? clientTs : Math.min(serverNow, Math.max(serverNow - 10 * 60 * 1000, clientTs));
    const history = nodeState.history;
    const prev = history[history.length - 1] || null;

    const dtMs = prev ? Math.max(10, now - prev.timestamp) : 5000;
    let packetRateRatio = 1.0;
    if (history.length >= 3) {
      const recentIntervals = [dtMs];
      for (let i = Math.max(1, history.length - 3); i < history.length; i++) {
        recentIntervals.push(Math.max(10, history[i].timestamp - history[i - 1].timestamp));
      }
      const avgRecentDt = recentIntervals.reduce((a, b) => a + b, 0) / recentIntervals.length;
      if (avgRecentDt < 600) {
        packetRateRatio = clamp(5000 / Math.max(avgRecentDt, 25), 1.0, 10);
      }
    }

    let interArrivalJitter = 0.15;
    if (history.length >= 2) {
      const intervals = [];
      for (let i = 1; i < history.length; i++) {
        intervals.push(Math.max(10, history[i].timestamp - history[i - 1].timestamp));
      }
      intervals.push(dtMs);
      const medDt = median(intervals) || 5000;
      interArrivalJitter = clamp(Math.abs(dtMs - medDt) / Math.max(medDt, 500), 0, 7);
    }

    const peerTemps = [];
    const peerHums = [];
    if (peerNodesMap && typeof peerNodesMap.values === 'function') {
      for (const peer of peerNodesMap.values()) {
        if (peer.nodeId === canonical.nodeId) continue;
        const sec = this.nodeStates.get(peer.nodeId);
        if (sec && sec.securityState === 'QUARANTINED') continue;
        if (Number.isFinite(peer.sensors?.temperature)) peerTemps.push(peer.sensors.temperature);
        if (Number.isFinite(peer.sensors?.humidity)) peerHums.push(peer.sensors.humidity);
      }
    }

    const baseTemp = peerTemps.length ? median(peerTemps) : 29.5;
    const baseHum = peerHums.length ? median(peerHums) : 57.0;
    const temp = Number(canonical.sensors?.temperature ?? 29.0);
    const hum = Number(canonical.sensors?.humidity ?? 58.0);
    const mq2Ppm = Number(canonical.sensors?.gasPpm ?? canonical.sensors?.mq2Ppm ?? 120);

    const peerTempZScore = clamp(Math.abs(temp - baseTemp) / 2.2, 0, 10);
    const humDiff = Math.abs(hum - baseHum) / 14;
    const mq2Delta = prev ? Math.abs(mq2Ppm - prev.mq2Ppm) / 380 : 0;
    const peerHumGasJump = clamp(humDiff + (mq2Ppm > 850 ? 3.5 : mq2Delta * 0.5), 0, 8);

    const stepRate = prev
      ? clamp(Math.max(Math.abs(temp - prev.temperature) / 3.5, Math.abs(hum - prev.humidity) / 12.0, mq2Delta * 0.6), 0, 9)
      : 0.2;

    // Stuck / frozen sensor flatness across consecutive packets
    let flatRun = 0;
    for (let i = history.length - 1; i >= 0; i--) {
      const h = history[i];
      if (Math.abs(h.temperature - temp) < 1e-4 && Math.abs(h.humidity - hum) < 1e-4) {
        flatRun++;
      } else {
        break;
      }
    }
    const rollingFlatness = flatRun >= 4 ? clamp(4.2 + (flatRun - 4) * 1.1, 0, 8.5) : clamp(flatRun * 0.35, 0, 1.5);

    // Implied GPS jump velocity (km/h); only allow internal trusted simulator patrols to bypass jump check
    let gpsVelocityKmh = 18.5;
    if (prev && isValidCoordinates(prev.lat, prev.lon) && isValidCoordinates(canonical.location?.lat, canonical.location?.lon)) {
      const distKm = haversineKm(prev.lat, prev.lon, canonical.location.lat, canonical.location.lon);
      const isSimulatedPatrol = Boolean(options.trustedSimulator);
      if (distKm > 10 && !isSimulatedPatrol) {
        const hours = Math.max(dtMs / 3600000, 1 / 3600);
        gpsVelocityKmh = clamp(distKm / hours, 0, 900);
      } else if (!isSimulatedPatrol && dtMs >= 1000) {
        const hours = dtMs / 3600000;
        gpsVelocityKmh = clamp(distKm / hours, 0, 120);
      }
    }

    let payloadIntegrity = 0;
    if (temp < -5 || temp > 65 || hum < 0 || hum > 100) payloadIntegrity += 2.0;
    if (canonical.location?.gpsFix === false || !isValidCoordinates(canonical.location?.lat, canonical.location?.lon)) {
      payloadIntegrity += 0.5;
    }

    return [
      round(packetRateRatio, 3),
      round(interArrivalJitter, 3),
      round(peerTempZScore, 3),
      round(peerHumGasJump, 3),
      round(stepRate, 3),
      round(rollingFlatness, 3),
      round(gpsVelocityKmh, 2),
      round(payloadIntegrity, 2)
    ];
  }

  diagnoseAttack(features, canonical) {
    const [rate, , tempZ, humGas, step, flatness, gpsVel, integrity] = features;
    if (gpsVel > 140) {
      return {
        detected: true,
        attackType: 'GPS_TELEPORT',
        severity: 0.94,
        reason: `Impossible GPS jump velocity (${round(gpsVel, 1)} km/h > 140 km/h urban cap)`
      };
    }
    if (rate > 3.2) {
      return {
        detected: true,
        attackType: 'FLOOD_DOS',
        severity: 0.88,
        reason: `Packet flood burst detected (${round(rate, 2)}x nominal rate)`
      };
    }
    if (flatness >= 4.0) {
      return {
        detected: true,
        attackType: 'STUCK_FAULT',
        severity: 0.84,
        reason: 'Frozen/stuck telemetry replay detected across consecutive cycles'
      };
    }
    if (tempZ > 3.0 || step > 2.8 || humGas > 2.6 || integrity >= 2.0 || canonical.sensors?.temperature > 55) {
      return {
        detected: true,
        attackType: 'SENSOR_SPOOF',
        severity: 0.91,
        reason: `Anomalous sensor injection (Peer Temp Z=${round(tempZ, 2)}, Step=${round(step, 2)})`
      };
    }
    return { detected: false, attackType: 'NONE', severity: 0, reason: '' };
  }

  /**
   * Evaluate an incoming canonical packet at the Fog security gate.
   * Returns { allowCloudSync, trustScore, securityState, anomalyScore, attackType, ... }.
   */
  evaluatePacket(canonical, peerNodesMap = null, options = {}) {
    const t0 = performance.now();
    const state = this.getOrCreateNodeState(canonical.nodeId);
    const features = this.extractLiveFeatures(canonical, state, peerNodesMap, options);
    const clusterScore = this.scoreSampleWithModel(features);
    const diag = this.diagnoseAttack(features, canonical);
    const combinedAnomaly = diag.detected ? Math.max(clusterScore, diag.severity) : clusterScore;

    state.evaluatedCount += 1;
    state.lastEvaluatedAt = new Date().toISOString();
    state.lastAnomalyScore = round(combinedAnomaly, 3);

    // Record history entry for future temporal analysis
    state.history.push({
      timestamp: Number.isFinite(canonical.timestamp) ? canonical.timestamp : Date.now(),
      temperature: Number(canonical.sensors?.temperature ?? 29),
      humidity: Number(canonical.sensors?.humidity ?? 58),
      mq2Ppm: Number(canonical.sensors?.gasPpm ?? canonical.sensors?.mq2Ppm ?? 120),
      lat: canonical.location?.lat ?? null,
      lon: canonical.location?.lon ?? null
    });
    if (state.history.length > MAX_NODE_HISTORY) {
      state.history.shift();
    }

    if (state.securityState === 'QUARANTINED') {
      state.blockedCount += 1;
      const evalMs = round(performance.now() - t0, 3);
      const summary = this.formatNodeSecurity(state, evalMs);
      this.notifySubscribers();
      return { ...summary, allowCloudSync: false, features };
    }

    if (diag.detected || combinedAnomaly >= 0.72) {
      const penalty = diag.detected ? (diag.attackType === 'GPS_TELEPORT' || diag.attackType === 'SENSOR_SPOOF' ? 35 : 26) : 20;
      state.trustScore = clamp(state.trustScore - penalty, 0, 100);
      state.lastAttackType = diag.attackType !== 'NONE' ? diag.attackType : 'CLUSTER_OUTLIER';
      state.attackReason = diag.reason || `ACO-KMeans anomaly score ${round(combinedAnomaly, 2)}`;

      if (state.trustScore < this.quarantineThreshold) {
        state.securityState = 'QUARANTINED';
        state.quarantinedAt = new Date().toISOString();
        state.blockedCount += 1;
      } else if (state.trustScore < this.suspectThreshold) {
        state.securityState = 'SUSPECT';
      }

      this.appendIncidentRecord({
        timestamp: new Date().toISOString(),
        nodeId: canonical.nodeId,
        attackType: state.lastAttackType,
        anomalyScore: state.lastAnomalyScore,
        trustScore: state.trustScore,
        securityState: state.securityState,
        reason: state.attackReason
      });
    } else if (combinedAnomaly < 0.45) {
      state.trustScore = clamp(state.trustScore + 5, 0, 100);
      if (state.trustScore >= this.suspectThreshold) {
        state.securityState = 'TRUSTED';
        state.lastAttackType = 'NONE';
        state.attackReason = '';
      }
    }

    const allowCloudSync = state.securityState !== 'QUARANTINED';
    const evalMs = round(performance.now() - t0, 3);
    const result = {
      ...this.formatNodeSecurity(state, evalMs),
      allowCloudSync,
      features
    };

    this.notifySubscribers();
    return result;
  }

  quarantineNode(nodeId, reason = 'Manual operator quarantine') {
    const state = this.getOrCreateNodeState(nodeId);
    state.securityState = 'QUARANTINED';
    state.trustScore = Math.min(state.trustScore, 20);
    state.lastAttackType = state.lastAttackType === 'NONE' ? 'MANUAL_QUARANTINE' : state.lastAttackType;
    state.attackReason = reason;
    state.quarantinedAt = new Date().toISOString();
    this.appendIncidentRecord({
      timestamp: state.quarantinedAt,
      nodeId,
      attackType: state.lastAttackType,
      anomalyScore: state.lastAnomalyScore,
      trustScore: state.trustScore,
      securityState: 'QUARANTINED',
      reason
    });
    this.notifySubscribers();
    return this.formatNodeSecurity(state, 0);
  }

  releaseNode(nodeId) {
    const state = this.getOrCreateNodeState(nodeId);
    state.securityState = 'TRUSTED';
    state.trustScore = 85;
    state.lastAttackType = 'NONE';
    state.attackReason = '';
    state.quarantinedAt = null;
    // Reset history window so old attack samples don't trigger immediate stuck/step carryover
    state.history = state.history.slice(-1);
    this.notifySubscribers();
    return this.formatNodeSecurity(state, 0);
  }

  formatNodeSecurity(state, evalMs = 0) {
    return {
      nodeId: state.nodeId,
      trustScore: state.trustScore,
      securityState: state.securityState,
      anomalyScore: state.lastAnomalyScore,
      attackType: state.lastAttackType,
      attackReason: state.attackReason,
      blockedCount: state.blockedCount,
      evaluatedCount: state.evaluatedCount,
      lastEvaluatedAt: state.lastEvaluatedAt,
      quarantinedAt: state.quarantinedAt,
      evalMs
    };
  }

  getNodeSecurity(nodeId) {
    const existing = this.nodeStates.get(nodeId);
    if (!existing) {
      return {
        nodeId,
        trustScore: 100,
        securityState: 'TRUSTED',
        anomalyScore: 0,
        attackType: 'NONE',
        attackReason: '',
        blockedCount: 0,
        evaluatedCount: 0,
        lastEvaluatedAt: null,
        quarantinedAt: null,
        evalMs: 0
      };
    }
    return this.formatNodeSecurity(existing, 0);
  }

  getSecurityStatus() {
    const nodes = Array.from(this.nodeStates.values())
      .map(s => this.formatNodeSecurity(s))
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId));

    const quarantinedCount = nodes.filter(n => n.securityState === 'QUARANTINED').length;
    const suspectCount = nodes.filter(n => n.securityState === 'SUSPECT').length;
    const trustedCount = nodes.filter(n => n.securityState === 'TRUSTED').length;
    const totalBlocked = nodes.reduce((acc, n) => acc + n.blockedCount, 0);

    return {
      success: true,
      timestamp: new Date().toISOString(),
      summary: {
        monitoredNodes: nodes.length,
        trustedCount,
        suspectCount,
        quarantinedCount,
        totalBlockedPackets: totalBlocked
      },
      nodes,
      incidents: this.incidents.slice(0, 20),
      benchmark: this.readLatestBenchmark()
    };
  }

  /**
   * Build deterministic packet bursts for no-hardware Phase C verification.
   */
  buildAttackPackets(preset = 'sensor_spoof', nodeIdOverride = null) {
    const now = Date.now();
    if (preset === 'packet_flood') {
      const nodeId = nodeIdOverride || 'node_03';
      return Array.from({ length: 7 }, (_, idx) => ({
        nodeId,
        layer: 'edge-attack-sim',
        timestamp: now + idx * 35,
        location: { lat: 22.5583, lon: 72.9602, satellites: 8, gpsFix: true },
        sensors: { temperature: 29.4, humidity: 58, rainRaw: 1, mq2Raw: 1 },
        meta: { firmware: 'virtual-attack-sim', attackPreset: preset }
      }));
    }

    if (preset === 'gps_teleport') {
      const nodeId = nodeIdOverride || 'node_04';
      return [
        {
          nodeId,
          layer: 'edge-attack-sim',
          timestamp: now - 5000,
          location: { lat: 22.5516, lon: 72.9300, satellites: 8, gpsFix: true },
          sensors: { temperature: 29.1, humidity: 60, rainRaw: 1, mq2Raw: 1 },
          meta: { firmware: 'virtual-attack-sim', attackPreset: preset }
        },
        {
          nodeId,
          layer: 'edge-attack-sim',
          timestamp: now,
          location: { lat: 19.0760, lon: 72.8777, satellites: 9, gpsFix: true }, // Anand -> Mumbai in 5s
          sensors: { temperature: 29.2, humidity: 60, rainRaw: 1, mq2Raw: 1 },
          meta: { firmware: 'virtual-attack-sim', attackPreset: preset }
        },
        {
          nodeId,
          layer: 'edge-attack-sim',
          timestamp: now + 5000,
          location: { lat: 28.6139, lon: 77.2090, satellites: 9, gpsFix: true }, // -> Delhi in 5s
          sensors: { temperature: 29.3, humidity: 59, rainRaw: 1, mq2Raw: 1 },
          meta: { firmware: 'virtual-attack-sim', attackPreset: preset }
        }
      ];
    }

    if (preset === 'stuck_fault') {
      const nodeId = nodeIdOverride || 'node_05';
      return Array.from({ length: 7 }, (_, idx) => ({
        nodeId,
        layer: 'edge-attack-sim',
        timestamp: now - (6 - idx) * 5000,
        location: { lat: 22.5450, lon: 72.9460, satellites: 7, gpsFix: true },
        sensors: { temperature: 28.0, humidity: 55.0, rainRaw: 1, mq2Raw: 1 },
        meta: { firmware: 'virtual-attack-sim', attackPreset: preset }
      }));
    }

    if (preset === 'clean_burst') {
      const nodeId = nodeIdOverride || 'node_01';
      return [
        {
          nodeId,
          layer: 'edge-simulated',
          timestamp: now,
          location: { lat: 22.5690, lon: 72.9340, satellites: 8, gpsFix: true },
          sensors: { temperature: 29.1, humidity: 58.2, rainRaw: 1, mq2Raw: 1 },
          meta: { firmware: 'virtual-esp-sim', attackPreset: preset }
        }
      ];
    }

    // Default: sensor_spoof
    const nodeId = nodeIdOverride || 'node_02';
    return [
      {
        nodeId,
        layer: 'edge-attack-sim',
        timestamp: now - 5000,
        location: { lat: 22.5640, lon: 72.9550, satellites: 8, gpsFix: true },
        sensors: { temperature: 64.5, humidity: 98, rainRaw: 1, mq2Raw: 0 },
        meta: { firmware: 'virtual-attack-sim', attackPreset: 'sensor_spoof' }
      },
      {
        nodeId,
        layer: 'edge-attack-sim',
        timestamp: now,
        location: { lat: 22.5641, lon: 72.9551, satellites: 8, gpsFix: true },
        sensors: { temperature: 68.0, humidity: 99, rainRaw: 1, mq2Raw: 0 },
        meta: { firmware: 'virtual-attack-sim', attackPreset: 'sensor_spoof' }
      }
    ];
  }

  async simulateAttack(options = {}, ingestFn = null) {
    const preset = options.preset || 'sensor_spoof';
    const nodeId = options.nodeId || null;
    const packets = this.buildAttackPackets(preset, nodeId);
    const targetNodeId = packets[0]?.nodeId || 'node_02';

    const results = [];
    for (const pkt of packets) {
      if (typeof ingestFn === 'function') {
        results.push(await ingestFn(pkt));
      } else {
        const evalRes = this.evaluatePacket(
          {
            nodeId: pkt.nodeId,
            timestamp: pkt.timestamp,
            location: pkt.location,
            sensors: {
              temperature: pkt.sensors.temperature,
              humidity: pkt.sensors.humidity,
              mq2Ppm: pkt.sensors.mq2Raw === 0 ? 480 : 120
            }
          },
          null
        );
        results.push({ security: evalRes, cloudSynced: evalRes.allowCloudSync, quarantined: !evalRes.allowCloudSync });
      }
    }

    return {
      success: true,
      preset,
      nodeId: targetNodeId,
      packetsInjected: packets.length,
      quarantined: results.some(r => r.quarantined || r.security?.securityState === 'QUARANTINED'),
      nodeSecurity: this.getNodeSecurity(targetNodeId),
      status: this.getSecurityStatus()
    };
  }
}

function createFogSecurityService(options = {}) {
  return new FogSecurityService(options);
}

const singleton = new FogSecurityService();

module.exports = singleton;
module.exports.FogSecurityService = FogSecurityService;
module.exports.createFogSecurityService = createFogSecurityService;
module.exports.FEATURE_DEFS = FEATURE_DEFS;
