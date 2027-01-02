/**
 * Local Fog Gateway Service (Phase A)
 *
 * Responsibilities:
 *  1. Normalizes incoming Edge packets into the canonical telemetry schema.
 *  2. Maintains an in-memory Live Node Registry (coordinates, GPS trails, online/stale status).
 *  3. Implements Store-and-Forward buffering (data/fog_queue.jsonl) when Firebase Cloud is offline,
 *     flushing queued records in FIFO order upon Cloud reconnection.
 *  4. Provides no-hardware ESP+GPS node simulation presets for end-to-end verification.
 */

const fs = require('fs');
const path = require('path');
const { isValidCoordinates, normalizeTelemetryPacket, toLegacySmartcityTree } = require('./telemetry-schema');
const defaultSecurityService = require('./fog-security-service');
const { createFogSecurityService } = defaultSecurityService;

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_QUEUE_PATH = path.join(ROOT_DIR, 'data', 'fog_queue.jsonl');
const MAX_QUEUE_RECORDS = 5000;
const MAX_TRAIL_POINTS = 50;
const STALE_THRESHOLD_MS = 30 * 1000;

const ANAND_PATROL_WAYPOINTS = [
  { name: 'NDDB Campus', lat: 22.5690, lon: 72.9340, temp: 28.9, hum: 59, rainRaw: 1, mq2Raw: 1 },
  { name: 'Anand Railway Junction', lat: 22.5640, lon: 72.9550, temp: 29.6, hum: 56, rainRaw: 1, mq2Raw: 1 },
  { name: 'Amul Dairy Road', lat: 22.5583, lon: 72.9602, temp: 29.2, hum: 57, rainRaw: 1, mq2Raw: 1 },
  { name: 'Borsad Chokdi Junction', lat: 22.5450, lon: 72.9460, temp: 30.1, hum: 54, rainRaw: 0, mq2Raw: 1 },
  { name: 'Vallabh Vidyanagar', lat: 22.5516, lon: 72.9300, temp: 28.7, hum: 62, rainRaw: 1, mq2Raw: 1 }
];

class FogGatewayService {
  constructor(options = {}) {
    this.queuePath = options.queuePath || DEFAULT_QUEUE_PATH;
    this.db = options.db || null;
    this.cloudSyncFn = typeof options.cloudSyncFn === 'function' ? options.cloudSyncFn : null;
    this.securityService =
      options.securityService !== undefined
        ? options.securityService
        : options.useDefaultSecurity
          ? defaultSecurityService
          : createFogSecurityService();
    this.liveNodes = new Map();
    this.patrolIndex = 0;
    this.cloudSyncedCount = 0;
    this.blockedCloudCount = 0;
  }

  setFirebaseDb(db) {
    this.db = db || null;
  }

  setDatabase(db) {
    this.setFirebaseDb(db);
  }

