/**
 * Smart City Live Smart Parking MapLibre Layer (Phase B)
 *
 * Renders Anand parking lots at their real coordinates ([lon, lat]) as live
 * availability pill badges (`🅿️ avail/total`), color-coded by occupancy:
 *   - Emerald (#10b981): > 40% bays free
 *   - Amber   (#f59e0b): 1%–40% bays free
 *   - Rose    (#f43f5e): Full (0 free)
 */

export class SmartCityParkingLayer {
  constructor(mapManager, mapState) {
    this.mapManager = mapManager;
    this.mapState = mapState;
    this.markers = new Map();
    this.lots = [];
    this.isVisible = this.mapState ? this.mapState.isLayerActive('parking') : true;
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
    this.markers.forEach((marker) => {
      const el = marker.getElement();
      if (el) {
        el.style.display = this.isVisible ? 'flex' : 'none';
      }
    });
  }

  updateLots(parkingPayload) {
    if (!parkingPayload || !Array.isArray(parkingPayload.lots)) return;
    this.lots = parkingPayload.lots;
    if (this.isMapReady) {
      this.render();
    }
  }

  getLotStyle(lot) {
    const freeRatio = lot.totalSlots > 0 ? lot.availableSlots / lot.totalSlots : 0;
    if (lot.availableSlots === 0) {
      return { color: '#f43f5e', bg: 'rgba(244, 63, 94, 0.2)', label: 'FULL' };
    }
    if (freeRatio <= 0.4) {
      return { color: '#f59e0b', bg: 'rgba(245, 158, 11, 0.2)', label: 'FILLING' };
    }
    return { color: '#10b981', bg: 'rgba(16, 185, 129, 0.2)', label: 'OPEN' };
  }

  buildPopupHtml(lot) {
    const st = this.getLotStyle(lot);
    const slotChips = (lot.slots || []).map((s) => {
      const chipColor = s.occupied ? '#f43f5e' : '#10b981';
      const chipBg = s.occupied ? 'rgba(244,63,94,0.16)' : 'rgba(16,185,129,0.16)';
      return `<span style="padding:2px 5px;border-radius:4px;font-size:10px;font-family:monospace;font-weight:700;background:${chipBg};color:${chipColor};border:1px solid ${chipColor}55;">${escapeHtml(s.slotId)}:${s.occupied ? 'OCC' : 'FREE'}</span>`;
    }).join('');

    return `
      <div style="min-width:230px;font-family:Inter,system-ui,sans-serif;background:#0f172a;color:#e2e8f0;padding:10px;border-radius:10px;border:1px solid #334155;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;">
          <span style="font-weight:700;font-size:12px;color:#fff;">🅿️ ${escapeHtml(lot.name)}</span>
          <span style="font-size:10px;font-weight:700;padding:2px 6px;border-radius:999px;background:${st.bg};color:${st.color};border:1px solid ${st.color}66;">${st.label}</span>
        </div>
        <div style="font-size:10px;color:#94a3b8;margin-bottom:6px;">
          ${escapeHtml(lot.address || '')} &bull; ${lot.availableSlots}/${lot.totalSlots} Bays Free (${lot.occupancyPct}% occ.) &bull; Updated ${new Date().toLocaleTimeString('en-GB')}
        </div>
        <div style="display:flex;flex-wrap:wrap;gap:4px;">
          ${slotChips}
        </div>
      </div>
    `;
  }

  render() {
    const map = this.mapManager.getMap();
    if (!map || !window.maplibregl) return;

    const activeIds = new Set();

    this.lots.forEach((lot) => {
      if (typeof lot.lat !== 'number' || typeof lot.lon !== 'number') return;
      activeIds.add(lot.lotId);
      const st = this.getLotStyle(lot);
      const popupHtml = this.buildPopupHtml(lot);

      let marker = this.markers.get(lot.lotId);
      const badgeHtml = `
        <div class="parking-pill" style="display:flex;align-items:center;gap:4px;padding:3px 7px;border-radius:9999px;background:rgba(2,6,23,0.92);color:#f8fafc;font-size:10px;font-family:monospace;font-weight:700;border:1.5px solid ${st.color};box-shadow:0 0 10px ${st.color}66;white-space:nowrap;">
          <span style="color:#38bdf8;">P</span>
          <span style="color:${st.color};">${lot.availableSlots}/${lot.totalSlots}</span>
        </div>
      `;

      if (!marker) {
        const el = document.createElement('div');
        el.style.display = this.isVisible ? 'flex' : 'none';
        el.style.cursor = 'pointer';
        el.style.zIndex = '30';
        el.innerHTML = badgeHtml;

        const popup = new window.maplibregl.Popup({ offset: 14, closeButton: true, maxWidth: '300px' })
          .setHTML(popupHtml);

        marker = new window.maplibregl.Marker({ element: el, anchor: 'center' })
          .setLngLat([lot.lon, lot.lat])
          .setPopup(popup)
          .addTo(map);

        this.markers.set(lot.lotId, marker);
      } else {
        marker.setLngLat([lot.lon, lot.lat]);
        const el = marker.getElement();
        if (el) {
          el.style.display = this.isVisible ? 'flex' : 'none';
          el.innerHTML = badgeHtml;
        }
        const popup = marker.getPopup();
        if (popup) popup.setHTML(popupHtml);
      }
    });

    for (const [id, marker] of this.markers.entries()) {
      if (!activeIds.has(id)) {
        marker.remove();
        this.markers.delete(id);
      }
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
