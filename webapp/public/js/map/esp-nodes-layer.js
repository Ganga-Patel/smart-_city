/**
 * Smart City Live ESP IoT + GPS Nodes MapLibre Layer (Phase A)
 *
 * Renders:
 *  1. GeoJSON breadcrumb trails (LineString) for moving ESP+GPS nodes.
 *  2. Dynamic interactive MapLibre Markers ([lon, lat]) color-coded by status:
 *     - Emerald (#10b981): Normal & Online
 *     - Amber   (#f59e0b): Stale or Rain Detected
 *     - Rose    (#f43f5e): Gas Alert (MQ2 active-low = 0)
 *  3. Click popups with nodeId, GPS coordinates, satellite count, Temp, Humidity,
 *     Rain, MQ-2 PPM, and Fog queue/sync state.
 */

export class SmartCityEspNodesLayer {
  constructor(mapManager, mapState) {
    this.mapManager = mapManager;
    this.mapState = mapState;
    this.sourceId = 'smartcity-esp-trails-source';
    this.layerTrailId = 'smartcity-esp-trails-line';
    this.markers = new Map();
    this.latestPayload = { nodes: [], fogQueueDepth: 0 };
    this.isVisible = this.mapState ? this.mapState.isLayerActive('espNodes') : true;
    this.isMapReady = false;

    this.init();
  }

  init() {
    this.mapManager.onLoad((map) => {
      this.setupTrailLayer(map);
      this.isMapReady = true;
      this.render();
    });
  }