  ensureQueueDir() {
    const dir = path.dirname(this.queuePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  getQueueDepth() {
    if (!fs.existsSync(this.queuePath)) return 0;
    try {
      const content = fs.readFileSync(this.queuePath, 'utf8').trim();
      return content ? content.split(/\r?\n/).filter(Boolean).length : 0;
    } catch (_) {
      return 0;
    }
  }

  enqueueOfflinePacket(canonical) {
    try {
      this.ensureQueueDir();
      let lines = [];
      if (fs.existsSync(this.queuePath)) {
        lines = fs.readFileSync(this.queuePath, 'utf8').split(/\r?\n/).filter(Boolean);
      }
      lines.push(JSON.stringify(canonical));
      if (lines.length > MAX_QUEUE_RECORDS) {
        lines = lines.slice(-MAX_QUEUE_RECORDS);
      }
      fs.writeFileSync(this.queuePath, lines.join('\n') + '\n', 'utf8');
      return true;
    } catch (err) {
      console.warn('[FogGateway] Queue write error:', err.message);
      return false;
    }
  }

  async syncPacketToCloud(canonical, dbOverride = null) {
    if (this.cloudSyncFn) {
      try {
        const ok = await this.cloudSyncFn(canonical);
        if (ok === false) {
          return { synced: false, reason: 'cloudSyncFn returned false' };
        }
        this.cloudSyncedCount += 1;
        return { synced: true };
      } catch (err) {
        return { synced: false, reason: err.message };
      }
    }

    const targetDb = dbOverride || this.db;
    if (!targetDb) {
      return { synced: false, reason: 'no-cloud-db' };
    }

    try {
      await targetDb.ref(`nodes/${canonical.nodeId}`).set(canonical);
      if (canonical.nodeId === 'node_01') {
        await targetDb.ref('smartcity').update(toLegacySmartcityTree(canonical));
      }
      this.cloudSyncedCount += 1;
      return { synced: true };
    } catch (err) {
      return { synced: false, reason: err.message };
    }
  }

  /**
   * Flush buffered offline packets in FIFO order when Cloud sync is available.
   */
  async flushQueue(dbOverride = null) {
    // Serialize concurrent flush calls so newly enqueued packets are never overwritten
    if (this._flushPromise) {
      return this._flushPromise;
    }
    this._flushPromise = this._doFlushQueue(dbOverride).finally(() => {
      this._flushPromise = null;
    });
    return this._flushPromise;
  }

  async _doFlushQueue(dbOverride = null) {
    if (!fs.existsSync(this.queuePath)) {
      return { success: true, flushedCount: 0, remainingCount: 0 };
    }

    if (!this.cloudSyncFn && !(dbOverride || this.db)) {
      const rem = this.getQueueDepth();
      return { success: false, flushedCount: 0, remainingCount: rem };
    }

    const lines = fs.readFileSync(this.queuePath, 'utf8').split(/\r?\n/).filter(Boolean);
    if (lines.length === 0) {
      return { success: true, flushedCount: 0, remainingCount: 0 };
    }

    let flushedCount = 0;
    const remaining = [];

    for (let i = 0; i < lines.length; i++) {
      let parsed = null;
      try {
        parsed = JSON.parse(lines[i]);
      } catch (_) {
        continue;
      }
      if (!parsed || typeof parsed !== 'object' || !parsed.nodeId) {
        continue;
      }

      if (this.securityService && this.securityService.getNodeSecurity(parsed.nodeId).securityState === 'QUARANTINED') {
        this.blockedCloudCount += 1;
        continue;
      }

      const res = await this.syncPacketToCloud(parsed, dbOverride);
      if (res.synced) {
        flushedCount += 1;
      } else {
        remaining.push(...lines.slice(i));
        break;
      }
    }

    // Re-read any lines appended while async Cloud sync was in flight
    try {
      const latestLines = fs.existsSync(this.queuePath)
        ? fs.readFileSync(this.queuePath, 'utf8').split(/\r?\n/).filter(Boolean)
        : [];
      const appendedDuringFlush = latestLines.slice(lines.length);
      const merged = [...remaining, ...appendedDuringFlush];
      if (merged.length === 0) {
        fs.writeFileSync(this.queuePath, '', 'utf8');
      } else {
        fs.writeFileSync(this.queuePath, merged.join('\n') + '\n', 'utf8');
      }
      return {
        success: merged.length === 0,
        flushedCount,
        remainingCount: merged.length
      };
    } catch (_) {
      return {
        success: remaining.length === 0,
        flushedCount,
        remainingCount: remaining.length
      };
    }
  }

  /**
   * Ingest a raw packet at the Fog layer, update live node registry, and sync/queue to Cloud.
   */
  async ingestPacket(rawPacket, options = {}) {
    const receivedAt = Date.now();
    const canonical = normalizeTelemetryPacket(rawPacket, options.defaults);
    const fogLatencyMs = Math.max(0, receivedAt - canonical.timestamp);

    // Phase C: AI Security & Trust evaluation at Fog tier BEFORE Cloud sync
    const securityReport =
      this.securityService && !options.bypassSecurity
        ? this.securityService.evaluatePacket(canonical, this.liveNodes, { trustedSimulator: Boolean(options.trustedSimulator) })
        : null;
    const isQuarantined = Boolean(securityReport && !securityReport.allowCloudSync);

    const existing = this.liveNodes.get(canonical.nodeId);
    const trail = existing ? [...existing.trail] : [];

    // Keep valid Anand coordinates on map; prevent GPS_TELEPORT jump from stretching trail off-continent
    const allowTrailUpdate = !isQuarantined || securityReport?.attackType !== 'GPS_TELEPORT';
    if (allowTrailUpdate && isValidCoordinates(canonical.location.lat, canonical.location.lon)) {
      const lastPt = trail[trail.length - 1];
      const nextPt = {
        lat: canonical.location.lat,
        lon: canonical.location.lon,
        timestamp: receivedAt
      };
      if (!lastPt || Math.abs(lastPt.lon - nextPt.lon) > 1e-6 || Math.abs(lastPt.lat - nextPt.lat) > 1e-6) {
        trail.push(nextPt);
        if (trail.length > MAX_TRAIL_POINTS) {
          trail.shift();
        }
      }
    }

    const effectiveLocation =
      isQuarantined && securityReport?.attackType === 'GPS_TELEPORT' && existing?.location
        ? existing.location
        : canonical.location;

    const nodeRecord = {
      ...canonical,
      location: effectiveLocation,
      lastSeenMs: receivedAt,
      packetCount: (existing?.packetCount || 0) + 1,
      fogLatencyMs: Math.min(fogLatencyMs, 5000),
      trail
    };
    if (!this.liveNodes.has(canonical.nodeId) && this.liveNodes.size >= 500) {
      const oldestKey = this.liveNodes.keys().next().value;
      if (oldestKey !== undefined) this.liveNodes.delete(oldestKey);
    }
    this.liveNodes.set(canonical.nodeId, nodeRecord);

    if (isQuarantined) {
      this.blockedCloudCount += 1;
      const formatted = this.formatNodeSummary(nodeRecord);
      return {
        success: true,
        packet: formatted,
        node: formatted,
        cloudSynced: false,
        queued: false,
        quarantined: true,
        security: securityReport,
        queueDepth: this.getQueueDepth()
      };
    }

    const skipCloud = Boolean(options.forceQueue || options.simulateCloudOffline);
    let syncResult = { synced: false, reason: 'forced-queue' };

    if (!skipCloud) {
      syncResult = await this.syncPacketToCloud(canonical, options.dbOverride);
      if (syncResult.synced && this.getQueueDepth() > 0) {
        await this.flushQueue(options.dbOverride);
      }
    }

    let queued = false;
    if (!syncResult.synced) {
      queued = this.enqueueOfflinePacket(canonical);
    }

    const formatted = this.formatNodeSummary(nodeRecord);
    return {
      success: true,
      packet: formatted,
      node: formatted,
      cloudSynced: syncResult.synced,
      queued,
      quarantined: false,
      security: securityReport,
      queueDepth: this.getQueueDepth()
    };
  }

  formatNodeSummary(record) {
    const ageMs = Date.now() - record.lastSeenMs;
    const sec = this.securityService ? this.securityService.getNodeSecurity(record.nodeId) : null;
    const securityState = sec ? sec.securityState : 'TRUSTED';

    let status = record.sensors.gasAlert
      ? 'alert'
      : (ageMs > STALE_THRESHOLD_MS ? 'stale' : 'online');
    if (securityState === 'QUARANTINED') {
      status = 'quarantined';
    } else if (securityState === 'SUSPECT' && !record.sensors.gasAlert) {
      status = 'suspect';
    }

    return {
      nodeId: record.nodeId,
      layer: record.layer,
      status,
      trustScore: sec ? sec.trustScore : 100,
      securityState,
      anomalyScore: sec ? sec.anomalyScore : 0,
      attackType: sec ? sec.attackType : 'NONE',
      attackReason: sec ? sec.attackReason : '',
      blockedCount: sec ? sec.blockedCount : 0,
      lastSeen: new Date(record.lastSeenMs).toISOString(),
      ageSeconds: Math.round(ageMs / 1000),
      packetCount: record.packetCount,
      fogLatencyMs: record.fogLatencyMs,
      location: record.location,
      sensors: record.sensors,
      meta: record.meta,
      trail: record.trail
    };
  }

  getLiveNodes() {
    const nodes = Array.from(this.liveNodes.values())
      .map(r => this.formatNodeSummary(r))
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId));
    const onlineCount = nodes.filter(n => n.status !== 'stale' && n.status !== 'quarantined').length;
    const quarantinedCount = nodes.filter(n => n.securityState === 'QUARANTINED').length;

    return {
      nodes,
      count: nodes.length,
      onlineCount,
      quarantinedCount,
      blockedCloudCount: this.blockedCloudCount,
      fogQueueDepth: this.getQueueDepth(),
      queueDepth: this.getQueueDepth(),
      cloudSyncedCount: this.cloudSyncedCount
    };
  }

