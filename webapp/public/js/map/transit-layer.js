/**
 * Smart City Live Vehicle / City Bus GPS Tracking MapLibre Layer
 *
 * Renders:
 *  - Anand City Bus Route polylines & bus stop circles (GeoJSON)
 *  - Live moving bus pill markers (`🚌 101`, `🚌 102`, `🚌 103`) with heading, speed & status color
 *  - Interactive popup showing Next Stop, Live ETA, Speed, Heading, Passenger Load & GPS Coordinates
 */

export class SmartCityTransitLayer {
  constructor(mapManager, mapState) {
    this.mapManager = mapManager;
    this.mapState = mapState;
    this.routeSourceId = 'smartcity-transit-routes-source';
    this.routeLayerId = 'smartcity-transit-routes-line';
    this.stopsSourceId = 'smartcity-transit-stops-source';
    this.stopsLayerId = 'smartcity-transit-stops-circle';
    this.walkSourceId = 'smartcity-transit-walk-source';
    this.walkLayerId = 'smartcity-transit-walk-line';
    this.markers = new Map();
    this.citizenPinMarker = null;
    this.stopHaloMarker = null;
    this.stopClickBound = false;
    this.latestFleet = { routes: [], vehicles: [] };
    this.isVisible = this.mapState ? this.mapState.isLayerActive('transit') : true;
    this.isMapReady = false;

    this.init();
  }

  init() {
    this.mapManager.onLoad(() => {
      this.isMapReady = true;
      this.render();
    });
  }

  setVisible(visible) {
    this.isVisible = Boolean(visible);
    const map = this.mapManager.getMap();
    if (map) {
      [this.routeLayerId, this.stopsLayerId, this.walkLayerId].forEach((lid) => {
        if (map.getLayer(lid)) {
          map.setLayoutProperty(lid, 'visibility', this.isVisible ? 'visible' : 'none');
        }
      });
    }
    this.markers.forEach((marker) => {
      const el = marker.getElement();
      if (el) el.style.display = this.isVisible ? 'flex' : 'none';
    });
    if (this.citizenPinMarker?.getElement()) {
      this.citizenPinMarker.getElement().style.display = this.isVisible ? 'flex' : 'none';
    }
    if (this.stopHaloMarker?.getElement()) {
      this.stopHaloMarker.getElement().style.display = this.isVisible ? 'block' : 'none';
    }
  }

  updateFleet(fleetPayload) {
    if (!fleetPayload || !Array.isArray(fleetPayload.vehicles)) return;
    this.latestFleet = fleetPayload;
    if (this.isMapReady) {
      this.render();
    }
  }

  getBusStyle(v) {
    if (v.status === 'DELAYED') {
      return { color: '#dc2626', badgeBg: 'rgba(220,38,38,0.22)', label: 'DELAYED' };
    }
    if (v.status === 'CROWDED') {
      return { color: '#f59e0b', badgeBg: 'rgba(245,158,11,0.2)', label: 'CROWDED' };
    }
    if (v.status === 'EXPRESS') {
      return { color: '#a855f7', badgeBg: 'rgba(168,85,247,0.2)', label: 'EXPRESS' };
    }
    return { color: '#0ea5e9', badgeBg: 'rgba(14,165,233,0.2)', label: 'ON TIME' };
  }

  buildPopupHtml(v) {
    const st = this.getBusStyle(v);
    const shortId = escapeHtml(v.vehicleId);
    return `
      <div style="min-width:240px;font-family:Inter,system-ui,sans-serif;background:#0f172a;color:#e2e8f0;padding:10px;border-radius:10px;border:1px solid ${st.color}88;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;">
          <span style="font-weight:700;font-size:12px;color:#fff;">🚌 ${shortId} &bull; ${escapeHtml(v.routeId)}</span>
          <span style="font-size:10px;font-weight:700;padding:2px 6px;border-radius:999px;background:${st.badgeBg};color:${st.color};border:1px solid ${st.color}66;">${st.label}</span>
        </div>
        <div style="font-size:11px;color:#cbd5e1;font-weight:600;margin-bottom:6px;">${escapeHtml(v.routeName || '')}</div>
        <div style="background:#020617;border:1px solid #1e293b;border-radius:6px;padding:6px;margin-bottom:6px;font-size:11px;">
          <div style="color:#38bdf8;font-weight:700;">Next Stop: ${escapeHtml(v.nextStopName || '--')}</div>
          <div style="color:#10b981;font-family:monospace;font-size:10px;">ETA: ${escapeHtml(v.etaText || '--')} &bull; Dist: ${v.distanceToNextKm ?? '--'} km</div>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:4px;font-size:10px;font-family:monospace;margin-bottom:6px;">
          <div style="background:#020617;padding:4px 6px;border-radius:5px;">Speed: <b>${v.speedKmh ?? 0} km/h</b></div>
          <div style="background:#020617;padding:4px 6px;border-radius:5px;">Load: <b>${v.passengers ?? 0}/${v.capacity ?? 45}</b></div>
          <div style="background:#020617;padding:4px 6px;border-radius:5px;">Heading: <b>${v.headingDeg ?? 0}°</b></div>
          <div style="background:#020617;padding:4px 6px;border-radius:5px;">GPS Fix: <b>${v.satellites ?? 9} Sats</b></div>
        </div>
        <div style="font-size:10px;color:#64748b;font-family:monospace;display:flex;justify-content:space-between;">
          <span>${Number(v.lat).toFixed(5)}, ${Number(v.lon).toFixed(5)}</span>
          <span>${new Date(v.lastUpdatedAt || Date.now()).toLocaleTimeString('en-GB')}</span>
        </div>
      </div>
    `;
  }