  setupTrailLayer(map) {
    if (!map.getSource(this.sourceId)) {
      map.addSource(this.sourceId, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] }
      });
    }

    if (!map.getLayer(this.layerTrailId)) {
      map.addLayer({
        id: this.layerTrailId,
        type: 'line',
        source: this.sourceId,
        layout: {
          'line-join': 'round',
          'line-cap': 'round',
          'visibility': this.isVisible ? 'visible' : 'none'
        },
        paint: {
          'line-color': ['get', 'color'],
          'line-width': 3.5,
          'line-opacity': 0.8,
          'line-dasharray': [2, 1.5]
        }
      });
    }
  }

  setVisible(visible) {
    this.isVisible = Boolean(visible);
    const map = this.mapManager.getMap();
    if (map && map.getLayer(this.layerTrailId)) {
      map.setLayoutProperty(this.layerTrailId, 'visibility', this.isVisible ? 'visible' : 'none');
    }

    this.markers.forEach((marker) => {
      const el = marker.getElement();
      if (el) {
        el.style.display = this.isVisible ? 'flex' : 'none';
      }
    });
  }

  updateNodes(liveNodesPayload) {
    if (!liveNodesPayload || !Array.isArray(liveNodesPayload.nodes)) return;
    this.latestPayload = liveNodesPayload;
    if (this.isMapReady) {
      this.render();
    }
  }

  getNodeVisualState(node) {
    const sensors = node.sensors || {};
    if (node.securityState === 'QUARANTINED' || node.status === 'quarantined') {
      return { color: '#dc2626', badge: 'QUARANTINED', glow: '0 0 18px rgba(220,38,38,0.95)' };
    }
    if (node.securityState === 'SUSPECT' || node.status === 'suspect') {
      return { color: '#f59e0b', badge: 'SUSPECT', glow: '0 0 14px rgba(245,158,11,0.85)' };
    }
    if (sensors.gasAlert) {
      return { color: '#f43f5e', badge: 'GAS ALERT', glow: '0 0 14px rgba(244,63,94,0.85)' };
    }
    if (sensors.rainDetected) {
      return { color: '#f59e0b', badge: 'RAIN', glow: '0 0 12px rgba(245,158,11,0.75)' };
    }
    if (node.status === 'stale') {
      return { color: '#f59e0b', badge: 'STALE', glow: '0 0 10px rgba(245,158,11,0.55)' };
    }
    return { color: '#10b981', badge: 'ONLINE', glow: '0 0 12px rgba(16,185,129,0.75)' };
  }

  buildPopupHtml(node, fogQueueDepth) {
    const loc = node.location || {};
    const s = node.sensors || {};
    const vis = this.getNodeVisualState(node);
    const latText = typeof loc.lat === 'number' ? loc.lat.toFixed(5) : '--';
    const lonText = typeof loc.lon === 'number' ? loc.lon.toFixed(5) : '--';
    const tempText = typeof s.temperature === 'number' ? `${s.temperature.toFixed(1)} °C` : '--';
    const humText = typeof s.humidity === 'number' ? `${s.humidity.toFixed(0)}%` : '--';
    const rainText = s.rainDetected ? 'Rain Detected (0)' : 'Dry (1)';
    const gasText = s.gasAlert ? `ALERT ${s.gasPpm ?? 480} PPM` : `Normal (${s.gasPpm ?? 120} PPM)`;
    const trustScore = typeof node.trustScore === 'number' ? node.trustScore : 100;
    const secState = node.securityState || 'TRUSTED';
    const secColor = secState === 'QUARANTINED' ? '#f87171' : (secState === 'SUSPECT' ? '#fbbf24' : '#34d399');
    const attackNote = node.attackType && node.attackType !== 'NONE'
      ? `<div style="font-size:10px;color:#fda4af;background:#450a0a;border:1px solid #dc262655;padding:3px 6px;border-radius:6px;margin-bottom:6px;">🛡 ${escapeHtml(node.attackType)} • Cloud Blocked: ${node.blockedCount ?? 0}</div>`
      : '';

    return `
      <div style="min-width:230px;font-family:Inter,system-ui,sans-serif;background:#0f172a;color:#e2e8f0;padding:10px;border-radius:10px;border:1px solid ${secState === 'QUARANTINED' ? '#dc2626' : '#334155'};">
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:6px;">
          <span style="font-weight:700;font-size:12px;color:#fff;">📡 ${escapeHtml(node.nodeId)}</span>
          <span style="font-size:10px;font-weight:700;padding:2px 6px;border-radius:999px;background:${vis.color}22;color:${vis.color};border:1px solid ${vis.color}55;">${vis.badge}</span>
        </div>
        <div style="font-size:10px;color:#cbd5e1;display:flex;justify-content:space-between;margin-bottom:5px;font-family:monospace;">
          <span>Trust: <b style="color:${secColor}">${trustScore}/100</b></span>
          <span style="color:${secColor}">${escapeHtml(secState)}</span>
        </div>
        ${attackNote}
        <div style="font-size:10px;color:#94a3b8;font-family:monospace;margin-bottom:6px;">
          GPS: ${latText}, ${lonText} • Sats: ${loc.satellites ?? 0} ${loc.gpsFix ? '✓' : '(No Fix)'}
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;font-size:11px;margin-bottom:6px;">
          <div style="background:#020617;padding:4px 6px;border-radius:6px;">🌡 ${tempText}</div>
          <div style="background:#020617;padding:4px 6px;border-radius:6px;">💧 ${humText}</div>
          <div style="background:#020617;padding:4px 6px;border-radius:6px;">🌧 ${rainText}</div>
          <div style="background:#020617;padding:4px 6px;border-radius:6px;color:${s.gasAlert ? '#fda4af' : '#a7f3d0'};">🔥 ${gasText}</div>
        </div>
        <div style="font-size:10px;color:#64748b;display:flex;justify-content:space-between;">
          <span>Speed: ${loc.speedKmh ?? 0} km/h</span>
          <span>Fog Queue: ${fogQueueDepth ?? 0}</span>
        </div>
      </div>
    `;
  }

  render() {
    const map = this.mapManager.getMap();
    if (!map || !window.maplibregl) return;

    const nodes = this.latestPayload.nodes || [];
    const fogQueueDepth = this.latestPayload.fogQueueDepth ?? 0;

    // 1. Update GeoJSON breadcrumb trails
    const trailFeatures = [];
    const activeIds = new Set();

    nodes.forEach((node) => {
      const loc = node.location || {};
      if (typeof loc.lat !== 'number' || typeof loc.lon !== 'number') return;

      activeIds.add(node.nodeId);
      const vis = this.getNodeVisualState(node);

      if (Array.isArray(node.trail) && node.trail.length >= 2) {
        trailFeatures.push({
          type: 'Feature',
          properties: {
            nodeId: node.nodeId,
            color: vis.color
          },
          geometry: {
            type: 'LineString',
            coordinates: node.trail.map((pt) => [pt.lon, pt.lat])
          }
        });
      }

      const popupHtml = this.buildPopupHtml(node, fogQueueDepth);
      let marker = this.markers.get(node.nodeId);

      if (!marker) {
        const el = document.createElement('div');
        el.style.display = this.isVisible ? 'flex' : 'none';
        el.style.flexDirection = 'column';
        el.style.alignItems = 'center';
        el.style.cursor = 'pointer';
        el.style.zIndex = '35';
        el.innerHTML = `
          <div class="esp-dot" style="width:15px;height:15px;border-radius:9999px;background:${vis.color};border:2px solid #ffffff;box-shadow:${vis.glow};"></div>
          <span class="esp-tag" style="margin-top:2px;padding:1px 5px;border-radius:4px;background:rgba(2,6,23,0.88);color:#e2e8f0;font-size:9px;font-family:monospace;font-weight:700;border:1px solid ${vis.color}88;white-space:nowrap;">${escapeHtml(node.nodeId)}</span>
        `;

        const popup = new window.maplibregl.Popup({ offset: 14, closeButton: true, maxWidth: '280px' })
          .setHTML(popupHtml);

        marker = new window.maplibregl.Marker({ element: el, anchor: 'center' })
          .setLngLat([loc.lon, loc.lat])
          .setPopup(popup)
          .addTo(map);

        this.markers.set(node.nodeId, marker);
      } else {
        marker.setLngLat([loc.lon, loc.lat]);
        const el = marker.getElement();
        if (el) {
          el.style.display = this.isVisible ? 'flex' : 'none';
          const dot = el.querySelector('.esp-dot');
          const tag = el.querySelector('.esp-tag');
          if (dot) {
            dot.style.background = vis.color;
            dot.style.boxShadow = vis.glow;
          }
          if (tag) {
            tag.style.borderColor = `${vis.color}88`;
          }
        }
        const popup = marker.getPopup();
        if (popup) popup.setHTML(popupHtml);
      }
    });

    // Remove markers no longer in registry
    for (const [id, marker] of this.markers.entries()) {
      if (!activeIds.has(id)) {
        marker.remove();
        this.markers.delete(id);
      }
    }

    const src = map.getSource(this.sourceId);
    if (src) {
      src.setData({ type: 'FeatureCollection', features: trailFeatures });
    }
  }
}

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