  getLiveNodesSummary() {
    return this.getLiveNodes();
  }

  /**
   * No-hardware simulator supporting both:
   *   simulateNode({ preset, nodeId, ... }) AND simulateNode('anand_patrol', custom)
   */
  async simulateNode(presetOrBody = 'anand_patrol', maybeCustom = {}) {
    let preset = 'anand_patrol';
    let customPayload = {};

    if (typeof presetOrBody === 'string') {
      preset = presetOrBody;
      customPayload = maybeCustom || {};
    } else if (presetOrBody && typeof presetOrBody === 'object') {
      preset = presetOrBody.preset || 'anand_patrol';
      customPayload = presetOrBody;
    }

    let raw;
    let ingestOptions = {};

    if (preset === 'gas_alert') {
      raw = {
        nodeId: customPayload.nodeId || 'node_01',
        layer: 'edge-simulated',
        timestamp: Date.now(),
        location: {
          lat: customPayload.lat ?? 22.5640,
          lon: customPayload.lon ?? 72.9550,
          satellites: 8,
          gpsFix: true
        },
        sensors: {
          temperature: customPayload.temperature ?? 31.2,
          humidity: customPayload.humidity ?? 52,
          rainRaw: 1,
          mq2Raw: 0
        },
        meta: { firmware: 'virtual-esp-sim', ingestPath: 'fog-simulator' }
      };
    } else if (preset === 'offline_queue') {
      const wp = ANAND_PATROL_WAYPOINTS[this.patrolIndex % ANAND_PATROL_WAYPOINTS.length];
      this.patrolIndex += 1;
      raw = {
        nodeId: customPayload.nodeId || 'node_01',
        layer: 'edge-simulated',
        timestamp: Date.now(),
        location: { lat: wp.lat, lon: wp.lon, satellites: 7, gpsFix: true },
        sensors: { temperature: wp.temp, humidity: wp.hum, rainRaw: wp.rainRaw, mq2Raw: wp.mq2Raw },
        meta: { firmware: 'virtual-esp-sim', landmark: wp.name, ingestPath: 'fog-offline-test' }
      };
      ingestOptions = { forceQueue: true };
    } else if (customPayload && (customPayload.lat !== undefined || customPayload.temperature !== undefined || customPayload.mq2Raw !== undefined)) {
      raw = {
        nodeId: customPayload.nodeId || 'node_01',
        layer: 'edge-simulated',
        timestamp: Date.now(),
        location: {
          lat: customPayload.lat ?? 22.5645,
          lon: customPayload.lon ?? 72.9289,
          satellites: customPayload.satellites ?? 8,
          gpsFix: true
        },
        sensors: {
          temperature: customPayload.temperature ?? 28.5,
          humidity: customPayload.humidity ?? 60,
          rainRaw: customPayload.rainRaw ?? 1,
          mq2Raw: customPayload.mq2Raw ?? 1
        },
        meta: { firmware: 'virtual-esp-sim', ingestPath: 'fog-simulator' }
      };
    } else {
      const wp = ANAND_PATROL_WAYPOINTS[this.patrolIndex % ANAND_PATROL_WAYPOINTS.length];
      this.patrolIndex += 1;
      raw = {
        nodeId: customPayload.nodeId || 'node_01',
        layer: 'edge-simulated',
        timestamp: Date.now(),
        location: { lat: wp.lat, lon: wp.lon, satellites: 8, speedKmh: 18.5, gpsFix: true },
        sensors: {
          temperature: wp.temp,
          humidity: wp.hum,
          rainRaw: wp.rainRaw,
          mq2Raw: wp.mq2Raw
        },
        meta: { firmware: 'virtual-esp-sim', landmark: wp.name, ingestPath: 'fog-simulator' }
      };
    }

    return await this.ingestPacket(raw, { ...ingestOptions, trustedSimulator: true });
  }

  async simulateAttack(options = {}) {
    if (!this.securityService) {
      throw new Error('Fog security service is disabled on this gateway instance');
    }
    return await this.securityService.simulateAttack(options, (pkt) => this.ingestPacket(pkt));
  }
}

function createFogGatewayService(options = {}) {
  return new FogGatewayService(options);
}

const singleton = new FogGatewayService({ useDefaultSecurity: true });

module.exports = singleton;
module.exports.FogGatewayService = FogGatewayService;
module.exports.createFogGatewayService = createFogGatewayService;
module.exports.ANAND_PATROL_WAYPOINTS = ANAND_PATROL_WAYPOINTS;
