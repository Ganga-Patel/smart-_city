/**
 * Smart City Live Healthcare & Emergency Services MapLibre Layer (Phase F)
 *
 * Renders:
 *  - Hospitals & Medical Clinics (🏥) in Crimson (24x7 Trauma/Emergency) or Emerald
 *  - Police (🚓) & Fire Stations (🚒) around the active location
 *  - Dashed Crimson Dispatch Path when "Preview 108 Dispatch" is triggered
 */

export class SmartCityHealthcareLayer {
  constructor(mapManager, mapState) {
    this.mapManager = mapManager;
    this.mapState = mapState;
    this.markers = new Map();
    this.dispatchSourceId = 'smartcity-healthcare-dispatch-source';
    this.dispatchLayerId = 'smartcity-healthcare-dispatch-line';
    this.latestData = null;
    this.dispatchRoute = null;
    this.pendingFocus = null;
    this.isVisible = this.mapState ? this.mapState.isLayerActive('healthcare') : true;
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
    if (map && map.getLayer(this.dispatchLayerId)) {
      map.setLayoutProperty(this.dispatchLayerId, 'visibility', this.isVisible ? 'visible' : 'none');
    }
    this.markers.forEach((marker) => {
      const el = marker.getElement();
      if (el) el.style.display = this.isVisible ? 'flex' : 'none';
    });
  }

  updateFacilities(payload) {
    if (!payload) return;
    this.latestData = payload;
    if (this.isMapReady) {
      this.render();
    }
  }

  setDispatchRoute(origin, responder) {
    if (origin && responder && typeof origin.lat === 'number' && typeof responder.lat === 'number') {
      this.dispatchRoute = { origin, responder };
    } else {
      this.dispatchRoute = null;
    }
    if (this.isMapReady) {
      this.renderDispatchLine();
    }
  }

  focusFacility(id, fallback = null) {
    const map = this.mapManager.getMap();
    let marker = id ? this.markers.get(id) : null;

    if (!marker && fallback && typeof fallback.lat === 'number' && typeof fallback.lon === 'number') {
      const targetName = String(fallback.name || '').trim().toLowerCase();
      let bestDist = Infinity;
      this.markers.forEach((m, mId) => {
        const ll = m.getLngLat();
        const dLat = ll.lat - fallback.lat;
        const dLon = ll.lng - fallback.lon;
        const distSq = dLat * dLat + dLon * dLon;
        const item = this._findItemById(mId);
        const nameMatch = targetName && item && String(item.name || '').trim().toLowerCase() === targetName;
        if (nameMatch || (distSq < 0.000004 && distSq < bestDist)) {
          bestDist = distSq;
          marker = m;
        }
      });
    }

    if (marker && map && this.isMapReady) {
      this.pendingFocus = null;
      const lngLat = marker.getLngLat();
      map.flyTo({ center: [lngLat.lng, lngLat.lat], zoom: 15.2, essential: true });
      if (marker.getPopup() && !marker.getPopup().isOpen()) {
        marker.togglePopup();
      }
      return true;
    }

    this.pendingFocus = { id, fallback };
    if (map && this.isMapReady && fallback && typeof fallback.lat === 'number' && typeof fallback.lon === 'number') {
      map.flyTo({ center: [fallback.lon, fallback.lat], zoom: 15.2, essential: true });
    }
    return false;
  }

  _findItemById(id) {
    if (!this.latestData || !id) return null;
    const all = [
      ...(this.latestData.hospitals || []),
      ...(this.latestData.fireStations || []),
      ...(this.latestData.policeStations || [])
    ];
    return all.find((it) => it.id === id) || null;
  }

  getFacilityStyle(item) {
    if (item.category === 'fire_station') {
      return { icon: '🚒', color: '#f59e0b', label: 'FIRE STATION' };
    }
    if (item.category === 'police') {
      return { icon: '🚓', color: '#6366f1', label: 'POLICE' };
    }
    if (item.emergency24x7) {
      return { icon: '🏥', color: '#f43f5e', label: '24x7 TRAUMA' };
    }
    return { icon: '🩺', color: '#10b981', label: 'CLINIC / CARE' };
  }