  render() {
    const map = this.mapManager.getMap();
    if (!map || !window.maplibregl) return;

    const routes = this.latestFleet.routes || [];
    const vehicles = this.latestFleet.vehicles || [];

    // 1. Render Transit Routes + Bus Stops via GeoJSON
    const routeFeatures = routes.map((r) => ({
      type: 'Feature',
      properties: { routeId: r.routeId, color: r.color || '#0ea5e9' },
      geometry: {
        type: 'LineString',
        coordinates: (r.stops || []).map((s) => [s.lon, s.lat])
      }
    }));

    const stopFeatures = [];
    routes.forEach((r) => {
      (r.stops || []).forEach((s, idx) => {
        stopFeatures.push({
          type: 'Feature',
          properties: {
            stopKey: `${r.routeId}:${idx}`,
            name: s.name,
            routeId: r.routeId,
            color: r.color || '#0ea5e9'
          },
          geometry: { type: 'Point', coordinates: [s.lon, s.lat] }
        });
      });
    });

    if (map.getSource(this.routeSourceId)) {
      map.getSource(this.routeSourceId).setData({ type: 'FeatureCollection', features: routeFeatures });
    } else {
      map.addSource(this.routeSourceId, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: routeFeatures }
      });
      map.addLayer({
        id: this.routeLayerId,
        type: 'line',
        source: this.routeSourceId,
        layout: {
          'line-join': 'round',
          'line-cap': 'round',
          visibility: this.isVisible ? 'visible' : 'none'
        },
        paint: {
          'line-color': ['get', 'color'],
          'line-width': 2.5,
          'line-dasharray': [2, 2],
          'line-opacity': 0.7
        }
      });
    }

    if (map.getSource(this.stopsSourceId)) {
      map.getSource(this.stopsSourceId).setData({ type: 'FeatureCollection', features: stopFeatures });
    } else {
      map.addSource(this.stopsSourceId, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: stopFeatures }
      });
      map.addLayer({
        id: this.stopsLayerId,
        type: 'circle',
        source: this.stopsSourceId,
        layout: { visibility: this.isVisible ? 'visible' : 'none' },
        paint: {
          'circle-radius': 5.5,
          'circle-color': '#0f172a',
          'circle-stroke-width': 2.2,
          'circle-stroke-color': ['get', 'color']
        }
      });
    }

    if (!this.stopClickBound && map.getLayer(this.stopsLayerId)) {
      this.stopClickBound = true;
      map.on('mouseenter', this.stopsLayerId, () => {
        map.getCanvas().style.cursor = 'pointer';
      });
      map.on('mouseleave', this.stopsLayerId, () => {
        map.getCanvas().style.cursor = '';
      });
      map.on('click', this.stopsLayerId, (e) => {
        const feat = e.features && e.features[0];
        if (!feat) return;
        const props = feat.properties || {};
        window.dispatchEvent(new CustomEvent('smartcity:stop-selected', { detail: props }));
      });
    }

    // 2. Render Moving Vehicle Markers
    const activeIds = new Set();
    vehicles.forEach((v) => {
      if (typeof v.lat !== 'number' || typeof v.lon !== 'number') return;
      activeIds.add(v.vehicleId);
      const st = this.getBusStyle(v);
      const shortCode = v.vehicleId.replace('BUS-', '');

      let marker = this.markers.get(v.vehicleId);
      if (!marker) {
        const el = document.createElement('div');
        el.className = 'smartcity-transit-marker';
        el.style.display = this.isVisible ? 'flex' : 'none';
        el.style.alignItems = 'center';
        el.style.gap = '4px';
        el.style.padding = '3px 7px';
        el.style.borderRadius = '999px';
        el.style.background = 'rgba(2, 6, 23, 0.92)';
        el.style.border = `2px solid ${st.color}`;
        el.style.color = '#ffffff';
        el.style.fontSize = '10px';
        el.style.fontWeight = '800';
        el.style.fontFamily = 'monospace';
        el.style.boxShadow = `0 0 12px ${st.color}88`;
        el.style.cursor = 'pointer';
        el.style.zIndex = '38';

        const popup = new window.maplibregl.Popup({ offset: 16, closeButton: true }).setHTML(this.buildPopupHtml(v));
        marker = new window.maplibregl.Marker({ element: el, anchor: 'center' })
          .setLngLat([v.lon, v.lat])
          .setPopup(popup)
          .addTo(map);
        this.markers.set(v.vehicleId, marker);
      }

      const el = marker.getElement();
      el.style.display = this.isVisible ? 'flex' : 'none';
      el.style.borderColor = st.color;
      el.innerHTML = `<span>🚌 ${escapeHtml(shortCode)}</span><span style="color:${st.color};">${Math.round(v.speedKmh || 0)}</span>`;
      marker.setLngLat([v.lon, v.lat]);

      const popup = marker.getPopup();
      if (popup) popup.setHTML(this.buildPopupHtml(v));
    });

    for (const [id, marker] of this.markers.entries()) {
      if (!activeIds.has(id)) {
        marker.remove();
        this.markers.delete(id);
      }
    }
  }

  setCitizenTarget({ citizenLocation, targetStop }) {
    const map = this.mapManager.getMap();
    if (!map || !window.maplibregl) return;

    if (this.citizenPinMarker) {
      this.citizenPinMarker.remove();
      this.citizenPinMarker = null;
    }
    if (this.stopHaloMarker) {
      this.stopHaloMarker.remove();
      this.stopHaloMarker = null;
    }

    if (targetStop && typeof targetStop.lat === 'number' && typeof targetStop.lon === 'number') {
      const halo = document.createElement('div');
      halo.style.width = '22px';
      halo.style.height = '22px';
      halo.style.borderRadius = '50%';
      halo.style.border = '3px solid #38bdf8';
      halo.style.background = 'rgba(56,189,248,0.22)';
      halo.style.boxShadow = '0 0 14px rgba(56,189,248,0.85)';
      halo.style.pointerEvents = 'none';
      this.stopHaloMarker = new window.maplibregl.Marker({ element: halo, anchor: 'center' })
        .setLngLat([targetStop.lon, targetStop.lat])
        .addTo(map);
    }

    const walkFeatures = [];
    if (citizenLocation && typeof citizenLocation.lat === 'number' && typeof citizenLocation.lon === 'number') {
      const el = document.createElement('div');
      el.style.display = this.isVisible ? 'flex' : 'none';
      el.style.alignItems = 'center';
      el.style.gap = '3px';
      el.style.padding = '2px 7px';
      el.style.borderRadius = '999px';
      el.style.background = '#022c22';
      el.style.border = '2px solid #34d399';
      el.style.color = '#a7f3d0';
      el.style.fontSize = '10px';
      el.style.fontWeight = '800';
      el.style.fontFamily = 'monospace';
      el.style.zIndex = '40';
      el.textContent = '🧍 You';

      this.citizenPinMarker = new window.maplibregl.Marker({ element: el, anchor: 'center' })
        .setLngLat([citizenLocation.lon, citizenLocation.lat])
        .addTo(map);

      if (targetStop) {
        walkFeatures.push({
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: [
              [citizenLocation.lon, citizenLocation.lat],
              [targetStop.lon, targetStop.lat]
            ]
          }
        });
      }
    }

    if (map.getSource(this.walkSourceId)) {
      map.getSource(this.walkSourceId).setData({ type: 'FeatureCollection', features: walkFeatures });
    } else {
      map.addSource(this.walkSourceId, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: walkFeatures }
      });
      map.addLayer({
        id: this.walkLayerId,
        type: 'line',
        source: this.walkSourceId,
        layout: { visibility: this.isVisible ? 'visible' : 'none' },
        paint: {
          'line-color': '#34d399',
          'line-width': 3,
          'line-dasharray': [1.5, 1.5]
        }
      });
    }
  }

  clearCitizenTarget() {
    this.setCitizenTarget({ citizenLocation: null, targetStop: null });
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