  buildPopupHtml(item) {
    const st = this.getFacilityStyle(item);
    return `
      <div class="sc-popup-card" style="border-color:${st.color}88;">
        <div class="sc-popup-header">
          <span class="sc-popup-title">${st.icon} ${escapeHtml(item.name)}</span>
          <span style="font-size:9px;font-weight:700;padding:2px 6px;border-radius:999px;background:${st.color}22;color:${st.color};border:1px solid ${st.color}66;white-space:nowrap;">${st.label}</span>
        </div>
        <div class="sc-popup-sub">${escapeHtml(item.address || '')}</div>
        <div class="sc-popup-grid">
          <div class="sc-popup-tile">Dist: <b>${item.distanceKm} km</b></div>
          <div class="sc-popup-tile">Drive ETA: <b style="color:#10b981;">~${item.ambulanceEtaMin} min</b></div>
          <div class="sc-popup-tile">Ph: <b>${escapeHtml(item.phone || '108')}</b></div>
          <div class="sc-popup-tile">Hrs: <b>${escapeHtml(item.openingHours || '24/7')}</b></div>
        </div>
        <div class="sc-popup-meta"><span>Source: ${escapeHtml(item.source || 'overpass-live')}</span></div>
      </div>
    `;
  }

  renderDispatchLine() {
    const map = this.mapManager.getMap();
    if (!map) return;

    const features = this.dispatchRoute
      ? [{
          type: 'Feature',
          geometry: {
            type: 'LineString',
            coordinates: [
              [this.dispatchRoute.origin.lon, this.dispatchRoute.origin.lat],
              [this.dispatchRoute.responder.lon, this.dispatchRoute.responder.lat]
            ]
          }
        }]
      : [];

    if (map.getSource(this.dispatchSourceId)) {
      map.getSource(this.dispatchSourceId).setData({ type: 'FeatureCollection', features });
    } else {
      map.addSource(this.dispatchSourceId, {
        type: 'geojson',
        data: { type: 'FeatureCollection', features }
      });
      map.addLayer({
        id: this.dispatchLayerId,
        type: 'line',
        source: this.dispatchSourceId,
        layout: { visibility: this.isVisible ? 'visible' : 'none' },
        paint: {
          'line-color': '#f43f5e',
          'line-width': 3.5,
          'line-dasharray': [2, 1.5]
        }
      });
    }
  }

  render() {
    const map = this.mapManager.getMap();
    if (!map || !window.maplibregl || !this.latestData) return;

    const items = [
      ...(this.latestData.hospitals || []),
      ...(this.latestData.fireStations || []),
      ...(this.latestData.policeStations || [])
    ];

    const activeIds = new Set();
    items.forEach((item) => {
      if (typeof item.lat !== 'number' || typeof item.lon !== 'number') return;
      activeIds.add(item.id);
      const st = this.getFacilityStyle(item);

      let marker = this.markers.get(item.id);
      if (!marker) {
        const el = document.createElement('div');
        el.className = 'smartcity-healthcare-marker';
        el.style.display = this.isVisible ? 'flex' : 'none';
        el.style.alignItems = 'center';
        el.style.justifyContent = 'center';
        el.style.width = '24px';
        el.style.height = '24px';
        el.style.borderRadius = '50%';
        el.style.background = 'rgba(2, 6, 23, 0.92)';
        el.style.border = `2px solid ${st.color}`;
        el.style.fontSize = '12px';
        el.style.boxShadow = `0 0 10px ${st.color}77`;
        el.style.cursor = 'pointer';
        el.style.zIndex = '6';
        el.textContent = st.icon;

        const popup = new window.maplibregl.Popup({ offset: 14, closeButton: true }).setHTML(this.buildPopupHtml(item));
        marker = new window.maplibregl.Marker({ element: el, anchor: 'center' })
          .setLngLat([item.lon, item.lat])
          .setPopup(popup)
          .addTo(map);
        this.markers.set(item.id, marker);
      } else {
        marker.setLngLat([item.lon, item.lat]);
        const el = marker.getElement();
        if (el) el.style.display = this.isVisible ? 'flex' : 'none';
        if (marker.getPopup()) marker.getPopup().setHTML(this.buildPopupHtml(item));
      }
    });

    for (const [id, marker] of this.markers.entries()) {
      if (!activeIds.has(id)) {
        marker.remove();
        this.markers.delete(id);
      }
    }

    this.renderDispatchLine();

    if (this.pendingFocus) {
      const { id, fallback } = this.pendingFocus;
      this.pendingFocus = null;
      this.focusFacility(id, fallback);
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
