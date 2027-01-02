/**
 * Weather & Air Quality Dashboard Controller - Enhanced Visual & Analytical Engine
 */

import { SmartCityMapManager } from './map/map-manager.js';
import { SmartCityMapState } from './map/map-state.js';
import { SmartCityMapSearch } from './map/map-search.js';
import { SmartCityMapLayers } from './map/map-layers.js';
import { WeatherFxOverlay } from './map/weather-fx-overlay.js';

class WeatherAirDashboard {
  constructor() {
    this.isFahrenheit = false;
    this.pollIntervalMs = 10000; // 10 seconds
    this.timerId = null;
    this.latestData = null;
    this.mapManager = null;
    this.mapState = new SmartCityMapState();
    this.mapSearch = null;
    this.mapLayers = null;
    this.weatherFx = null;
    this.currentLocation = null;
    this.STORAGE_KEY_LOCATION = 'smartcity_active_location';
    
    // Cached raw API metric values in Celsius for dynamic unit conversion
    // Temperature and humidity are taken strictly from Weather API (not from sensor)
    this.rawApiTempC = 28.2;
    this.rawApiHumidity = 68.0;
    this.rawDewPointC = 21.8;
    this.rawHeatIndexC = 31.3;
    this.rawMinTempC = 24.0;
    this.rawMaxTempC = 33.0;
    
    this.pollutantChart = null;
    this.forecastChart = null;
    this.parkingLatencyChart = null;
    this.parkingEventSource = null;
    this.secAcoChart = null;
    this.secMetricsChart = null;
    this.securityEventSource = null;
    this.transitEventSource = null;
    this.latestTransitFleet = null;
    this.healthcareState = {
      placeId: 'anand_center',
      lat: 22.5645,
      lon: 72.9289,
      name: 'Anand City Center',
      filter: 'hospitals',
      latestPayload: null
    };
    this.citizenTarget = { stopKey: 'R1:4', lat: null, lon: null };
    this.isPickingCitizenLocation = false;
    this.attackSimCycle = 0;
    this.forecastRequestId = 0;
    this.forecastState = {
      module: localStorage.getItem('smartcity_forecast_module') || 'temperature',
      horizon: localStorage.getItem('smartcity_forecast_horizon') || '6h',
      model: localStorage.getItem('smartcity_forecast_model') || 'ridge_ar',
      latestPayload: null
    };
    this.realtimeState = {
      mode: localStorage.getItem('smartcity_rt_mode') || 'live',
      eventSource: null,
      fallbackTimer: null,
      latestSummary: null
    };
  }

  async init() {
    console.log('🌤️ Initializing Global Responsive Telemetry Dashboard...');
    window.weatherAirApp = this;
    this.bindUnitToggle();
    this.bindRefreshBtn();
    this.bindNearestLocationBtn();
    if (document.getElementById('pollutantChartCanvas')) this.initPollutantChart();
    if (document.getElementById('predictiveForecastSection')) this.initForecastModule();
    if (document.getElementById('urbanMapCanvas')) {
      this.initMap();
      this.weatherFx = new WeatherFxOverlay();
    }
    if (!this.mapSearch && document.getElementById('mapSearchInput')) {
      this.mapSearch = new SmartCityMapSearch(null, this.mapState, null);
    }
    if (document.getElementById('smartParkingSection')) this.initParkingModule();
    if (document.getElementById('fogSecuritySection')) this.initFogSecurityModule();
    if (document.getElementById('transitTrackingSection')) this.initTransitTrackingModule();
    if (document.getElementById('healthcareEmergencySection')) this.initHealthcareModule();

    // Keep all 5 Chart.js charts readable in both Dark and Light themes
    this.initChartThemeObserver();
    this.applyAllChartsTheme();

    // Check for deep-link focus target from /services or /mobility ("Locate on Map")
    const urlParams = new URLSearchParams(window.location.search);
    const focusType = urlParams.get('focusType');
    const focusLat = parseFloat(urlParams.get('lat'));
    const focusLon = parseFloat(urlParams.get('lon'));
    const isValidFocusCoords =
      Number.isFinite(focusLat) && Number.isFinite(focusLon) &&
      focusLat >= -90 && focusLat <= 90 && focusLon >= -180 && focusLon <= 180;
    const hasMapFocus =
      (focusType === 'healthcare' || focusType === 'transit') &&
      document.getElementById('urbanMapCanvas') &&
      isValidFocusCoords;

    if (hasMapFocus) {
      const placeLabels = {
        anand_center: 'Anand City Center',
        vv_nagar_karamsad: 'V.V. Nagar – Karamsad',
        vadodara_central: 'Vadodara Central (SSG)'
      };
      const focusPlaceId = urlParams.get('placeId') || '';
      const rawFocusName = String(urlParams.get('name') || '').trim().slice(0, 120);
      const focusName = rawFocusName.replace(/[<>]/g, '');
      const focusId = String(urlParams.get('focusId') || '').trim().slice(0, 80);
      const areaName = placeLabels[focusPlaceId] || focusName || 'Selected Location';

      this.pendingMapFocus = {
        type: focusType,
        id: focusId,
        lat: focusLat,
        lon: focusLon,
        name: focusName,
        placeId: placeLabels[focusPlaceId] ? focusPlaceId : 'custom'
      };

      if (focusType === 'healthcare') {
        if (this.mapState) this.mapState.setLayerActive('healthcare', true);
        const healthToggle = document.getElementById('layerToggleHealthcare');
        if (healthToggle) healthToggle.checked = true;
        if (this.mapLayers?.healthcareLayer) {
          this.mapLayers.healthcareLayer.focusFacility(focusId, {
            lat: focusLat,
            lon: focusLon,
            name: focusName
          });
        }
      } else if (focusType === 'transit') {
        if (this.mapState) this.mapState.setLayerActive('transit', true);
        const transitToggle = document.getElementById('layerToggleTransit');
        if (transitToggle) transitToggle.checked = true;
      }

      if (window.history?.replaceState) {
        window.history.replaceState({}, '', window.location.pathname);
      }

      await this.selectLocation({
        name: areaName,
        display_name: areaName,
        lat: focusLat,
        lon: focusLon
      });
    } else {
      // Check for saved location or automatically detect nearest location
      const saved = this.loadSavedLocation();
      if (saved) {
        await this.selectLocation(saved);
      } else {
        this.detectAndApplyNearestLocation();
      }
    }

    this.startPolling();
  }

  initMap() {
    try {
      this.mapManager = new SmartCityMapManager();
      this.mapManager.initMap('urbanMapCanvas');

      // 1. Center on Active Location button handler
      const resetBtn = document.getElementById('mapResetBtn');
      if (resetBtn) {
        resetBtn.addEventListener('click', () => {
          if (this.currentLocation && this.mapManager) {
            this.mapManager.flyTo(this.currentLocation.lon, this.currentLocation.lat, 13.5);
          } else if (this.mapManager) {
            this.mapManager.resetToAnand();
          }
        });
      }

      // 2. Fullscreen toggle handler
      const fullscreenBtn = document.getElementById('mapFullscreenBtn');
      if (fullscreenBtn) {
        fullscreenBtn.addEventListener('click', () => {
          if (this.mapManager) {
            const section = document.getElementById('urbanMapSection');
            this.mapManager.toggleFullscreen(section);
          }
        });

        document.addEventListener('fullscreenchange', () => {
          const isFs = Boolean(document.fullscreenElement);
          const icon = document.getElementById('mapFullscreenIcon');
          const text = document.getElementById('mapFullscreenText');
          if (icon) {
            icon.setAttribute('data-lucide', isFs ? 'minimize' : 'maximize');
          }
          if (text) {
            text.textContent = isFs ? 'Exit Fullscreen' : 'Fullscreen';
          }
          if (window.lucide) window.lucide.createIcons();
          setTimeout(() => this.mapManager.resize(), 100);
        });
      }

      // 3. Collapsible Hide / Show Map toggle handler
      const toggleVisBtn = document.getElementById('mapToggleVisibilityBtn');
      const mapBody = document.getElementById('urbanMapBody');
      const statusPill = document.getElementById('mapStatusPill');
      const statusText = document.getElementById('mapStatusText');

      const applyMapVisibility = (visible) => {
        if (!mapBody || !toggleVisBtn) return;
        const icon = document.getElementById('mapToggleVisibilityIcon');
        const text = document.getElementById('mapToggleVisibilityText');

        if (visible) {
          mapBody.classList.remove('hidden');
          if (text) text.textContent = 'Hide Map';
          if (icon) icon.setAttribute('data-lucide', 'chevron-up');
          if (statusText) statusText.textContent = 'Map Canvas Active';
          if (statusPill) {
            statusPill.className = 'px-2 py-0.5 text-[10px] font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 rounded-full flex items-center gap-1';
          }
          setTimeout(() => this.mapManager.resize(), 50);
        } else {
          mapBody.classList.add('hidden');
          if (text) text.textContent = 'Show Map';
          if (icon) icon.setAttribute('data-lucide', 'chevron-down');
          if (statusText) statusText.textContent = 'Map Hidden';
          if (statusPill) {
            statusPill.className = 'px-2 py-0.5 text-[10px] font-semibold bg-slate-500/10 text-slate-400 border border-slate-700/50 rounded-full flex items-center gap-1';
          }
        }
        if (window.lucide) window.lucide.createIcons();
      };

      if (toggleVisBtn) {
        toggleVisBtn.addEventListener('click', () => {
          const nextState = !this.mapState.isMapVisible;
          this.mapState.setMapVisible(nextState);
          applyMapVisibility(nextState);
        });
      }

      // Apply initial persisted visibility
      applyMapVisibility(this.mapState.isMapVisible);

      // 4. Layer Checkboxes Binding & Persistence
      const layers = [
        { id: 'layerToggleWeather', key: 'weather' },
        { id: 'layerToggleTemperature', key: 'temperature' },
        { id: 'layerToggleTraffic', key: 'traffic' },
        { id: 'layerToggleAirQuality', key: 'airQuality' },
        { id: 'layerToggleEspNodes', key: 'espNodes' },
        { id: 'layerToggleParking', key: 'parking' },
        { id: 'layerToggleTransit', key: 'transit' },
        { id: 'layerToggleHealthcare', key: 'healthcare' }
      ];

      layers.forEach(({ id, key }) => {
        const el = document.getElementById(id);
        if (el) {
          // Restore initial state from localStorage
          el.checked = this.mapState.isLayerActive(key);
          el.addEventListener('change', () => {
            this.mapState.setLayerActive(key, el.checked);
          });
        }
      });

      // 5. Initialize Spatial Telemetry Layers (Phase 4-7 + Option A dynamic overlays)
      this.mapLayers = new SmartCityMapLayers(this.mapManager, this.mapState);

      // 6. Initialize Location Search Engine connected with mapLayers (Option A)
      this.mapSearch = new SmartCityMapSearch(this.mapManager, this.mapState, this.mapLayers);

      // 7. Bind Simulate ESP+GPS Node button (no-hardware verification)
      const simEspBtn = document.getElementById('simulateEspNodeBtn');
      if (simEspBtn) {
        simEspBtn.addEventListener('click', async () => {
          simEspBtn.disabled = true;
          try {
            const res = await fetch('/api/nodes/simulate', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ preset: 'anand_patrol' })
            });
            if (res.ok) {
              const simData = await res.json();
              await this.fetchAndRenderLiveNodes();
              const loc = simData?.node?.location;
              if (this.mapManager && loc && typeof loc.lat === 'number' && typeof loc.lon === 'number') {
                this.mapManager.flyTo(loc.lon, loc.lat, 13.5);
              }
            }
          } catch (err) {
            console.warn('[Dashboard] ESP+GPS simulate failed:', err.message);
          } finally {
            simEspBtn.disabled = false;
          }
        });
      }

      // 8. Wire the remaining /map simulation toolbar buttons (active when their dedicated pages are not mounted)
      if (!document.getElementById('smartParkingSection')) {
        const mapParkBtn = document.getElementById('mapSimulateParkingBtn');
        if (mapParkBtn) {
          mapParkBtn.addEventListener('click', async () => {
            mapParkBtn.disabled = true;
            try {
              const res = await fetch('/api/parking/simulate', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ eventsCount: 1 })
              });
              if (res.ok) {
                const payload = await res.json();
                if (payload.summary) this.mapLayers?.updateParkingLots(payload.summary);
              }
            } catch (err) {
              console.warn('[Map] Parking simulate failed:', err.message);
            } finally {
              mapParkBtn.disabled = false;
            }
          });
        }
      }

      if (!document.getElementById('fogSecuritySection')) {
        const mapAtkBtn = document.getElementById('mapSimulateAttackBtn');
        if (mapAtkBtn) {
          mapAtkBtn.addEventListener('click', async () => {
            mapAtkBtn.disabled = true;
            try {
              const res = await fetch('/api/security/simulate-attack', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ attackType: 'sensor_spoof', nodeId: 'node_02' })
              });
              if (res.ok) {
                await this.fetchAndRenderLiveNodes();
              }
            } catch (err) {
              console.warn('[Map] Attack simulate failed:', err.message);
            } finally {
              mapAtkBtn.disabled = false;
            }
          });
        }
      }

      if (!document.getElementById('transitTrackingSection')) {
        const mapStepBtn = document.getElementById('mapStepTransitBtn');
        const mapAutoBtn = document.getElementById('mapAutoTransitBtn');
        const runTransitSim = async (action) => {
          const res = await fetch('/api/transit/simulate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action })
          });
          if (res.ok) {
            const payload = await res.json();
            this.mapLayers?.updateTransitFleet(payload);
            if (mapAutoBtn && typeof payload.autoRunning === 'boolean') {
              mapAutoBtn.textContent = payload.autoRunning ? 'Stop Auto' : 'Auto Drive';
              mapAutoBtn.dataset.running = String(payload.autoRunning);
            }
          }
        };
        if (mapStepBtn) {
          mapStepBtn.addEventListener('click', async () => {
            mapStepBtn.disabled = true;
            try { await runTransitSim('step'); } catch (err) { console.warn('[Map] Transit step failed:', err.message); }
            finally { mapStepBtn.disabled = false; }
          });
        }
        if (mapAutoBtn) {
          mapAutoBtn.addEventListener('click', async () => {
            const isRunning = mapAutoBtn.dataset.running === 'true';
            mapAutoBtn.disabled = true;
            try { await runTransitSim(isRunning ? 'stop' : 'start'); } catch (err) { console.warn('[Map] Transit auto failed:', err.message); }
            finally { mapAutoBtn.disabled = false; }
          });
        }
      }

      // 9. Make clickable HUD summary cards on /map navigate to their dedicated pages
      const hudNavLinks = [
        { id: 'hudParkingCard', sectionId: 'smartParkingSection', href: '/services' },
        { id: 'hudSecurityCard', sectionId: 'fogSecuritySection', href: '/security' },
        { id: 'hudTransitCard', sectionId: 'transitTrackingSection', href: '/mobility' },
        { id: 'hudHealthcareCard', sectionId: 'healthcareEmergencySection', href: '/services' }
      ];
      hudNavLinks.forEach(({ id, sectionId, href }) => {
        if (document.getElementById(sectionId)) return;
        const card = document.getElementById(id);
        if (!card) return;
        card.setAttribute('role', 'link');
        card.setAttribute('tabindex', '0');
        const go = () => { window.location.href = href; };
        card.addEventListener('click', go);
        card.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            go();
          }
        });
      });

      if (window.lucide) {
        window.lucide.createIcons();
      }

    } catch (err) {
      console.error('[Dashboard] Error initializing map manager:', err);
    }
  }

  bindNearestLocationBtn() {
    const btn = document.getElementById('useNearestLocationBtn');
    if (btn) {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        this.detectAndApplyNearestLocation(true);
      });
    }
  }

  detectAndApplyNearestLocation(isManual = false) {
    const activeBadge = document.getElementById('activeLocationBadgeName');
    if (activeBadge) activeBadge.textContent = 'Locating GPS...';

    const headerBadge = document.getElementById('headerLocationName');
    if (headerBadge) headerBadge.textContent = 'Locating Nearest Station...';

    if ('geolocation' in navigator) {
      let settled = false;
      const geoSafetyTimer = !isManual && !this.currentLocation
        ? setTimeout(() => {
            if (!settled && !this.currentLocation) {
              settled = true;
              this.fallbackToDefaultLocation();
            }
          }, 5000)
        : null;

      navigator.geolocation.getCurrentPosition(
        async (pos) => {
          if (settled) return;
          settled = true;
          if (geoSafetyTimer) clearTimeout(geoSafetyTimer);
          const lat = pos.coords.latitude;
          const lon = pos.coords.longitude;
          try {
            const res = await fetch(`/api/location/reverse?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`);
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const rev = await res.json();
            const name = rev.name || 'My Location';
            const loc = {
              name,
              display_name: rev.display_name || `${name} (${lat.toFixed(2)}°, ${lon.toFixed(2)}°)`,
              lat,
              lon
            };
            this.selectLocation(loc);
          } catch {
            this.selectLocation({
              name: 'Nearest Location',
              display_name: `${lat.toFixed(3)}° N, ${lon.toFixed(3)}° E`,
              lat,
              lon
            });
          }
        },
        (err) => {
          if (settled) return;
          settled = true;
          if (geoSafetyTimer) clearTimeout(geoSafetyTimer);
          console.warn('Geolocation unavailable, falling back:', err.message);
          if (!this.currentLocation) {
            this.fallbackToDefaultLocation();
          } else {
            this.updateLocationLabels(this.currentLocation);
          }
        },
        { timeout: 8000, enableHighAccuracy: false, maximumAge: 300000 }
      );
    } else {
      this.fallbackToDefaultLocation();
    }
  }

  fallbackToDefaultLocation() {
    const defaultLoc = {
      name: 'Anand',
      display_name: 'Anand, Gujarat, India',
      lat: 22.5645,
      lon: 72.9289
    };
    this.selectLocation(defaultLoc);
  }

  loadSavedLocation() {
    try {
      const raw = localStorage.getItem(this.STORAGE_KEY_LOCATION);
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }

  saveLocation(loc) {
    try {
      localStorage.setItem(this.STORAGE_KEY_LOCATION, JSON.stringify(loc));
    } catch {}
  }

  async selectLocation(loc) {
    if (!loc || typeof loc.lat !== 'number' || typeof loc.lon !== 'number') return;
    this.currentLocation = loc;
    this.saveLocation(loc);

    this.updateLocationLabels(loc);

    const searchInput = document.getElementById('mapSearchInput');
    if (searchInput) searchInput.value = loc.name;

    if (this.mapManager) {
      const targetZoom = this.pendingMapFocus ? 15.2 : 13.5;
      this.mapManager.flyTo(loc.lon, loc.lat, targetZoom);
      this.mapManager.clearSearchMarker();
    }

    if (this.mapLayers) {
      this.mapLayers.setSearchedLocation(loc, null);
    }

    await this.fetchData(true);
    await this.fetchAndRenderForecast();
    if (document.getElementById('healthcareEmergencySection') || document.getElementById('urbanMapCanvas')) {
      const healthOpts = this.pendingMapFocus?.placeId && this.pendingMapFocus.placeId !== 'custom'
        ? { placeId: this.pendingMapFocus.placeId }
        : {
            placeId: 'custom',
            lat: loc.lat,
            lon: loc.lon,
            name: loc.display_name || loc.name
          };
      await this.fetchHealthcareNearby(healthOpts);
    }
    if (this.pendingMapFocus?.type === 'healthcare') {
      const f = this.pendingMapFocus;
      this.pendingMapFocus = null;
      this.mapLayers?.healthcareLayer?.focusFacility(f.id, {
        lat: f.lat,
        lon: f.lon,
        name: f.name
      });
    } else if (this.pendingMapFocus?.type === 'transit') {
      const f = this.pendingMapFocus;
      this.pendingMapFocus = null;
      this.mapManager?.flyTo(f.lon, f.lat, 15.0);
    }
  }

  updateLocationLabels(loc) {
    if (!loc) return;

    // Header badge
    const headerLoc = document.getElementById('headerLocationName');
    if (headerLoc) {
      headerLoc.textContent = loc.display_name || loc.name;
      headerLoc.title = loc.display_name || loc.name;
    }

    // Active pill in search bar
    const activePill = document.getElementById('activeLocationBadgeName');
    if (activePill) {
      activePill.textContent = loc.name;
      activePill.title = loc.display_name || loc.name;
    }

    // Page title
    const pageTitle = document.getElementById('pageTitle');
    if (pageTitle) {
      pageTitle.textContent = `${loc.name} - Smart City Weather & Atmospheric Telemetry`;
    }

    // Box 1 Weather
    const weatherSub = document.getElementById('weatherLocationSubtitle');
    if (weatherSub) weatherSub.textContent = loc.display_name || `${loc.name}, Telemetry Station`;

    const weatherTag = document.getElementById('weatherLocationTag');
    if (weatherTag) weatherTag.textContent = `Weather API • ${loc.name}`;

    const weatherLive = document.getElementById('weatherLiveTag');
    if (weatherLive) weatherLive.textContent = `${loc.name} Live`;

    // Box 2A Ephemeris
    const ephemSub = document.getElementById('ephemerisLocationSubtitle');
    if (ephemSub) ephemSub.textContent = `${loc.name} • Celestial Cycles`;

    // Box 2B Air Quality
    const airSub = document.getElementById('airLocationSubtitle');
    if (airSub) airSub.textContent = `${loc.name} • EPA Scale`;

    // Box 3 Traffic
    const trafficSub = document.getElementById('trafficLocationSubtitle');
    if (trafficSub) trafficSub.textContent = `${loc.name} Mobility & Arterial Flow`;

    const corridorsTitle = document.getElementById('trafficCorridorsTitle');
    if (corridorsTitle) {
      corridorsTitle.innerHTML = `
        <i data-lucide="map-pin" class="w-3.5 h-3.5 text-amber-400"></i>
        <span>Active ${escapeHtml(loc.name)} Transit Corridors</span>
      `;
    }

    // Map Subtitle & Center Coordinates
    const mapSub = document.getElementById('mapLocationSubtitle');
    if (mapSub) mapSub.textContent = `Spatial Telemetry Canvas • ${loc.name}`;

    const mapCoord = document.getElementById('mapCenterCoordText');
    if (mapCoord && typeof loc.lat === 'number' && typeof loc.lon === 'number') {
      mapCoord.textContent = `Center: ${loc.lat.toFixed(4)}° N, ${loc.lon.toFixed(4)}° E (${loc.name})`;
    }

    // Analysis
    const analysisSub = document.getElementById('analysisLocationSubtitle');
    if (analysisSub) analysisSub.textContent = `In-Depth Weather Telemetry • Urban Climate Insights • ${loc.name}`;

    const stationLoc = document.getElementById('analysisStationLocation');
    if (stationLoc) stationLoc.textContent = loc.display_name || `${loc.name} Telemetry Node`;

    const footerLoc = document.getElementById('footerLocationName');
    if (footerLoc) footerLoc.textContent = `Smart City Telemetry Platform • Active Node: ${loc.name}`;

    if (window.lucide) window.lucide.createIcons();
  }

  bindUnitToggle() {
    const toggleBtn = document.getElementById('tempUnitToggleBtn');
    if (toggleBtn) {
      toggleBtn.addEventListener('click', () => {
        this.isFahrenheit = !this.isFahrenheit;
        this.updateAllTemperatureDisplays();
        if (this.mapLayers && this.latestData) {
          this.mapLayers.updateAll(this.latestData, this.isFahrenheit, this.getAnalysisSnapshot());
        }
        if (this.mapManager) {
          this.mapManager.updateSearchMarkerUnit(this.isFahrenheit);
        }
      });
    }
  }

  bindRefreshBtn() {
    const btn = document.getElementById('manualRefreshBtn');
    if (btn) {
      btn.addEventListener('click', () => this.fetchData(true));
    }
  }

  startPolling() {
    // Auto-polling every 10s disabled per user preference; use manual refresh or location search.
    if (this.timerId) {
      clearInterval(this.timerId);
      this.timerId = null;
    }
  }

  async fetchData(isManual = false) {
    const refreshIcon = document.getElementById('refreshIcon');
    if (refreshIcon && isManual) refreshIcon.classList.add('animate-spin');

    try {
      let url = '/api/dashboard-data';
      if (this.currentLocation && typeof this.currentLocation.lat === 'number' && typeof this.currentLocation.lon === 'number') {
        url = `/api/location/weather?lat=${this.currentLocation.lat}&lon=${this.currentLocation.lon}&name=${encodeURIComponent(this.currentLocation.name || '')}`;
      }

      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const raw = await res.json();
      let unifiedData;
      if (raw.weather) {
        unifiedData = {
          success: true,
          cityWeather: raw.weather,
          airQuality: raw.airQuality,
          traffic: raw.traffic,
          astronomy: raw.astronomy,
          location: this.currentLocation
        };
      } else {
        unifiedData = raw;
      }

      this.latestData = unifiedData;
      this.renderDashboard(unifiedData);

      if (this.currentLocation) {
        this.updateLocationLabels(this.currentLocation);
        if (this.mapLayers) {
          this.mapLayers.setSearchedLocation(this.currentLocation, raw);
        }
      }

      await this.fetchAndRenderLiveNodes(unifiedData.liveNodes);
      if (unifiedData.parkingLots && this.mapLayers) {
        this.mapLayers.updateParkingLots(unifiedData.parkingLots);
      }
      if (unifiedData.securityStatus) {
        this.renderSecurityStatus(unifiedData.securityStatus);
      }
      if (unifiedData.transitFleet) {
        this.renderTransitFleet(unifiedData.transitFleet);
      }
      this.renderHealthcareHazardBanner(unifiedData);
      this.updateSyncTime();
    } catch (err) {
      console.error('Fetch error:', err);
      if (this.mapLayers && this.currentLocation) {
        this.mapLayers.setSearchedLocationError(this.currentLocation, 'Live telemetry temporarily unavailable.');
      }
    } finally {
      if (refreshIcon) refreshIcon.classList.remove('animate-spin');
    }
  }

  renderDashboard(data) {
    this.latestData = data;
    const weather = data.cityWeather || {};
    const air = data.airQuality || {};

    // =========================================================================
    // BOX 1: WEATHER CONDITIONS (TEMPERATURE, HUMIDITY & RAIN STRICTLY FROM WEATHER API)
    // =========================================================================
    if (typeof weather.temperature === 'number') {
      this.rawApiTempC = weather.temperature;
    }
    if (typeof weather.feelsLike === 'number') {
      this.rawHeatIndexC = weather.feelsLike;
    } else if (typeof weather.heatIndex === 'number') {
      this.rawHeatIndexC = weather.heatIndex;
    }
    if (typeof weather.minTemp === 'number') {
      this.rawMinTempC = weather.minTemp;
    }
    if (typeof weather.maxTemp === 'number') {
      this.rawMaxTempC = weather.maxTemp;
    }

    const humid = typeof weather.humidity === 'number' ? weather.humidity : 68.0;
    this.rawApiHumidity = humid;

    const humidValEl = document.getElementById('weatherHumidityVal');
    if (humidValEl) {
      humidValEl.textContent = humid.toFixed(1);
    }
    const humidBar = document.getElementById('weatherHumidityBar');
    if (humidBar) {
      humidBar.style.width = `${Math.min(Math.max(humid, 0), 100)}%`;
    }
    const humidStatus = document.getElementById('weatherHumidityStatus');
    if (humidStatus) {
      if (humid < 30) humidStatus.textContent = 'Dry Air';
      else if (humid <= 60) humidStatus.textContent = 'Optimal Comfort';
      else humidStatus.textContent = 'High Moisture';
    }

    // Rain & Precipitation Telemetry from Weather API
    const precipVal = weather.precipitation ?? weather.rain ?? 0.0;
    const rainProb = weather.rainProbability ?? (precipVal > 0 ? 95 : 20);
    const rainStatus = weather.rainStatus || (precipVal > 0 ? `${Number(precipVal).toFixed(1)} mm (Active Rain)` : '0.0 mm (No Active Rain)');

    const precipValEl = document.getElementById('weatherPrecipVal');
    if (precipValEl) precipValEl.textContent = `${Number(precipVal).toFixed(1)}`;

    const rainProbEl = document.getElementById('weatherRainProbVal');
    if (rainProbEl) rainProbEl.textContent = `${rainProb}%`;

    const rainStatusEl = document.getElementById('weatherRainStatus');
    if (rainStatusEl) {
      rainStatusEl.textContent = rainStatus;
      if (precipVal > 0) {
        rainStatusEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded bg-blue-500/20 text-blue-300 border border-blue-500/40 animate-pulse';
      } else if (rainProb >= 50) {
        rainStatusEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded bg-cyan-500/10 text-cyan-400 border border-cyan-500/20';
      } else {
        rainStatusEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20';
      }
    }

    const rainBarEl = document.getElementById('weatherRainBar');
    if (rainBarEl) {
      rainBarEl.style.width = `${Math.min(Math.max(rainProb, 5), 100)}%`;
    }

    // Atmospheric Telemetry (Anand Weather API)
    const condTextEl = document.getElementById('weatherConditionText');
    if (condTextEl) condTextEl.textContent = weather.condition || 'Partly Cloudy';

    const iconImg = document.getElementById('weatherConditionIcon');
    if (iconImg && weather.icon && /^https:\/\//i.test(String(weather.icon))) {
      iconImg.src = String(weather.icon);
      iconImg.alt = weather.condition || 'Weather';
      iconImg.classList.remove('hidden');
    }

    const windSpeedEl = document.getElementById('weatherWindSpeed');
    if (windSpeedEl) windSpeedEl.textContent = `${weather.windSpeed ?? 16} km/h`;

    const windDirEl = document.getElementById('weatherWindDir');
    if (windDirEl) windDirEl.textContent = `${weather.windDirection ?? 'W'} (${weather.windDegree ?? 266}°)`;

    const compassNeedle = document.getElementById('weatherCompassNeedle');
    if (compassNeedle && typeof weather.windDegree === 'number') {
      compassNeedle.style.transform = `rotate(${weather.windDegree}deg)`;
    }

    const pressureEl = document.getElementById('weatherPressure');
    if (pressureEl) pressureEl.textContent = `${weather.pressure ?? 1011} hPa`;

    const uvEl = document.getElementById('weatherUv');
    if (uvEl) uvEl.textContent = typeof weather.uvIndex === 'number' ? `UV ${weather.uvIndex}` : 'UV --';

    const visEl = document.getElementById('weatherVisibility');
    if (visEl) visEl.textContent = typeof weather.visibility === 'number' ? `${weather.visibility} km` : '-- km';

    // =========================================================================
    // BOX 2: AIR QUALITY (RADIAL RING & POLLUTANTS)
    // =========================================================================
    const aqi = air.aqi ?? 43;
    const aqiScoreEl = document.getElementById('airAqiScore');
    if (aqiScoreEl) aqiScoreEl.textContent = aqi;

    const aqiStatusEl = document.getElementById('airAqiStatus');
    if (aqiStatusEl) aqiStatusEl.textContent = air.status || 'GOOD';

    // SVG Circular Ring: circumference = 251.2
    const aqiCircleRing = document.getElementById('aqiCircleRing');
    if (aqiCircleRing) {
      const maxAqi = 200;
      const progress = Math.min(aqi / maxAqi, 1);
      const dashoffset = 251.2 * (1 - progress);
      aqiCircleRing.style.strokeDashoffset = dashoffset;
    }

    const pm25El = document.getElementById('airPm25');
    if (pm25El) pm25El.textContent = `${air.pm25 ?? 17.9} µg/m³`;

    const pm10El = document.getElementById('airPm10');
    if (pm10El) pm10El.textContent = `${air.pm10 ?? 39.1} µg/m³`;

    const no2El = document.getElementById('airNo2');
    if (no2El) no2El.textContent = `${air.no2 ?? 5.8} µg/m³`;

    const o3El = document.getElementById('airO3');
    if (o3El) o3El.textContent = `${air.o3 ?? 38} µg/m³`;

    const coEl = document.getElementById('airCo');
    if (coEl) coEl.textContent = `${air.co ?? 123} µg/m³`;

    const so2El = document.getElementById('airSo2');
    if (so2El) so2El.textContent = `${air.so2 ?? 9.6} µg/m³`;

    // =========================================================================
    // BOX 2A: SOLAR & LUNAR EPHEMERIS (SUNRISE, SUNSET, MOON CYCLE & MOONRISE)
    // =========================================================================
    this.renderEphemerisBox(data.astronomy, weather);

    // =========================================================================
    // BOX 3: URBAN TRAFFIC & MOBILITY (TOMTOM API / ANAND TRAFFIC)
    // =========================================================================
    const traffic = data.traffic || {};
    this.renderTrafficBox(traffic);

    // =========================================================================
    // BOX 4: IN-DEPTH TELEMETRY & CLIMATE ANALYSIS
    // =========================================================================
    this.computeAndRenderAnalysis(weather, air, traffic);
    this.updatePollutantChart(air);

    // =========================================================================
    // PHASE 8: SYNCHRONIZE SPATIAL TELEMETRY ON URBAN MAP (SINGLE 10s POLL HOOK)
    // =========================================================================
    if (this.mapLayers) {
      this.mapLayers.updateAll(data, this.isFahrenheit, this.getAnalysisSnapshot());
    }
    if (this.weatherFx) {
      this.weatherFx.update(weather, Boolean(data?.firebaseSensor?.rain?.isRaining));
    }

    // Refresh icons
    if (window.lucide) window.lucide.createIcons();
  }

  /**
   * Render Solar & Lunar Ephemeris Box
   * Displays Sunrise, Sunset, Solar Noon, Daylight Duration/Progress,
   * Lunar Cycle Day (0-29.5), Moon Phase, Illumination %, Moonrise & Moonset
   */
  renderEphemerisBox(astronomy, weather) {
    const astro = astronomy || this.computeClientEphemeris(new Date());

    const sunriseEl = document.getElementById('ephemerisSunrise');
    if (sunriseEl && astro.sunrise) sunriseEl.textContent = astro.sunrise;

    const sunsetEl = document.getElementById('ephemerisSunset');
    if (sunsetEl && astro.sunset) sunsetEl.textContent = astro.sunset;

    const solarNoonEl = document.getElementById('ephemerisSolarNoon');
    if (solarNoonEl && astro.solarNoon) solarNoonEl.textContent = `Solar Noon: ${astro.solarNoon}`;

    const daylightDurEl = document.getElementById('ephemerisDaylightDuration');
    if (daylightDurEl && astro.daylightDuration) daylightDurEl.textContent = astro.daylightDuration;

    const daylightStatusEl = document.getElementById('ephemerisDaylightStatus');
    if (daylightStatusEl) {
      const pct = astro.daylightPercent ?? 54;
      daylightStatusEl.textContent = `${pct}% Daylight elapsed`;
    }

    const daylightBar = document.getElementById('ephemerisDaylightBar');
    if (daylightBar) {
      const pct = Math.max(0, Math.min(100, astro.daylightPercent ?? 54));
      daylightBar.style.width = `${pct}%`;
    }

    // Lunar Metrics
    const lunar = astro.lunar || {};
    const moonIconEl = document.getElementById('ephemerisMoonIcon');
    if (moonIconEl && lunar.phaseIcon) moonIconEl.textContent = lunar.phaseIcon;

    const moonPhaseEl = document.getElementById('ephemerisMoonPhase');
    if (moonPhaseEl && lunar.phaseName) moonPhaseEl.textContent = lunar.phaseName;

    const moonCycleDayEl = document.getElementById('ephemerisMoonCycleDay');
    if (moonCycleDayEl && typeof lunar.cycleDay !== 'undefined') {
      moonCycleDayEl.textContent = `Day ${lunar.cycleDay} of 29.5`;
    }

    const moonIllumEl = document.getElementById('ephemerisMoonIllumination');
    if (moonIllumEl && typeof lunar.illumination !== 'undefined') {
      moonIllumEl.textContent = `${lunar.illumination}% Illuminated Face`;
    }

    const synodicProgEl = document.getElementById('ephemerisSynodicProgress');
    if (synodicProgEl && lunar.phaseIndex) {
      synodicProgEl.textContent = `Phase ${lunar.phaseIndex} / 8`;
    }

    const moonriseEl = document.getElementById('ephemerisMoonrise');
    if (moonriseEl && lunar.moonrise) moonriseEl.textContent = lunar.moonrise;

    const moonsetEl = document.getElementById('ephemerisMoonset');
    if (moonsetEl && lunar.moonset) moonsetEl.textContent = lunar.moonset;

    const moonBar = document.getElementById('ephemerisMoonCycleBar');
    if (moonBar) {
      const cyclePct = Math.max(1, Math.min(100, lunar.cyclePercent ?? Math.round(((lunar.cycleDay || 1) / 29.5) * 100)));
      moonBar.style.width = `${cyclePct}%`;
    }
  }

  computeClientEphemeris(date = new Date()) {
    const refNewMoon = new Date(Date.UTC(2024, 0, 11, 11, 57, 0));
    const synodicMonth = 29.53058867;
    const diffDays = (date.getTime() - refNewMoon.getTime()) / (1000 * 60 * 60 * 24);
    const cycleDays = ((diffDays % synodicMonth) + synodicMonth) % synodicMonth;
    const phaseFraction = cycleDays / synodicMonth;
    const illumination = Math.round((1 - Math.cos(phaseFraction * 2 * Math.PI)) / 2 * 100);

    let phaseName = 'New Moon';
    let phaseIcon = '🌑';
    let phaseIndex = 1;

    if (cycleDays < 1.845) { phaseName = 'New Moon'; phaseIcon = '🌑'; phaseIndex = 1; }
    else if (cycleDays < 7.382) { phaseName = 'Waxing Crescent'; phaseIcon = '🌒'; phaseIndex = 2; }
    else if (cycleDays < 9.228) { phaseName = 'First Quarter'; phaseIcon = '🌓'; phaseIndex = 3; }
    else if (cycleDays < 14.765) { phaseName = 'Waxing Gibbous'; phaseIcon = '🌔'; phaseIndex = 4; }
    else if (cycleDays < 16.610) { phaseName = 'Full Moon'; phaseIcon = '🌕'; phaseIndex = 5; }
    else if (cycleDays < 22.147) { phaseName = 'Waning Gibbous'; phaseIcon = '🌖'; phaseIndex = 6; }
    else if (cycleDays < 23.993) { phaseName = 'Last Quarter'; phaseIcon = '🌗'; phaseIndex = 7; }
    else { phaseName = 'Waning Crescent'; phaseIcon = '🌘'; phaseIndex = 8; }

    const baseMoonriseHour = 6.4;
    const moonriseFloat = (baseMoonriseHour + (cycleDays * 0.813)) % 24;
    const mrH = Math.floor(moonriseFloat);
    const mrM = Math.floor((moonriseFloat - mrH) * 60);

    const moonsetFloat = (moonriseFloat + 12.4) % 24;
    const msH = Math.floor(moonsetFloat);
    const msM = Math.floor((moonsetFloat - msH) * 60);

    const format12h = (h, m) => {
      const ampm = h >= 12 ? 'PM' : 'AM';
      const h12 = h % 12 === 0 ? 12 : h % 12;
      return `${String(h12).padStart(2, '0')}:${String(m).padStart(2, '0')} ${ampm}`;
    };

    return {
      sunrise: '06:24 AM',
      sunset: '06:44 PM',
      solarNoon: '12:34 PM',
      daylightDuration: '12h 20m',
      daylightPercent: 54,
      lunar: {
        cycleDay: Math.round(cycleDays * 10) / 10,
        totalCycleDays: 29.5,
        cyclePercent: Math.max(1, Math.round((cycleDays / synodicMonth) * 100)),
        illumination,
        phaseName,
        phaseIcon,
        phaseIndex,
        moonrise: format12h(mrH, mrM),
        moonset: format12h(msH, msM)
      }
    };
  }

  /**
   * Render Urban Traffic & Mobility Telemetry (TomTom Flow API / Anand Arterials)
   */
  renderTrafficBox(traffic) {
    const isReal = traffic && traffic.isRealData !== false && traffic.configured !== false;
    const curSpeed = (traffic && traffic.currentSpeed != null) ? traffic.currentSpeed : '--';
    const freeSpeed = (traffic && traffic.freeFlowSpeed != null) ? traffic.freeFlowSpeed : '--';
    const congestion = (traffic && traffic.congestionIndex != null && isReal) ? traffic.congestionIndex : 0;
    const statusText = (traffic && traffic.status) || (isReal ? 'Smooth Flow' : 'Awaiting Mappls Key');

    this.setText('trafficCurrentSpeed', curSpeed);
    this.setText('trafficFreeFlowSpeed', isReal && traffic.freeFlowSpeed != null ? `Baseline: ${freeSpeed} km/h` : 'Baseline: -- km/h');
    this.setText('trafficStatusText', statusText);
    this.setText('trafficCongestionVal', isReal && traffic.congestionIndex != null ? `${congestion}%` : '--%');
    this.setText('trafficCongestionLabel', statusText.toUpperCase());

    const efficiencyText = !isReal ? 'Awaiting Key' : (congestion <= 30 ? 'Optimal' : (congestion <= 50 ? 'Moderate' : 'Constrained'));
    this.setText('trafficEfficiencyText', efficiencyText);

    // Circular Congestion Ring (Circumference: 251.2)
    const trafficCircleRing = document.getElementById('trafficCircleRing');
    if (trafficCircleRing) {
      const progress = isReal ? Math.min(congestion / 100, 1) : 0;
      const dashoffset = 251.2 * (1 - progress);
      trafficCircleRing.style.strokeDashoffset = dashoffset;
    }

    const delaySec = traffic?.delaySeconds ?? 0;
    this.setText('trafficDelayVal', isReal ? (delaySec > 0 ? `+${delaySec} sec` : '0 sec') : '--');
    this.setText('trafficConfidenceVal', isReal ? `${traffic.confidence ?? 95}%` : '--');

    // Incidents & road closures display
    const incidentsCount = traffic?.incidentsCount ?? 0;
    const hasClosure = Boolean(traffic?.roadClosure);
    let incidentsText = '0 Alerts';
    if (hasClosure) {
      incidentsText = `Closure (${incidentsCount})`;
    } else if (incidentsCount > 0) {
      incidentsText = `${incidentsCount} Incidents`;
    } else if (!isReal) {
      incidentsText = '--';
    }
    this.setText('trafficIncidentsVal', incidentsText);

    // Status Badge Styling
    const statusBadge = document.getElementById('trafficStatusBadge');
    if (statusBadge) {
      if (hasClosure) {
        statusBadge.className = 'px-2.5 py-0.5 text-xs font-semibold bg-rose-500/10 text-rose-400 border border-rose-500/20 rounded-full flex items-center gap-1.5';
      } else if (!isReal) {
        statusBadge.className = 'px-2.5 py-0.5 text-xs font-semibold bg-amber-500/10 text-amber-400 border border-amber-500/20 rounded-full flex items-center gap-1.5';
      } else if (congestion <= 25) {
        statusBadge.className = 'px-2.5 py-0.5 text-xs font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 rounded-full flex items-center gap-1.5';
      } else if (congestion <= 45) {
        statusBadge.className = 'px-2.5 py-0.5 text-xs font-semibold bg-amber-500/10 text-amber-400 border border-amber-500/20 rounded-full flex items-center gap-1.5';
      } else {
        statusBadge.className = 'px-2.5 py-0.5 text-xs font-semibold bg-rose-500/10 text-rose-400 border border-rose-500/20 rounded-full flex items-center gap-1.5';
      }
    }

    // Dynamic Corridors List
    const corridorsList = document.getElementById('trafficCorridorsList');
    if (corridorsList) {
      if (Array.isArray(traffic?.corridors) && traffic.corridors.length > 0) {
        corridorsList.innerHTML = traffic.corridors.map(c => `
          <div class="p-2.5 rounded-lg bg-dark-950/80 border border-slate-800 flex items-center justify-between">
            <div class="truncate mr-2">
              <div class="text-xs font-semibold text-slate-200 truncate">${escapeHtml(c.name)}</div>
              <div class="text-[10px] ${(c.status || '').includes('Smooth') || (c.status || '').includes('Free') || (c.status || '').includes('Rapid') ? 'text-emerald-400' : ((c.status || '').includes('Heavy') || (c.status || '').includes('Closure') ? 'text-rose-400' : 'text-amber-400')} font-mono">${escapeHtml(c.status || 'Normal Flow')}</div>
            </div>
            <div class="text-right shrink-0">
              <div class="text-xs font-bold font-mono text-white">${c.speed} km/h</div>
              <div class="text-[9px] text-slate-500 font-mono">Free: ${c.freeFlow} km/h</div>
            </div>
          </div>
        `).join('');
      } else if (!isReal && traffic?.configured === false) {
        corridorsList.innerHTML = `
          <div class="p-3 rounded-lg bg-dark-950/80 border border-slate-800 text-center">
            <div class="text-xs text-amber-400 font-semibold mb-1">Mappls Traffic API Setup</div>
            <div class="text-[10px] text-slate-400 leading-relaxed">
              Add your Mappls credentials (<span class="text-sky-300 font-mono font-semibold">MAPPLS_CLIENT_ID</span> &amp; <span class="text-sky-300 font-mono font-semibold">MAPPLS_CLIENT_SECRET</span> or <span class="text-sky-300 font-mono font-semibold">MAPPLS_REST_API_KEY</span>) to local <span class="text-amber-300 font-mono">.env</span> to stream live Indian traffic flow and incidents.
            </div>
          </div>
        `;
      } else {
        corridorsList.innerHTML = `
          <div class="p-3 rounded-lg bg-dark-950/80 border border-slate-800 text-center">
            <div class="text-xs text-emerald-400 font-semibold mb-1">Live Road Network Clear</div>
            <div class="text-[10px] text-slate-400">Mappls reports smooth, optimal traffic flow across monitored routes.</div>
          </div>
        `;
      }
    }
  }

  /**
   * Deep Analysis computations for Temperature & Humidity (Weather API data)
   */
  computeAndRenderAnalysis(weather, air) {
    const temp = this.rawApiTempC;
    const humidity = this.rawApiHumidity;
    const windSpeed = weather.windSpeed ?? 16;
    const pressure = weather.pressure ?? 1011;
    const aqi = air.aqi ?? 43;

    // 1. Dew Point Formula: Tdew = T - ((100 - RH) / 5)
    this.rawDewPointC = temp - ((100 - humidity) / 5);

    // 2. Heat Index / RealFeel Apparent Temperature Approximation
    const vaporPressure = (humidity / 100) * 6.105 * Math.exp((17.27 * temp) / (237.7 + temp));
    this.rawHeatIndexC = temp + (0.33 * (vaporPressure - 10));
    if (isNaN(this.rawHeatIndexC)) this.rawHeatIndexC = temp + 1.2;

    // 3. Humidity Reading in Box 3
    this.setText('analysisHumidReading', `${humidity.toFixed(1)}%`);

    // 4. Status Badges for Temperature and Humidity Comfort
    const tempStatusEl = document.getElementById('analysisTempStatus');
    if (tempStatusEl) {
      if (temp < 18) {
        tempStatusEl.textContent = 'Cool / Brisk';
        tempStatusEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded bg-sky-500/10 text-sky-400 border border-sky-500/20';
      } else if (temp <= 28) {
        tempStatusEl.textContent = 'Optimal Comfort';
        tempStatusEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20';
      } else if (temp <= 35) {
        tempStatusEl.textContent = 'Warm / Mild Heat';
        tempStatusEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded bg-amber-500/10 text-amber-400 border border-amber-500/20';
      } else {
        tempStatusEl.textContent = 'High Heat Caution';
        tempStatusEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded bg-rose-500/10 text-rose-400 border border-rose-500/20';
      }
    }

    const humidStatusEl = document.getElementById('analysisHumidStatus');
    if (humidStatusEl) {
      if (humidity < 30) {
        humidStatusEl.textContent = 'Dry / Arid';
        humidStatusEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded bg-amber-500/10 text-amber-400 border border-amber-500/20';
      } else if (humidity <= 60) {
        humidStatusEl.textContent = 'Optimal Moisture';
        humidStatusEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded bg-sky-500/10 text-sky-400 border border-sky-500/20';
      } else {
        humidStatusEl.textContent = 'Muggy / High Moisture';
        humidStatusEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded bg-indigo-500/10 text-indigo-400 border border-indigo-500/20';
      }
    }

    // 5. Humidity Evaporative Cooling Potential (Higher is better for human comfort)
    const evapScore = Math.max(10, Math.min(98, Math.round(100 - (humidity * 0.4))));
    const evapScoreEl = document.getElementById('analysisEvapScore');
    if (evapScoreEl) evapScoreEl.textContent = `${evapScore}%`;

    const evapBarEl = document.getElementById('analysisEvapBar');
    if (evapBarEl) evapBarEl.style.width = `${evapScore}%`;

    // 6. Update visual spectrum markers
    const tempSpectrumMarker = document.getElementById('analysisTempSpectrumMarker');
    if (tempSpectrumMarker) {
      // Scale from 10°C (0%) to 45°C (100%)
      const pct = Math.min(Math.max(((temp - 10) / 35) * 100, 4), 96);
      tempSpectrumMarker.style.left = `${pct}%`;
    }

    const humidSpectrumMarker = document.getElementById('analysisHumidSpectrumMarker');
    if (humidSpectrumMarker) {
      // Scale from 0% to 100%
      const pct = Math.min(Math.max(humidity, 4), 96);
      humidSpectrumMarker.style.left = `${pct}%`;
    }

    // 7. Update All Temperature Displays (Box 1 + Box 3)
    this.updateAllTemperatureDisplays();

    // 8. Urban Environmental Score + Visual Metrics (computed from live telemetry)
    this.renderUrbanScorecard(aqi, windSpeed, pressure);
  }

  /**
   * Renders the Urban Environmental Scorecard visually:
   * - SVG ring + progress bar for composite score
   * - AQI, Wind, Barometer metric bars
   * - Grade badge, label, recommendation text
   * All values are live and change with searched location.
   */
  renderUrbanScorecard(aqi, windSpeed, pressure) {
    // ── Compute sub-scores (0–100, higher = better) ──────────────────────────
    // AQI sub-score: 0 = worst (300 AQI), 100 = best (0 AQI)
    const aqiCapped = Math.max(0, Math.min(300, aqi || 50));
    const aqiSubScore = Math.round(Math.max(0, 100 - (aqiCapped / 3)));

    // Wind sub-score: optimal 8–25 km/h gets highest points
    const wsp = windSpeed || 10;
    let windSubScore;
    if (wsp >= 8 && wsp <= 25) windSubScore = 100;
    else if (wsp < 8) windSubScore = Math.round(40 + (wsp / 8) * 60);
    else windSubScore = Math.round(Math.max(30, 100 - ((wsp - 25) * 2)));

    // Baro sub-score: 1013 hPa = peak stability, degrade ±30 hPa
    const baroBase = 1013;
    const baroDelta = Math.abs((pressure || 1013) - baroBase);
    const baroSubScore = Math.round(Math.max(20, 100 - (baroDelta * 2.5)));

    // Composite score (weighted: AQI 50%, Wind 25%, Baro 25%)
    const score = Math.round((aqiSubScore * 0.50) + (windSubScore * 0.25) + (baroSubScore * 0.25));

    // ── Grade & labels ────────────────────────────────────────────────────────
    let grade, gradeCls, label, labelCls, outdoor, outdoor_cls, resp, resp_cls;
    if (score >= 85) {
      grade = 'Optimal Grade A'; gradeCls = 'text-emerald-400 bg-emerald-500/10 border-emerald-500/20';
      label = 'Excellent Habitability'; labelCls = 'text-emerald-400';
      outdoor = 'Recommended'; outdoor_cls = 'text-emerald-400';
      resp = 'Minimal'; resp_cls = 'text-emerald-400';
    } else if (score >= 70) {
      grade = 'Good Grade B'; gradeCls = 'text-sky-400 bg-sky-500/10 border-sky-500/20';
      label = 'Good Urban Comfort'; labelCls = 'text-sky-400';
      outdoor = 'Generally Safe'; outdoor_cls = 'text-sky-400';
      resp = 'Low'; resp_cls = 'text-sky-400';
    } else if (score >= 50) {
      grade = 'Moderate Grade C'; gradeCls = 'text-amber-400 bg-amber-500/10 border-amber-500/20';
      label = 'Moderate Conditions'; labelCls = 'text-amber-400';
      outdoor = 'Moderate Caution'; outdoor_cls = 'text-amber-400';
      resp = 'Moderate'; resp_cls = 'text-amber-400';
    } else {
      grade = 'Poor Grade D'; gradeCls = 'text-rose-400 bg-rose-500/10 border-rose-500/20';
      label = 'Poor Air & Stability'; labelCls = 'text-rose-400';
      outdoor = 'Not Recommended'; outdoor_cls = 'text-rose-400';
      resp = 'High – Use Mask'; resp_cls = 'text-rose-400';
    }

    // AQI chip colour
    let aqiChip, aqiChipCls;
    if (aqiCapped <= 50) {
      aqiChip = 'Good'; aqiChipCls = 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20';
    } else if (aqiCapped <= 100) {
      aqiChip = 'Moderate'; aqiChipCls = 'bg-amber-500/10 text-amber-400 border-amber-500/20';
    } else if (aqiCapped <= 150) {
      aqiChip = 'Sensitive'; aqiChipCls = 'bg-orange-500/10 text-orange-400 border-orange-500/20';
    } else {
      aqiChip = 'Unhealthy'; aqiChipCls = 'bg-rose-500/10 text-rose-400 border-rose-500/20';
    }

    // Wind chip
    let windChip, windChipCls;
    if (windSubScore >= 85) {
      windChip = 'Active'; windChipCls = 'bg-teal-500/10 text-teal-400 border-teal-500/20';
    } else if (windSubScore >= 55) {
      windChip = 'Mild'; windChipCls = 'bg-sky-500/10 text-sky-400 border-sky-500/20';
    } else {
      windChip = 'Calm'; windChipCls = 'bg-slate-500/10 text-slate-400 border-slate-500/20';
    }

    // Baro chip
    let baroChip, baroChipCls;
    if (baroSubScore >= 80) {
      baroChip = 'Stable'; baroChipCls = 'bg-sky-500/10 text-sky-400 border-sky-500/20';
    } else if (baroSubScore >= 55) {
      baroChip = 'Variable'; baroChipCls = 'bg-amber-500/10 text-amber-400 border-amber-500/20';
    } else {
      baroChip = 'Unstable'; baroChipCls = 'bg-rose-500/10 text-rose-400 border-rose-500/20';
    }

    // ── SVG Ring: stroke-dashoffset = circumference * (1 - score/100) ────────
    const circumference = 201.06;
    const ringOffset = circumference * (1 - score / 100);

    // ── DOM Updates ───────────────────────────────────────────────────────────
    const setEl = (id, prop, val) => {
      const el = document.getElementById(id);
      if (!el) return;
      if (prop === 'text') el.textContent = val;
      else if (prop === 'html') el.innerHTML = val;
      else el[prop] = val;
    };
    const setClass = (id, cls) => {
      const el = document.getElementById(id);
      if (el) el.className = `text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${cls}`;
    };

    // Score ring & bar
    const ring = document.getElementById('urbanScoreRing');
    if (ring) ring.style.strokeDashoffset = ringOffset.toFixed(2);
    setEl('urbanScoreValue', 'text', String(score));
    setEl('urbanScoreBar', 'style', `width:${score}%`);

    // Grade badge
    const badge = document.getElementById('urbanScoreGradeBadge');
    if (badge) {
      badge.textContent = grade;
      badge.className = `text-[10px] font-mono px-2 py-0.5 rounded border ${gradeCls}`;
    }

    // Label
    const lbl = document.getElementById('urbanScoreLabel');
    if (lbl) { lbl.textContent = label; lbl.className = `text-sm font-bold mb-1 ${labelCls}`; }

    const sub = document.getElementById('urbanScoreSubtext');
    if (sub) sub.textContent = `AQI ${aqiCapped} · Wind ${wsp} km/h · ${pressure || 1013} hPa`;

    // AQI row
    setEl('urbanAqiVal', 'text', String(aqiCapped));
    const aqiBarPct = Math.min(100, Math.round((aqiCapped / 300) * 100));
    setEl('urbanAqiBar', 'style', `width:${aqiBarPct}%`);
    // AQI bar colour
    const aqiBarEl = document.getElementById('urbanAqiBar');
    if (aqiBarEl) {
      if (aqiCapped <= 50) aqiBarEl.className = 'h-full rounded-full transition-all duration-700 bg-gradient-to-r from-emerald-400 to-teal-400';
      else if (aqiCapped <= 100) aqiBarEl.className = 'h-full rounded-full transition-all duration-700 bg-gradient-to-r from-amber-400 to-yellow-400';
      else aqiBarEl.className = 'h-full rounded-full transition-all duration-700 bg-gradient-to-r from-rose-400 to-red-500';
    }
    const aqiChipEl = document.getElementById('urbanAqiChip');
    if (aqiChipEl) { aqiChipEl.textContent = aqiChip; aqiChipEl.className = `text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${aqiChipCls}`; }

    // Wind row
    const windBarPct = Math.min(100, Math.round((wsp / 60) * 100));
    setEl('urbanWindVal', 'text', `${wsp} km/h`);
    setEl('urbanWindBar', 'style', `width:${windBarPct}%`);
    const windChipEl = document.getElementById('urbanWindChip');
    if (windChipEl) { windChipEl.textContent = windChip; windChipEl.className = `text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${windChipCls}`; }

    // Baro row
    const p = pressure || 1013;
    const baroBarPct = Math.min(100, Math.round(Math.max(0, (p - 970) / 60) * 100));
    setEl('urbanBaroVal', 'text', `${p} hPa`);
    setEl('urbanBaroBar', 'style', `width:${baroBarPct}%`);
    const baroChipEl = document.getElementById('urbanBaroChip');
    if (baroChipEl) { baroChipEl.textContent = baroChip; baroChipEl.className = `text-[10px] font-mono font-bold px-1.5 py-0.5 rounded border ${baroChipCls}`; }

    // Footer recommendations
    const outdoorEl = document.getElementById('urbanOutdoorRec');
    if (outdoorEl) { outdoorEl.textContent = outdoor; outdoorEl.className = outdoor_cls; }
    const respEl = document.getElementById('urbanRespRisk');
    if (respEl) { respEl.textContent = resp; respEl.className = resp_cls; }
  }

  getAnalysisSnapshot() {
    return {
      dewPointC: this.rawDewPointC,
      heatIndexC: this.rawHeatIndexC,
      minTempC: this.rawMinTempC,
      maxTempC: this.rawMaxTempC
    };
  }

  /**
   * Converts and updates all temperature fields across Box 1 and Box 3
   */
  updateAllTemperatureDisplays() {
    const toggleBtn = document.getElementById('tempUnitToggleBtn');

    if (this.isFahrenheit) {
      const fTemp = (this.rawApiTempC * 9 / 5) + 32;
      const fDew = (this.rawDewPointC * 9 / 5) + 32;
      const fHeatIndex = (this.rawHeatIndexC * 9 / 5) + 32;
      const fMin = (this.rawMinTempC * 9 / 5) + 32;
      const fMax = (this.rawMaxTempC * 9 / 5) + 32;

      // Box 1 Temperature (Weather API)
      this.setText('weatherTempVal', fTemp.toFixed(1));
      this.setText('weatherTempUnit', '°F');
      this.setText('weatherFeelsLikeVal', `${fHeatIndex.toFixed(1)} °F`);
      this.setText('weatherMinMaxVal', `${fMin.toFixed(0)}° – ${fMax.toFixed(0)}°F`);

      // Box 3: Temperature Deep Analysis Fields
      this.setText('analysisTempReading', `${fTemp.toFixed(1)} °F`);
      this.setText('analysisHeatIndexVal', `${fHeatIndex.toFixed(1)} °F`);
      this.setText('analysisTempRange', `${fMin.toFixed(0)}°F – ${fMax.toFixed(0)}°F`);
      this.setText('analysisDewPointVal', `${fDew.toFixed(1)} °F`);

      if (toggleBtn) {
        toggleBtn.innerHTML = `<i data-lucide="refresh-cw" class="w-3.5 h-3.5 text-sky-400"></i><span>Switch to °C</span>`;
        toggleBtn.title = 'Click to switch back to Celsius (°C)';
        toggleBtn.className = 'px-2.5 py-1 text-xs font-semibold rounded-lg bg-sky-500/20 text-sky-300 border border-sky-500/40 hover:bg-sky-500/30 transition cursor-pointer flex items-center gap-1.5 shadow-sm';
      }
    } else {
      // Box 1 Temperature (Weather API)
      this.setText('weatherTempVal', this.rawApiTempC.toFixed(1));
      this.setText('weatherTempUnit', '°C');
      this.setText('weatherFeelsLikeVal', `${this.rawHeatIndexC.toFixed(1)} °C`);
      this.setText('weatherMinMaxVal', `${this.rawMinTempC.toFixed(0)}° – ${this.rawMaxTempC.toFixed(0)}°C`);

      // Box 3: Temperature Deep Analysis Fields
      this.setText('analysisTempReading', `${this.rawApiTempC.toFixed(1)} °C`);
      this.setText('analysisHeatIndexVal', `${this.rawHeatIndexC.toFixed(1)} °C`);
      this.setText('analysisTempRange', `${this.rawMinTempC.toFixed(0)}°C – ${this.rawMaxTempC.toFixed(0)}°C`);
      this.setText('analysisDewPointVal', `${this.rawDewPointC.toFixed(1)} °C`);

      if (toggleBtn) {
        toggleBtn.innerHTML = `<i data-lucide="refresh-cw" class="w-3.5 h-3.5 text-sky-400"></i><span>Switch to °F</span>`;
        toggleBtn.title = 'Click to convert to Fahrenheit (°F)';
        toggleBtn.className = 'px-2.5 py-1 text-xs font-semibold rounded-lg bg-dark-800 text-slate-300 border border-slate-700 hover:border-sky-500 hover:text-white transition cursor-pointer flex items-center gap-1.5 shadow-sm';
      }
    }

    if (this.forecastState?.latestPayload && this.forecastState.module === 'temperature') {
      this.renderForecastPayload(this.forecastState.latestPayload);
    }
    if (this.realtimeState?.latestSummary) {
      this.renderRealtimeSummary(this.realtimeState.latestSummary);
    }

    if (window.lucide) window.lucide.createIcons();
  }

  setText(id, text) {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  }

  async fetchAndRenderLiveNodes(preloaded = null) {
    try {
      let payload = preloaded;
      if (!payload) {
        const res = await fetch('/api/nodes/live', { cache: 'no-store' });
        if (res.ok) payload = await res.json();
      }
      if (payload && Array.isArray(payload.nodes)) {
        const badge = document.getElementById('espNodesCountBadge');
        if (badge) badge.textContent = String(payload.nodes.length);
        if (this.mapLayers) {
          this.mapLayers.updateLiveNodes(payload);
        }
      }
    } catch (err) {
      console.warn('[Dashboard] Live ESP nodes fetch error:', err.message);
    }
  }

  /**
   * Watches <html class="light-theme"> and updates legend, tick, grid, and
   * tooltip colors on every Chart.js instance in weather-dashboard.js.
   */
  initChartThemeObserver() {
    if (this._chartThemeObserver) return;
    this._chartThemeObserver = new MutationObserver(() => {
      this.applyAllChartsTheme();
    });
    this._chartThemeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class']
    });
  }

  applyAllChartsTheme() {
    const isLight = document.documentElement.classList.contains('light-theme');
    const legendColor = isLight ? '#1e293b' : '#cbd5e1';
    const tickColor = isLight ? '#334155' : '#94a3b8';
    const gridColor = isLight ? 'rgba(15, 23, 42, 0.10)' : 'rgba(148, 163, 184, 0.14)';
    const tooltipBg = isLight ? 'rgba(255, 255, 255, 0.98)' : 'rgba(15, 23, 42, 0.96)';
    const tooltipTitle = isLight ? '#0f172a' : '#f8fafc';
    const tooltipBody = isLight ? '#334155' : '#cbd5e1';
    const tooltipBorder = isLight ? '#cbd5e1' : '#334155';

    const charts = [
      this.pollutantChart,
      this.forecastChart,
      this.parkingLatencyChart,
      this.secAcoChart,
      this.secMetricsChart
    ].filter(Boolean);

    charts.forEach((chart) => {
      if (chart.options.plugins?.legend?.labels) {
        chart.options.plugins.legend.labels.color = legendColor;
      }
      if (chart.options.plugins?.tooltip) {
        chart.options.plugins.tooltip.backgroundColor = tooltipBg;
        chart.options.plugins.tooltip.titleColor = tooltipTitle;
        chart.options.plugins.tooltip.bodyColor = tooltipBody;
        chart.options.plugins.tooltip.borderColor = tooltipBorder;
      }
      if (chart.options.scales) {
        Object.values(chart.options.scales).forEach((scale) => {
          if (scale.ticks) scale.ticks.color = tickColor;
          if (scale.grid && scale.grid.display !== false) {
            scale.grid.color = gridColor;
          }
        });
      }
      chart.update('none');
    });
  }

  /**
   * Initializes Chart.js Pollutant Distribution Chart
   */
  initPollutantChart() {
    const ctx = document.getElementById('pollutantChartCanvas');
    if (!ctx || typeof Chart === 'undefined') return;

    this.pollutantChart = new Chart(ctx, {
      type: 'bar',
      data: {
        labels: ['PM2.5', 'PM10', 'NO₂', 'O₃', 'SO₂'],
        datasets: [
          {
            label: 'Current Level (µg/m³)',
            data: [17.9, 39.1, 5.8, 38.0, 9.6],
            backgroundColor: [
              'rgba(56, 189, 248, 0.85)',
              'rgba(16, 185, 129, 0.85)',
              'rgba(245, 158, 11, 0.85)',
              'rgba(168, 85, 247, 0.85)',
              'rgba(236, 72, 153, 0.85)'
            ],
            borderColor: ['#38bdf8', '#10b981', '#f59e0b', '#a855f7', '#ec4899'],
            borderWidth: 1.5,
            borderRadius: 6
          },
          {
            label: 'Safe Limit (NAAQS Standard)',
            data: [60, 100, 80, 100, 80],
            type: 'line',
            borderColor: 'rgba(239, 68, 68, 0.75)',
            borderDash: [5, 4],
            borderWidth: 2,
            pointRadius: 4,
            pointBackgroundColor: '#ef4444',
            fill: false
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            position: 'top',
            labels: { color: '#94a3b8', font: { size: 10, family: 'monospace' }, boxWidth: 10 }
          },
          tooltip: {
            backgroundColor: '#0f172a',
            titleColor: '#f8fafc',
            bodyColor: '#cbd5e1',
            borderColor: '#334155',
            borderWidth: 1
          }
        },
        scales: {
          x: {
            grid: { display: false },
            ticks: { color: '#cbd5e1', font: { size: 11, weight: 'bold' } }
          },
          y: {
            grid: { color: 'rgba(51, 65, 85, 0.25)' },
            ticks: { color: '#94a3b8', font: { size: 10 }, callback: (v) => `${v} µg` },
            beginAtZero: true
          }
        }
      }
    });
  }

  updatePollutantChart(air) {
    if (!this.pollutantChart) return;
    const pm25 = air.pm25 ?? 17.9;
    const pm10 = air.pm10 ?? 39.1;
    const no2 = air.no2 ?? 5.8;
    const o3 = air.o3 ?? 38.0;
    const so2 = air.so2 ?? 9.6;

    this.pollutantChart.data.datasets[0].data = [pm25, pm10, no2, o3, so2];
    this.pollutantChart.update('none');
  }

  // =========================================================================
  // PHASE D: MULTI-MODULE FORECASTING & METRICS ENGINE
  // =========================================================================

  initForecastModule() {
    const tempBtn = document.getElementById('forecastModTempBtn');
    const trafficBtn = document.getElementById('forecastModTrafficBtn');
    const modelSelect = document.getElementById('forecastModelSelect');
    const evalBtn = document.getElementById('forecastEvaluateBtn');
    const horizonBtns = document.querySelectorAll('.forecast-horizon-btn');

    const updateModuleButtons = () => {
      const isTemp = this.forecastState.module === 'temperature';
      if (tempBtn) {
        tempBtn.className = isTemp
          ? 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-sky-500 text-white shadow transition cursor-pointer'
          : 'px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-400 hover:text-white transition cursor-pointer';
      }
      if (trafficBtn) {
        trafficBtn.className = !isTemp
          ? 'px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-500 text-white shadow transition cursor-pointer'
          : 'px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-400 hover:text-white transition cursor-pointer';
      }
    };

    const updateHorizonButtons = () => {
      horizonBtns.forEach(btn => {
        const active = btn.getAttribute('data-forecast-horizon') === this.forecastState.horizon;
        btn.className = active
          ? 'forecast-horizon-btn px-2.5 py-1.5 rounded-lg text-xs font-mono font-semibold bg-violet-500 text-white shadow transition cursor-pointer'
          : 'forecast-horizon-btn px-2.5 py-1.5 rounded-lg text-xs font-mono font-semibold text-slate-400 hover:text-white transition cursor-pointer';
      });
    };

    this.setForecastModule = (mod) => {
      const nextMod = mod === 'traffic' ? 'traffic' : 'temperature';
      if (this.forecastState.module === nextMod) return;
      this.forecastState.module = nextMod;
      localStorage.setItem('smartcity_forecast_module', nextMod);
      updateModuleButtons();
      this.fetchAndRenderForecast();
      this.connectRealtimePredictiveStream();
    };

    // Sync initial button UI with persisted state
    updateModuleButtons();
    updateHorizonButtons();
    if (modelSelect && this.forecastState.model) {
      modelSelect.value = this.forecastState.model;
    }

    if (tempBtn) {
      tempBtn.addEventListener('click', () => this.setForecastModule('temperature'));
    }

    if (trafficBtn) {
      trafficBtn.addEventListener('click', () => this.setForecastModule('traffic'));
    }

    horizonBtns.forEach(btn => {
      btn.addEventListener('click', () => {
        const h = btn.getAttribute('data-forecast-horizon');
        if (h && h !== this.forecastState.horizon) {
          this.forecastState.horizon = h;
          localStorage.setItem('smartcity_forecast_horizon', h);
          updateHorizonButtons();
          this.fetchAndRenderForecast();
        }
      });
    });

    if (modelSelect) {
      modelSelect.addEventListener('change', () => {
        this.forecastState.model = modelSelect.value;
        localStorage.setItem('smartcity_forecast_model', modelSelect.value);
        this.fetchAndRenderForecast();
      });
    }

    if (evalBtn) {
      evalBtn.addEventListener('click', async () => {
        const icon = document.getElementById('forecastEvalIcon');
        if (icon) icon.classList.add('animate-spin');
        try {
          const evalRes = await fetch('/api/forecast/evaluate', { method: 'POST' });
          if (!evalRes.ok) throw new Error(`HTTP ${evalRes.status}`);
          await this.fetchAndRenderForecast(true);
        } catch (err) {
          console.warn('Forecast evaluation failed:', err.message);
        } finally {
          if (icon) icon.classList.remove('animate-spin');
        }
      });
    }

    const ctx = document.getElementById('forecastComparisonCanvas');
    if (ctx && typeof Chart !== 'undefined') {
      this.forecastChart = new Chart(ctx, {
        type: 'line',
        data: { labels: [], datasets: [] },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: {
              position: 'top',
              labels: { color: '#cbd5e1', font: { size: 11, weight: '600', family: 'Inter, monospace' }, boxWidth: 12 }
            },
            tooltip: {
              backgroundColor: '#0f172a',
              titleColor: '#f8fafc',
              bodyColor: '#cbd5e1',
              borderColor: '#334155',
              borderWidth: 1
            }
          },
          scales: {
            x: {
              grid: { color: 'rgba(51, 65, 85, 0.2)' },
              ticks: { color: '#94a3b8', font: { size: 10 }, maxTicksLimit: 10 }
            },
            y: {
              grid: { color: 'rgba(51, 65, 85, 0.25)' },
              ticks: { color: '#94a3b8', font: { size: 10 } }
            }
          }
        }
      });
    }

    this.fetchAndRenderForecast();
    this.initRealtimePredictiveControls();
    this.connectRealtimePredictiveStream();
  }

  initRealtimePredictiveControls() {
    const liveBtn = document.getElementById('rtModeLiveBtn');
    const replayBtn = document.getElementById('rtModeReplayBtn');

    const updateModeButtons = () => {
      const isLive = this.realtimeState.mode === 'live';
      if (liveBtn) {
        liveBtn.className = isLive
          ? 'px-2.5 py-1 rounded-md bg-sky-500 text-white font-semibold cursor-pointer'
          : 'px-2.5 py-1 rounded-md text-slate-400 hover:text-white cursor-pointer';
      }
      if (replayBtn) {
        replayBtn.className = !isLive
          ? 'px-2.5 py-1 rounded-md bg-violet-500 text-white font-semibold cursor-pointer'
          : 'px-2.5 py-1 rounded-md text-slate-400 hover:text-white cursor-pointer';
      }
    };

    // Sync initial mode buttons with persisted state
    updateModeButtons();

    if (liveBtn) {
      liveBtn.addEventListener('click', () => {
        if (this.realtimeState.mode !== 'live') {
          this.realtimeState.mode = 'live';
          localStorage.setItem('smartcity_rt_mode', 'live');
          updateModeButtons();
          this.connectRealtimePredictiveStream();
        }
      });
    }

    if (replayBtn) {
      replayBtn.addEventListener('click', () => {
        if (this.realtimeState.mode !== 'replay') {
          this.realtimeState.mode = 'replay';
          localStorage.setItem('smartcity_rt_mode', 'replay');
          updateModeButtons();
          this.connectRealtimePredictiveStream();
        }
      });
    }

    document.querySelectorAll('.rt-sim-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const preset = btn.getAttribute('data-rt-sim');
        if (!preset) return;

        // Keep module tab and SSE stream aligned with scenario presets
        if (preset === 'heat_ramp' && this.forecastState.module !== 'temperature') {
          this.setForecastModule('temperature');
        } else if (preset === 'traffic_jam' && this.forecastState.module !== 'traffic') {
          this.setForecastModule('traffic');
        }

        try {
          const res = await fetch('/api/realtime/simulate-tick', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              preset,
              mode: this.realtimeState.mode,
              activeModule: this.forecastState.module
            })
          });
          if (res.ok) {
            const json = await res.json();
            if (json.summary) {
              this.realtimeState.latestSummary = json.summary;
              this.renderRealtimeSummary(json.summary);
            } else {
              this.fetchRealtimeSummaryFallback();
            }
          }
        } catch (err) {
          console.warn('Simulation tick error:', err.message);
        }
      });
    });
  }

  connectRealtimePredictiveStream() {
    if (this.realtimeState.eventSource) {
      this.realtimeState.eventSource.close();
      this.realtimeState.eventSource = null;
    }
    if (this.realtimeState.fallbackTimer) {
      clearInterval(this.realtimeState.fallbackTimer);
      this.realtimeState.fallbackTimer = null;
    }

    const mod = this.forecastState.module || 'temperature';
    const mode = this.realtimeState.mode || 'live';
    const statusText = document.getElementById('rtStreamStatusText');

    if (typeof EventSource === 'undefined') {
      if (statusText) statusText.textContent = 'POLLING';
      this.fetchRealtimeSummaryFallback();
      this.realtimeState.fallbackTimer = setInterval(() => this.fetchRealtimeSummaryFallback(), 5000);
      return;
    }

    const url = `/api/realtime/predictive-stream?module=${encodeURIComponent(mod)}&mode=${encodeURIComponent(mode)}`;
    const es = new EventSource(url);
    this.realtimeState.eventSource = es;

    es.addEventListener('predictive', (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (statusText) statusText.textContent = mode === 'replay' ? 'SSE REPLAY' : 'SSE LIVE';
        this.realtimeState.latestSummary = data;
        this.renderRealtimeSummary(data);
      } catch (_) {}
    });

    es.onerror = () => {
      if (statusText) statusText.textContent = 'POLLING FALLBACK';
      es.close();
      this.realtimeState.eventSource = null;
      this.fetchRealtimeSummaryFallback();
      this.realtimeState.fallbackTimer = setInterval(() => this.fetchRealtimeSummaryFallback(), 10000);
    };
  }

  async fetchRealtimeSummaryFallback() {
    try {
      const mod = this.forecastState.module || 'temperature';
      const mode = this.realtimeState.mode || 'live';
      const res = await fetch(`/api/realtime/predictive-summary?module=${encodeURIComponent(mod)}&mode=${encodeURIComponent(mode)}`, { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (data?.success) {
        this.realtimeState.latestSummary = data;
        this.renderRealtimeSummary(data);
      }
    } catch (_) {}
  }

  renderRealtimeSummary(summary) {
    if (!summary) return;
    const isTemp = summary.module === 'temperature';
    const unitLabel = isTemp ? (this.isFahrenheit ? '°F' : '°C') : (summary.unit || 'km/h');
    const fmtVal = (v) => (typeof v === 'number' ? (isTemp ? this.convertForecastTemp(v) : v) : '--');
    const fmtDelta = (v) => (typeof v === 'number' ? (isTemp && this.isFahrenheit ? Math.round(v * 1.8 * 100) / 100 : v) : '--');

    this.setText('rtBufferInfo', `Buffer: ${summary.bufferCount ?? 0} ticks • Source: ${summary.source || '--'}`);

    const n15 = summary.nowcast?.find(n => n.horizonMinutes === 15);
    const n60 = summary.nowcast?.find(n => n.horizonMinutes === 60);
    this.setText('rtNowcast15mVal', n15 ? `${fmtVal(n15.predicted)} ${unitLabel}` : '--');
    this.setText('rtNowcast60mSub', n60 ? `+60m: ${fmtVal(n60.predicted)} ${unitLabel}` : '+60m: --');

    const slope = fmtDelta(summary.trendSlopePerHour);
    const sign = typeof slope === 'number' && slope > 0 ? '+' : '';
    this.setText('rtTrendSlopeVal', typeof slope === 'number' ? `${sign}${slope} ${unitLabel}/hr` : '--');
    this.setText('rtTrendDirSub', `Direction: ${(summary.trendDirection || 'stable').toUpperCase()}`);

    const latestDrift = summary.drift?.latest;
    const driftAbs = latestDrift ? fmtDelta(latestDrift.absError) : null;
    const rollMae = summary.drift?.rollingMae != null ? fmtDelta(summary.drift.rollingMae) : null;
    this.setText('rtDriftVal', driftAbs != null ? `±${driftAbs} ${unitLabel}` : 'Calibrating...');
    this.setText('rtDriftMaeSub', rollMae != null ? `Rolling MAE: ${rollMae} ${unitLabel}` : 'Awaiting >=2 ticks');

    const patterns = summary.patterns || {};
    if (isTemp) {
      this.setText('rtPeakWindowVal', patterns.thermalPeakWindow || '14:00 – 16:30 IST');
      this.setText('rtPeakSub', 'Recurring thermal peak');
    } else {
      this.setText('rtPeakWindowVal', patterns.trafficPeakWindow || '17:00 – 20:00 IST');
      this.setText('rtPeakSub', `Weekend drop: -${patterns.weekendCongestionDropPct ?? 22}%`);
    }

    const container = document.getElementById('rtIncidentsContainer');
    if (container) {
      const incidents = summary.proactiveIncidents || [];
      if (incidents.length === 0) {
        container.className = 'p-3 rounded-lg bg-emerald-500/5 border border-emerald-500/20 text-xs flex items-center justify-between gap-3';
        container.innerHTML = `
          <div class="flex items-center gap-2 text-emerald-300">
            <i data-lucide="shield-check" class="w-4 h-4 shrink-0"></i>
            <span>All monitored thresholds nominal — no upcoming incident breaches predicted.</span>
          </div>
        `;
      } else {
        const hasCrit = incidents.some(i => i.severity === 'critical');
        container.className = hasCrit
          ? 'p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 text-xs space-y-2'
          : 'p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-xs space-y-2';

        container.innerHTML = incidents.map(inc => {
          const badgeCls = inc.severity === 'critical'
            ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
            : 'bg-amber-500/20 text-amber-300 border-amber-500/40';
          const eta = inc.predictedInMinutes > 0 ? `ETA ~${inc.predictedInMinutes}m` : 'ACTIVE NOW';
          return `
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-1.5 last:pb-0 border-b last:border-b-0 border-slate-800/50">
              <div class="space-y-0.5">
                <div class="flex items-center gap-2">
                  <span class="px-1.5 py-0.5 rounded border text-[10px] font-mono font-bold ${badgeCls}">${escapeHtml(eta)}</span>
                  <span class="font-bold text-white">${escapeHtml(inc.title)}</span>
                </div>
                <div class="text-[11px] text-slate-300">Mitigation: ${escapeHtml(inc.recommendedAction)}</div>
              </div>
              <div class="text-[11px] font-mono text-slate-300 shrink-0">
                Now: <b>${escapeHtml(String(inc.currentValue))}${escapeHtml(inc.unit)}</b> → +60m: <b>${escapeHtml(String(inc.projectedValue))}${escapeHtml(inc.unit)}</b>
              </div>
            </div>
          `;
        }).join('');
      }
      if (window.lucide) window.lucide.createIcons();
    }
  }

  async fetchAndRenderForecast(forceRefresh = false) {
    const reqId = ++this.forecastRequestId;
    try {
      const { module, horizon, model } = this.forecastState;
      const lat = this.currentLocation?.lat ?? 22.5645;
      const lon = this.currentLocation?.lon ?? 72.9289;
      const url = `/api/forecast?module=${encodeURIComponent(module)}&horizon=${encodeURIComponent(horizon)}&model=${encodeURIComponent(model)}&lat=${lat}&lon=${lon}${forceRefresh ? '&refresh=true' : ''}`;

      const res = await fetch(url, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const payload = await res.json();
      if (!payload || !payload.success || reqId !== this.forecastRequestId) return;

      this.forecastState.latestPayload = payload;
      this.renderForecastPayload(payload);
    } catch (err) {
      console.warn('Forecast load warning:', err.message);
    }
  }

  convertForecastTemp(valC) {
    if (typeof valC !== 'number' || isNaN(valC)) return null;
    if (this.isFahrenheit) {
      return Math.round(((valC * 9) / 5 + 32) * 100) / 100;
    }
    return Math.round(valC * 100) / 100;
  }

  renderForecastPayload(payload) {
    const isTemp = payload.module === 'temperature';
    const unitLabel = isTemp ? (this.isFahrenheit ? '°F' : '°C') : 'km/h';
    const scaleError = (val) => (typeof val === 'number' ? (isTemp && this.isFahrenheit ? Math.round(val * 1.8 * 1000) / 1000 : val) : '--');
    const fmtVal = (v) => (isTemp ? this.convertForecastTemp(v) : v);

    // Metadata & Metrics Cards
    this.setText('forecastMetaDataset', payload.dataset?.name || '--');
    this.setText('forecastMetaProvenance', payload.dataset?.provenance || '--');
    this.setText('forecastMetaSamples', `${payload.dataset?.samples ?? '--'} pts (${payload.dataset?.trainTestSplit || '80/20'})`);
    this.setText('forecastMetaModelHorizon', `${payload.model || '--'} (${payload.forecastHorizon || '--'})`);

    const m = payload.metrics?.primaryModel || {};
    this.setText('forecastMetricMae', m.mae != null ? `${scaleError(m.mae)} ${unitLabel}` : '--');
    this.setText('forecastMetricRmse', m.rmse != null ? `${scaleError(m.rmse)} ${unitLabel}` : '--');
    this.setText('forecastMetricMape', m.mape != null ? `${m.mape}%` : '--');
    this.setText('forecastMetricR2', m.r2 != null ? `${m.r2}` : '--');
    this.setText('forecastTestCountLabel', `Test pts: ${m.sampleCount ?? '--'}`);

    if (payload.evaluatedAt) {
      this.setText('forecastEvalTimestamp', `Updated ${new Date(payload.evaluatedAt).toLocaleTimeString('en-GB')}`);
    }

    const lastForecast = payload.forecast?.[payload.forecast.length - 1];
    if (lastForecast) {
      const endVal = fmtVal(lastForecast.predicted);
      const extra = !isTemp && lastForecast.congestionPct != null ? ` (${lastForecast.congestionPct}% cong.)` : '';
      this.setText('forecastNextHeadline', `End (+${payload.forecastHorizon}): ${endVal} ${unitLabel}${extra}`);
    }

    const apiBox = document.getElementById('forecastApiCompareBox');
    if (isTemp) {
      this.setText('forecastChartTitle', 'Hardware Temperature Forecast vs. Weather API');
      this.setText('forecastChartDesc', `Observed series + ${payload.forecastHorizon} model forecast compared against Open-Meteo hourly forecast`);
      if (apiBox) apiBox.classList.remove('hidden');

      const apiM = payload.metrics?.weatherApiBaseline || {};
      const bias = payload.metrics?.meanForecastDiffC;
      const biasConverted = typeof bias === 'number' ? (this.isFahrenheit ? Math.round(bias * 1.8 * 100) / 100 : bias) : '--';
      const biasSign = typeof biasConverted === 'number' && biasConverted >= 0 ? '+' : '';
      this.setText('forecastBiasBadge', `Avg ΔT: ${biasSign}${biasConverted} ${unitLabel}`);
      this.setText(
        'forecastApiCompareMetrics',
        `Open-Meteo Baseline: MAE ${scaleError(apiM.mae)} ${unitLabel} | RMSE ${scaleError(apiM.rmse)} ${unitLabel} | MAPE ${apiM.mape ?? '--'}%`
      );
    } else {
      this.setText('forecastChartTitle', 'Urban Arterial Speed Forecast (Traffic Dataset)');
      this.setText('forecastChartDesc', `Anand arterial speed trend + ${payload.forecastHorizon} predictive horizon (free-flow ${payload.freeFlowSpeed || 52} km/h)`);
      if (apiBox) apiBox.classList.add('hidden');
    }

    // Update Chart.js
    if (!this.forecastChart) return;
    const hist = payload.history || [];
    const fc = payload.forecast || [];

    const labels = [...hist.map(h => h.label), ...fc.map(f => `+${f.label}`)];
    const histSeries = [...hist.map(h => fmtVal(h.value)), ...new Array(fc.length).fill(null)];
    const bridgePad = hist.length > 0 ? new Array(hist.length - 1).fill(null) : [];
    const lastHistVal = hist.length > 0 ? fmtVal(hist[hist.length - 1].value) : null;

    const predSeries = hist.length > 0
      ? [...bridgePad, lastHistVal, ...fc.map(f => fmtVal(f.predicted))]
      : fc.map(f => fmtVal(f.predicted));

    const upperSeries = hist.length > 0
      ? [...bridgePad, lastHistVal, ...fc.map(f => fmtVal(f.upper))]
      : fc.map(f => fmtVal(f.upper));

    const lowerSeries = hist.length > 0
      ? [...bridgePad, lastHistVal, ...fc.map(f => fmtVal(f.lower))]
      : fc.map(f => fmtVal(f.lower));

    const datasets = [
      {
        label: isTemp ? `Actual / Calibrated Hardware (${unitLabel})` : `Observed Arterial Speed (${unitLabel})`,
        data: histSeries,
        borderColor: '#38bdf8',
        backgroundColor: 'rgba(56, 189, 248, 0.12)',
        borderWidth: 2.5,
        pointRadius: 2,
        tension: 0.3
      },
      {
        label: `${payload.model} Forecast (${unitLabel})`,
        data: predSeries,
        borderColor: '#a855f7',
        backgroundColor: 'rgba(168, 85, 247, 0.15)',
        borderWidth: 2.5,
        borderDash: [5, 4],
        pointRadius: 3,
        tension: 0.3
      },
      {
        label: 'Confidence Upper',
        data: upperSeries,
        borderColor: 'rgba(168, 85, 247, 0.25)',
        borderWidth: 1,
        pointRadius: 0,
        fill: false,
        tension: 0.3
      },
      {
        label: 'Confidence Lower',
        data: lowerSeries,
        borderColor: 'rgba(168, 85, 247, 0.25)',
        borderWidth: 1,
        backgroundColor: 'rgba(168, 85, 247, 0.08)',
        pointRadius: 0,
        fill: '-1',
        tension: 0.3
      }
    ];

    if (isTemp) {
      const apiSeries = [
        ...hist.map(h => fmtVal(h.weatherApiValue)),
        ...fc.map(f => fmtVal(f.weatherApiForecast))
      ];
      datasets.push({
        label: `Weather API Forecast (${unitLabel})`,
        data: apiSeries,
        borderColor: '#10b981',
        borderWidth: 2,
        pointRadius: 2,
        tension: 0.3
      });
    }

    this.forecastChart.data.labels = labels;
    this.forecastChart.data.datasets = datasets;
    this.forecastChart.options.scales.y.ticks.callback = (v) => `${v} ${unitLabel}`;
    this.forecastChart.update('none');
  }

  updateSyncTime() {
    const syncEl = document.getElementById('lastSyncTime');
    if (syncEl) {
      syncEl.textContent = new Date().toLocaleTimeString('en-GB');
    }
  }

  // =========================================================================
  // PHASE B: FOG SMART PARKING & LATENCY BENCHMARK MODULE
  // =========================================================================

  initParkingModule() {
    const simBtn = document.getElementById('parkingSimulateBtn');
    const mapSimBtn = document.getElementById('mapSimulateParkingBtn');
    const benchBtn = document.getElementById('parkingBenchmarkBtn');

    const handleSimulateParking = async (triggerBtn) => {
      if (triggerBtn) triggerBtn.disabled = true;
      try {
        const res = await fetch('/api/parking/simulate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ count: 2 })
        });
        if (res.ok) {
          const data = await res.json();
          if (data.summary) this.renderParkingSummary(data.summary);
        }
      } catch (err) {
        console.warn('[Parking] Simulate error:', err.message);
      } finally {
        if (triggerBtn) triggerBtn.disabled = false;
      }
    };

    if (simBtn) simBtn.addEventListener('click', () => handleSimulateParking(simBtn));
    if (mapSimBtn) mapSimBtn.addEventListener('click', () => handleSimulateParking(mapSimBtn));

    if (benchBtn) {
      benchBtn.addEventListener('click', async () => {
        const icon = document.getElementById('parkingBenchIcon');
        benchBtn.disabled = true;
        if (icon) icon.classList.add('animate-spin');
        try {
          const res = await fetch('/api/parking/benchmark', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ iterations: 15, lotId: 'lot_railway' })
          });
          if (res.ok) {
            const report = await res.json();
            this.renderParkingBenchmark(report);
          }
        } catch (err) {
          console.warn('[Parking] Benchmark error:', err.message);
        } finally {
          benchBtn.disabled = false;
          if (icon) icon.classList.remove('animate-spin');
        }
      });
    }

    const ctx = document.getElementById('parkingLatencyChartCanvas');
    if (ctx && typeof Chart !== 'undefined') {
      this.parkingLatencyChart = new Chart(ctx, {
        type: 'bar',
        data: {
          labels: ['Fog Fast Path', 'Cloud MQTT + Firebase'],
          datasets: [{
            label: 'Mean Latency (ms)',
            data: [0, 0],
            backgroundColor: ['rgba(16, 185, 129, 0.8)', 'rgba(244, 63, 94, 0.8)'],
            borderColor: ['#10b981', '#f43f5e'],
            borderWidth: 1.5,
            borderRadius: 6
          }]
        },
        options: {
          indexAxis: 'y',
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: { display: false },
            tooltip: {
              backgroundColor: '#0f172a',
              titleColor: '#f8fafc',
              bodyColor: '#cbd5e1',
              borderColor: '#334155',
              borderWidth: 1
            }
          },
          scales: {
            x: {
              beginAtZero: true,
              grid: { color: 'rgba(51, 65, 85, 0.25)' },
              ticks: { color: '#94a3b8', font: { size: 10 }, callback: (v) => `${v} ms` }
            },
            y: {
              grid: { display: false },
              ticks: { color: '#cbd5e1', font: { size: 11, weight: 'bold' } }
            }
          }
        }
      });
    }

    this.connectParkingStream();
  }

  connectParkingStream() {
    if (this.parkingEventSource) {
      this.parkingEventSource.close();
      this.parkingEventSource = null;
    }

    const statusEl = document.getElementById('parkingStreamStatusText');
    if (typeof EventSource === 'undefined') {
      if (statusEl) statusEl.textContent = 'POLLING';
      this.fetchParkingLotsFallback();
      return;
    }

    const es = new EventSource('/api/parking/stream');
    this.parkingEventSource = es;

    es.addEventListener('parking', (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (statusEl) statusEl.textContent = 'FOG SSE LIVE';
        this.renderParkingSummary(data);
      } catch (_) {}
    });

    es.onerror = () => {
      if (statusEl) statusEl.textContent = 'REST FALLBACK';
      es.close();
      this.parkingEventSource = null;
      this.fetchParkingLotsFallback();
    };
  }

  async fetchParkingLotsFallback() {
    try {
      const res = await fetch('/api/parking/lots', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        this.renderParkingSummary(data);
      }
    } catch (_) {}
  }

  renderParkingSummary(summary) {
    if (!summary || !Array.isArray(summary.lots)) return;

    if (this.mapLayers) {
      this.mapLayers.updateParkingLots(summary);
    }

    const totals = summary.totals || {};
    this.setText('parkingTotalsBadge', `Available: ${totals.availableSlots ?? '--'} / ${totals.totalSlots ?? '--'} Bays`);
    this.setText('mapParkingCountBadge', `${totals.availableSlots ?? '--'}/${totals.totalSlots ?? '--'}`);
    this.setText('parkingLastFogMs', `Last Fog Hop: ${summary.lastFogProcessMs ?? '--'} ms`);

    const grid = document.getElementById('parkingLotsGrid');
    if (grid) {
      grid.innerHTML = summary.lots.map((lot) => {
        const statusCls = lot.availableSlots === 0
          ? 'bg-rose-500/15 text-rose-300 border-rose-500/30'
          : (lot.occupancyPct >= 60 ? 'bg-amber-500/15 text-amber-300 border-amber-500/30' : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30');

        const slotButtons = (lot.slots || []).map((s) => {
          const btnCls = s.occupied
            ? 'bg-rose-500/15 text-rose-300 border-rose-500/35 hover:bg-rose-500/25'
            : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35 hover:bg-emerald-500/25';
          return `
            <button type="button" data-lot-id="${escapeHtml(lot.lotId)}" data-slot-id="${escapeHtml(s.slotId)}" data-next-occ="${!s.occupied}"
              class="parking-bay-btn px-2 py-1.5 rounded-lg border text-[11px] font-mono font-bold transition cursor-pointer ${btnCls}">
              ${escapeHtml(s.slotId)} &bull; ${s.occupied ? 'OCC' : 'FREE'}
            </button>
          `;
        }).join('');

        return `
          <div class="p-3.5 rounded-xl bg-dark-950/60 border border-slate-800 space-y-2.5">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div class="text-sm font-bold text-white">${escapeHtml(lot.name)}</div>
                <div class="text-[11px] text-slate-400 font-mono">${escapeHtml(lot.address)} &bull; ${typeof lot.lat === 'number' && typeof lot.lon === 'number' ? `${lot.lat.toFixed(4)}° N, ${lot.lon.toFixed(4)}° E` : 'Anand Sector'}</div>
              </div>
              <span class="px-2.5 py-0.5 rounded-full border text-[11px] font-mono font-bold ${statusCls}">
                ${Number(lot.availableSlots) || 0}/${Number(lot.totalSlots) || 0} Free (${escapeHtml(String(lot.status || 'OPEN'))})
              </span>
            </div>
            <div class="flex flex-wrap gap-1.5">
              ${slotButtons}
            </div>
          </div>
        `;
      }).join('');

      grid.querySelectorAll('.parking-bay-btn').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const lotId = btn.getAttribute('data-lot-id');
          const slotId = btn.getAttribute('data-slot-id');
          const occupied = btn.getAttribute('data-next-occ') === 'true';
          try {
            const res = await fetch('/api/parking/ingest', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                lotId,
                slotId,
                occupied,
                rawSensor: occupied ? 0 : 1,
                source: 'dashboard-bay-toggle',
                sentAtMs: Date.now()
              })
            });
            if (res.ok) {
              const data = await res.json();
              if (data.summary) this.renderParkingSummary(data.summary);
            }
          } catch (err) {
            console.warn('[Parking] Bay toggle failed:', err.message);
          }
        });
      });
    }

    if (summary.latestBenchmark) {
      this.renderParkingBenchmark(summary.latestBenchmark);
    }
  }

  renderParkingBenchmark(report) {
    if (!report || !report.fog || !report.cloud) return;

    const fog = report.fog;
    const cloud = report.cloud.combined || report.cloud;
    const cmp = report.comparison || {};

    this.setText('parkingFogMeanVal', `${fog.meanMs} ms`);
    this.setText('parkingFogStatsSub', `p50: ${fog.p50Ms} ms | p95: ${fog.p95Ms} ms`);
    this.setText('parkingCloudMeanVal', `${cloud.meanMs} ms`);
    this.setText('parkingCloudStatsSub', `p50: ${cloud.p50Ms} ms | p95: ${cloud.p95Ms} ms`);
    this.setText('parkingSpeedupBadge', `Speedup: ${cmp.speedupFactor ?? '--'}x`);
    this.setText('parkingBenchModeLabel', `Mode: ${report.cloud.mode || 'measured'} (${report.iterations || 15} runs)`);
    this.setText('parkingBenchReductionLabel', `Saved: ${cmp.savedMs ?? '--'} ms (-${cmp.latencyReductionPct ?? '--'}%)`);

    if (this.parkingLatencyChart) {
      this.parkingLatencyChart.data.datasets[0].data = [fog.meanMs || 0, cloud.meanMs || 0];
      this.parkingLatencyChart.update('none');
    }
  }

  // =========================================================================
  // PHASE C: FOG AI SECURITY (CLUSTERING + ACO) & QUARANTINE MODULE
  // =========================================================================

  initFogSecurityModule() {
    const mapAttackBtn = document.getElementById('mapSimulateAttackBtn');
    const hudSecCard = document.getElementById('hudSecurityCard');
    const trainBtn = document.getElementById('securityAcoTrainBtn');
    const attackPresets = ['sensor_spoof', 'packet_flood', 'gps_teleport', 'stuck_fault'];

    if (hudSecCard) {
      hudSecCard.addEventListener('click', () => {
        const sec = document.getElementById('fogSecuritySection');
        if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }

    const triggerAttackPreset = async (preset, triggerBtn) => {
      if (triggerBtn) triggerBtn.disabled = true;
      try {
        const res = await fetch('/api/security/simulate-attack', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ preset })
        });
        if (res.ok) {
          const data = await res.json();
          if (data.status) this.renderSecurityStatus(data.status);
          await this.fetchAndRenderLiveNodes();
        }
      } catch (err) {
        console.warn('[FogSecurity] Attack simulation error:', err.message);
      } finally {
        if (triggerBtn) triggerBtn.disabled = false;
      }
    };

    if (mapAttackBtn) {
      mapAttackBtn.addEventListener('click', () => {
        const preset = attackPresets[this.attackSimCycle % attackPresets.length];
        this.attackSimCycle += 1;
        triggerAttackPreset(preset, mapAttackBtn);
      });
    }

    document.querySelectorAll('.sec-attack-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.getAttribute('data-attack-preset') || 'sensor_spoof';
        triggerAttackPreset(preset, btn);
      });
    });

    if (trainBtn) {
      trainBtn.addEventListener('click', async () => {
        const icon = document.getElementById('securityAcoIcon');
        trainBtn.disabled = true;
        if (icon) icon.classList.add('animate-spin');
        try {
          const res = await fetch('/api/security/aco/train', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ numAnts: 16, iterations: 20 })
          });
          if (res.ok) {
            await this.fetchSecurityStatusFallback();
          }
        } catch (err) {
          console.warn('[FogSecurity] ACO re-train error:', err.message);
        } finally {
          trainBtn.disabled = false;
          if (icon) icon.classList.remove('animate-spin');
        }
      });
    }

    const acoCtx = document.getElementById('secAcoWeightsChartCanvas');
    if (acoCtx && typeof Chart !== 'undefined') {
      this.secAcoChart = new Chart(acoCtx, {
        type: 'bar',
        data: {
          labels: [],
          datasets: [{
            label: 'ACO Weight',
            data: [],
            backgroundColor: [],
            borderColor: [],
            borderWidth: 1.2,
            borderRadius: 5
          }]
        },
        options: {
          indexAxis: 'y',
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { display: false } },
          scales: {
            x: {
              beginAtZero: true,
              grid: { color: 'rgba(51, 65, 85, 0.25)' },
              ticks: { color: '#94a3b8', font: { size: 10 } }
            },
            y: {
              grid: { display: false },
              ticks: { color: '#cbd5e1', font: { size: 10 } }
            }
          }
        }
      });
    }

    const metCtx = document.getElementById('secMetricsCompareChartCanvas');
    if (metCtx && typeof Chart !== 'undefined') {
      this.secMetricsChart = new Chart(metCtx, {
        type: 'bar',
        data: {
          labels: ['Precision %', 'Recall %', 'F1 Score %', 'False Pos %'],
          datasets: [
            {
              label: 'ACO + K-Means',
              data: [0, 0, 0, 0],
              backgroundColor: 'rgba(16, 185, 129, 0.8)',
              borderColor: '#10b981',
              borderWidth: 1.2,
              borderRadius: 4
            },
            {
              label: 'Raw Threshold Baseline',
              data: [0, 0, 0, 0],
              backgroundColor: 'rgba(244, 63, 94, 0.65)',
              borderColor: '#f43f5e',
              borderWidth: 1.2,
              borderRadius: 4
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: {
            legend: {
              labels: { color: '#cbd5e1', font: { size: 10 }, boxWidth: 10 }
            }
          },
          scales: {
            y: {
              beginAtZero: true,
              max: 105,
              grid: { color: 'rgba(51, 65, 85, 0.25)' },
              ticks: { color: '#94a3b8', font: { size: 10 }, callback: (v) => `${v}%` }
            },
            x: {
              grid: { display: false },
              ticks: { color: '#cbd5e1', font: { size: 10 } }
            }
          }
        }
      });
    }

    this.connectSecurityStream();
  }

  connectSecurityStream() {
    if (this.securityEventSource) {
      this.securityEventSource.close();
      this.securityEventSource = null;
    }

    const statusEl = document.getElementById('securityStreamStatusText');
    if (typeof EventSource === 'undefined') {
      if (statusEl) statusEl.textContent = 'POLLING';
      this.fetchSecurityStatusFallback();
      return;
    }

    const es = new EventSource('/api/security/stream');
    this.securityEventSource = es;

    es.addEventListener('security', (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (statusEl) statusEl.textContent = 'ACO SSE LIVE';
        this.renderSecurityStatus(data);
      } catch (_) {}
    });

    es.onerror = () => {
      if (statusEl) statusEl.textContent = 'REST FALLBACK';
      es.close();
      this.securityEventSource = null;
      this.fetchSecurityStatusFallback();
    };
  }

  async fetchSecurityStatusFallback() {
    try {
      const res = await fetch('/api/security/status', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        this.renderSecurityStatus(data);
      }
    } catch (_) {}
  }

  renderSecurityStatus(status) {
    if (!status || !status.summary) return;
    const s = status.summary;
    const bench = status.benchmark || {};
    const acoM = bench.acoMetrics || {};

    this.setText('secKpiMonitored', `${s.trustedCount ?? 0} / ${s.monitoredNodes ?? 0}`);
    this.setText('secKpiQuarantined', String(s.quarantinedCount ?? 0));
    this.setText('secKpiSuspect', `Suspect: ${s.suspectCount ?? 0}`);
    this.setText('secKpiBlocked', String(s.totalBlockedPackets ?? 0));
    this.setText('secKpiAcoF1', `${acoM.f1 ?? '--'}% / ${acoM.falsePositiveRate ?? '--'}%`);
    this.setText('secKpiFprGain', `FPR Reduction: -${bench.falsePositiveReductionPct ?? '--'}%`);

    // Map toolbar & Top-Left HUD security badges
    this.setText('mapQuarantinedBadge', String(s.quarantinedCount ?? 0));
    this.setText('hudSecurityDetail', `${s.quarantinedCount ?? 0} Quarantined • F1 ${acoM.f1 ?? '--'}%`);
    const hudBadge = document.getElementById('hudSecurityBlocked');
    if (hudBadge) {
      if ((s.quarantinedCount || 0) > 0) {
        hudBadge.textContent = `${s.totalBlockedPackets ?? 0} BLK`;
        hudBadge.className = 'text-xs font-bold font-mono text-rose-400 flex-shrink-0';
      } else {
        hudBadge.textContent = 'SAFE';
        hudBadge.className = 'text-xs font-bold font-mono text-emerald-300 flex-shrink-0';
      }
    }

    // Node Trust Ledger table
    const tbody = document.getElementById('secTrustTableBody');
    if (tbody) {
      const nodes = status.nodes || [];
      if (nodes.length === 0) {
        tbody.innerHTML = `
          <tr>
            <td colspan="5" class="py-4 text-center text-slate-500">
              No nodes evaluated yet — click <b>Simulate ESP+GPS</b> or an attack button above.
            </td>
          </tr>
        `;
      } else {
        tbody.innerHTML = nodes.map((n) => {
          const isQ = n.securityState === 'QUARANTINED';
          const isS = n.securityState === 'SUSPECT';
          const barColor = isQ ? 'bg-rose-500' : (isS ? 'bg-amber-400' : 'bg-emerald-500');
          const pillCls = isQ
            ? 'bg-rose-500/20 text-rose-300 border-rose-500/40'
            : (isS ? 'bg-amber-500/20 text-amber-300 border-amber-500/40' : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35');
          const actionBtn = isQ
            ? `<button type="button" data-sec-action="release" data-node-id="${escapeHtml(n.nodeId)}" class="sec-node-action px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 hover:bg-emerald-500/35 cursor-pointer">Release</button>`
            : `<button type="button" data-sec-action="quarantine" data-node-id="${escapeHtml(n.nodeId)}" class="sec-node-action px-2 py-0.5 rounded bg-rose-500/15 text-rose-300 border border-rose-500/35 hover:bg-rose-500/30 cursor-pointer">Quarantine</button>`;

          return `
            <tr class="hover:bg-slate-900/50">
              <td class="py-2 pr-2 font-bold text-white">${escapeHtml(n.nodeId)}</td>
              <td class="py-2 pr-2">
                <div class="flex items-center gap-2">
                  <div class="w-16 h-1.5 rounded bg-slate-800 overflow-hidden">
                    <div class="h-full ${barColor}" style="width:${n.trustScore}%"></div>
                  </div>
                  <span class="text-slate-200">${n.trustScore}</span>
                </div>
              </td>
              <td class="py-2 pr-2">
                <span class="px-1.5 py-0.5 rounded border text-[10px] font-bold ${pillCls}">${escapeHtml(n.securityState)}</span>
              </td>
              <td class="py-2 pr-2 text-slate-300">${escapeHtml(n.attackType || 'NONE')} (${n.blockedCount ?? 0})</td>
              <td class="py-2 text-right">${actionBtn}</td>
            </tr>
          `;
        }).join('');

        tbody.querySelectorAll('.sec-node-action').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const action = btn.getAttribute('data-sec-action');
            const nodeId = btn.getAttribute('data-node-id');
            try {
              const res = await fetch(`/api/security/${action}/${encodeURIComponent(nodeId)}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({})
              });
              if (res.ok) {
                const data = await res.json();
                if (data.status) this.renderSecurityStatus(data.status);
                await this.fetchAndRenderLiveNodes();
              }
            } catch (err) {
              console.warn('[FogSecurity] Action error:', err.message);
            }
          });
        });
      }
    }

    // Security Incidents Feed
    const incList = status.incidents || [];
    this.setText('secIncidentsCount', `${incList.length} Events`);
    const feedEl = document.getElementById('secIncidentsFeed');
    if (feedEl) {
      if (incList.length === 0) {
        feedEl.innerHTML = '<div class="text-slate-500">Clean telemetry — zero malicious incidents recorded.</div>';
      } else {
        feedEl.innerHTML = incList.slice(0, 8).map((inc) => {
          const t = inc.timestamp ? new Date(inc.timestamp).toLocaleTimeString('en-GB') : '--:--:--';
          return `
            <div class="p-2 rounded bg-dark-900/90 border border-rose-500/20 flex items-start justify-between gap-2">
              <span class="text-rose-300">[${t}] <b>${escapeHtml(inc.nodeId)}</b> &bull; ${escapeHtml(inc.attackType)} (${escapeHtml(inc.securityState)}) — ${escapeHtml(inc.reason || '')}</span>
              <span class="text-slate-400 flex-shrink-0">Trust ${inc.trustScore}</span>
            </div>
          `;
        }).join('');
      }
    }

    // Update ACO Charts
    if (this.secAcoChart && Array.isArray(bench.featureWeights)) {
      this.secAcoChart.data.labels = bench.featureWeights.map(f => `${f.id.toUpperCase()} ${f.label}`);
      this.secAcoChart.data.datasets[0].data = bench.featureWeights.map(f => f.weight);
      this.secAcoChart.data.datasets[0].backgroundColor = bench.featureWeights.map(f =>
        f.selected ? 'rgba(16, 185, 129, 0.85)' : 'rgba(100, 116, 139, 0.45)'
      );
      this.secAcoChart.data.datasets[0].borderColor = bench.featureWeights.map(f =>
        f.selected ? '#10b981' : '#64748b'
      );
      this.secAcoChart.update('none');
      this.setText('secSelectedFeatCount', `Top ${(bench.selectedFeatures || []).length} Selected`);
    }

    if (this.secMetricsChart && bench.acoMetrics && bench.baselineMetrics) {
      const a = bench.acoMetrics;
      const b = bench.baselineMetrics;
      this.secMetricsChart.data.datasets[0].data = [a.precision || 0, a.recall || 0, a.f1 || 0, a.falsePositiveRate || 0];
      this.secMetricsChart.data.datasets[1].data = [b.precision || 0, b.recall || 0, b.f1 || 0, b.falsePositiveRate || 0];
      this.secMetricsChart.update('none');
      this.setText('secEvalLatencyBadge', `Eval: ${a.meanEvalMs ?? '--'} ms/pkt`);
    }
  }

  // =========================================================================
  // PHASE E: LIVE VEHICLE & PUBLIC TRANSIT GPS TRACKING MODULE
  // =========================================================================

  initTransitTrackingModule() {
    const mapStepBtn = document.getElementById('mapStepTransitBtn');
    const mapAutoBtn = document.getElementById('mapAutoTransitBtn');
    const secStepBtn = document.getElementById('transitStepBtn');
    const secAutoBtn = document.getElementById('transitAutoToggleBtn');
    const hudTransitCard = document.getElementById('hudTransitCard');

    if (hudTransitCard) {
      hudTransitCard.addEventListener('click', () => {
        const sec = document.getElementById('transitTrackingSection');
        if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }

    const triggerTransitAction = async (action, btn) => {
      if (btn) btn.disabled = true;
      try {
        const res = await fetch('/api/transit/simulate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action, intervalMs: 2000 })
        });
        if (res.ok) {
          const summary = await res.json();
          this.renderTransitFleet(summary);
        }
      } catch (err) {
        console.warn('[Transit] Action error:', err.message);
      } finally {
        if (btn) btn.disabled = false;
      }
    };

    if (mapStepBtn) mapStepBtn.addEventListener('click', () => triggerTransitAction('step', mapStepBtn));
    if (secStepBtn) secStepBtn.addEventListener('click', () => triggerTransitAction('step', secStepBtn));

    const toggleAuto = (btn) => {
      const nextAction = this.latestTransitFleet?.autoTrackingActive ? 'stop' : 'start';
      triggerTransitAction(nextAction, btn);
    };
    if (mapAutoBtn) mapAutoBtn.addEventListener('click', () => toggleAuto(mapAutoBtn));
    if (secAutoBtn) secAutoBtn.addEventListener('click', () => toggleAuto(secAutoBtn));

    // Citizen Stop-Level ETA & Simulation Scenario Controls
    const stopSelect = document.getElementById('citizenStopSelect');
    const pickBtn = document.getElementById('citizenPickLocationBtn');
    const clearBtn = document.getElementById('citizenClearPinBtn');

    if (stopSelect) {
      stopSelect.addEventListener('change', () => {
        this.citizenTarget = { stopKey: stopSelect.value, lat: null, lon: null };
        if (clearBtn) clearBtn.classList.add('hidden');
        this.fetchCitizenEta();
      });
    }

    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        this.citizenTarget.lat = null;
        this.citizenTarget.lon = null;
        clearBtn.classList.add('hidden');
        this.mapLayers?.transitLayer?.clearCitizenTarget();
        this.fetchCitizenEta();
      });
    }

    if (pickBtn) {
      pickBtn.addEventListener('click', () => {
        const mapSection = document.getElementById('urbanMapSection');
        if (!mapSection) {
          window.location.href = '/map';
          return;
        }
        this.isPickingCitizenLocation = !this.isPickingCitizenLocation;
        pickBtn.textContent = this.isPickingCitizenLocation ? 'Click Map Now...' : 'Pick on Map';
        pickBtn.classList.toggle('bg-emerald-500/25', this.isPickingCitizenLocation);
        pickBtn.classList.toggle('text-emerald-300', this.isPickingCitizenLocation);
        if (this.isPickingCitizenLocation) {
          mapSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }
      });
    }

    this.mapManager?.onLoad(() => {
      const map = this.mapManager.getMap();
      if (!map) return;
      map.on('click', (e) => {
        if (!this.isPickingCitizenLocation) return;
        this.isPickingCitizenLocation = false;
        if (pickBtn) {
          pickBtn.textContent = 'Pick on Map';
          pickBtn.classList.remove('bg-emerald-500/25', 'text-emerald-300');
        }
        this.citizenTarget = { stopKey: null, lat: e.lngLat.lat, lon: e.lngLat.lng };
        if (clearBtn) clearBtn.classList.remove('hidden');
        this.fetchCitizenEta();
      });
    });

    window.addEventListener('smartcity:stop-selected', (evt) => {
      const stopKey = evt.detail?.stopKey;
      if (stopKey) {
        this.citizenTarget = { stopKey, lat: null, lon: null };
        if (stopSelect) stopSelect.value = stopKey;
        if (clearBtn) clearBtn.classList.add('hidden');
        this.fetchCitizenEta();
      }
    });

    document.querySelectorAll('.transit-scenario-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const scenario = btn.getAttribute('data-transit-scenario') || 'normal';
        try {
          const res = await fetch('/api/transit/simulate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'scenario', scenario })
          });
          if (res.ok) {
            const summary = await res.json();
            this.renderTransitFleet(summary);
          }
        } catch (err) {
          console.warn('[Transit] Scenario error:', err.message);
        }
      });
    });

    this.connectTransitStream();
    this.fetchCitizenEta();
  }

  async fetchCitizenEta() {
    try {
      const t = this.citizenTarget || {};
      let url = '/api/transit/eta';
      if (typeof t.lat === 'number' && typeof t.lon === 'number') {
        url += `?lat=${encodeURIComponent(t.lat)}&lon=${encodeURIComponent(t.lon)}`;
      } else if (t.stopKey) {
        url += `?stopKey=${encodeURIComponent(t.stopKey)}`;
      }
      const res = await fetch(url, { cache: 'no-store' });
      if (res.ok) {
        const payload = await res.json();
        this.renderCitizenEta(payload);
      }
    } catch (_) {}
  }

  renderCitizenEta(payload) {
    if (!payload || !payload.targetStop) return;
    const stop = payload.targetStop;
    const walk = payload.walking || {};
    const scen = payload.scenario || {};

    const sumEl = document.getElementById('citizenEtaSummary');
    if (sumEl) {
      const walkNote = payload.citizenLocation
        ? ` | Your Pin: ${payload.citizenLocation.lat.toFixed(4)}, ${payload.citizenLocation.lon.toFixed(4)} → Walk ${walk.distanceKm} km (${walk.walkText})`
        : '';
      sumEl.textContent = `Target Stop: ${stop.name} (${stop.routeId}) • Scenario: ${scen.label || 'Normal'}${walkNote}`;
    }

    if (this.mapLayers?.transitLayer) {
      this.mapLayers.transitLayer.setCitizenTarget({
        citizenLocation: payload.citizenLocation,
        targetStop: stop
      });
    }

    const cardsEl = document.getElementById('citizenEtaCards');
    if (cardsEl) {
      const arrivals = payload.arrivals || [];
      cardsEl.innerHTML = arrivals.map((a) => {
        const catchBadge = payload.citizenLocation
          ? (a.catchable
            ? '<span class="px-1.5 py-0.5 rounded bg-emerald-500/20 text-emerald-300 text-[10px] font-bold">CATCHABLE ✓</span>'
            : '<span class="px-1.5 py-0.5 rounded bg-rose-500/20 text-rose-300 text-[10px] font-bold">TOO CLOSE</span>')
          : '';
        const borderCls = a.delayed ? 'border-rose-500/45' : 'border-sky-500/30';
        return `
          <div class="p-3 rounded-lg bg-dark-900/90 border ${borderCls} space-y-1.5">
            <div class="flex items-center justify-between">
              <span class="font-bold text-xs text-white">🚌 ${escapeHtml(a.vehicleId)} &bull; ${escapeHtml(a.status)}</span>
              <span class="font-mono text-sm font-extrabold ${a.delayed ? 'text-rose-400' : 'text-emerald-400'}">${escapeHtml(a.etaText)}</span>
            </div>
            <div class="text-[11px] font-mono text-slate-300 flex justify-between">
              <span>${a.stopsAway} stop(s) &bull; ${a.routeDistanceKm} km</span>
              <span>${a.seatsAvailable} seats free</span>
            </div>
            <div class="flex items-center justify-between text-[10px] text-slate-400 font-mono">
              <span>Speed: ${a.speedKmh} km/h</span>
              ${catchBadge}
            </div>
          </div>
        `;
      }).join('');
    }
  }

  connectTransitStream() {
    if (this.transitEventSource) {
      this.transitEventSource.close();
      this.transitEventSource = null;
    }

    const statusEl = document.getElementById('transitStreamStatusText');
    if (typeof EventSource === 'undefined') {
      if (statusEl) statusEl.textContent = 'POLLING';
      this.fetchTransitFallback();
      return;
    }

    const es = new EventSource('/api/transit/stream');
    this.transitEventSource = es;

    es.addEventListener('transit', (evt) => {
      try {
        const data = JSON.parse(evt.data);
        if (statusEl) statusEl.textContent = data.autoTrackingActive ? 'AUTO GPS STREAMING' : 'BUS SSE LIVE';
        this.renderTransitFleet(data);
      } catch (_) {}
    });

    es.onerror = () => {
      if (statusEl) statusEl.textContent = 'REST FALLBACK';
      es.close();
      this.transitEventSource = null;
      this.fetchTransitFallback();
    };
  }

  async fetchTransitFallback() {
    try {
      const res = await fetch('/api/transit/vehicles', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        this.renderTransitFleet(data);
      }
    } catch (_) {}
  }

  renderTransitFleet(summary) {
    if (!summary || !Array.isArray(summary.vehicles)) return;
    this.latestTransitFleet = summary;

    if (this.mapLayers) {
      this.mapLayers.updateTransitFleet(summary);
    }

    const totals = summary.totals || {};
    this.setText('mapTransitCountBadge', String(totals.activeBuses ?? summary.vehicles.length));

    // Populate stop selector once
    const stopSelect = document.getElementById('citizenStopSelect');
    if (stopSelect && Array.isArray(summary.stops) && stopSelect.options.length <= 1) {
      stopSelect.innerHTML = summary.stops.map((s) =>
        `<option value="${escapeHtml(s.stopKey)}">${escapeHtml(s.routeId)} • ${escapeHtml(s.name)}</option>`
      ).join('');
      if (this.citizenTarget?.stopKey) stopSelect.value = this.citizenTarget.stopKey;
    }

    // Update active scenario button highlight
    const activeScen = summary.scenario?.id || 'normal';
    document.querySelectorAll('.transit-scenario-btn').forEach((btn) => {
      const sc = btn.getAttribute('data-transit-scenario');
      const isAct = sc === activeScen;
      btn.className = isAct
        ? 'transit-scenario-btn px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 cursor-pointer'
        : 'transit-scenario-btn px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-dark-800 text-slate-300 border border-slate-700 hover:border-amber-500/50 hover:text-white cursor-pointer';
    });

    // Update ETA evaluation accuracy badge
    const acc = summary.etaAccuracy || {};
    if (acc.sampleCount > 0) {
      this.setText('transitEtaAccuracyBadge', `Simulated ETA MAE: ${acc.maeSeconds}s | RMSE: ${acc.rmseSeconds}s (${acc.sampleCount} stops)`);
    }

    // Refresh Citizen Arrival Board in sync with SSE fleet movement
    this.fetchCitizenEta();
    this.setText(
      'transitTotalsBadge',
      `Active: ${totals.activeBuses ?? 0} Buses • Avg ${totals.avgSpeedKmh ?? '--'} km/h • ${totals.totalPassengers ?? 0} Riders`
    );

    const isRunning = Boolean(summary.autoTrackingActive);
    this.setText('mapAutoTransitLabel', isRunning ? 'Pause Buses' : 'Auto-Track');
    this.setText('transitAutoToggleText', isRunning ? 'Pause Auto-Track' : 'Start Live Auto-Track');
    const mapAutoBtn = document.getElementById('mapAutoTransitBtn');
    if (mapAutoBtn) {
      mapAutoBtn.className = isRunning
        ? 'px-2 sm:px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 hover:bg-emerald-500/30 transition flex items-center gap-1.5 shadow-sm cursor-pointer'
        : 'px-2 sm:px-3 py-1.5 rounded-lg text-xs font-semibold bg-dark-800 text-slate-300 border border-slate-700 hover:border-purple-500 hover:text-white transition flex items-center gap-1.5 shadow-sm cursor-pointer';
    }

    const grid = document.getElementById('transitFleetGrid');
    if (grid) {
      grid.innerHTML = summary.vehicles.map((v) => {
        const stCls = v.status === 'CROWDED'
          ? 'bg-amber-500/15 text-amber-300 border-amber-500/35'
          : (v.status === 'EXPRESS'
            ? 'bg-purple-500/15 text-purple-300 border-purple-500/35'
            : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35');
        const loadColor = v.occupancyPct >= 80 ? 'bg-amber-400' : 'bg-sky-400';

        return `
          <div class="p-4 rounded-xl bg-dark-950/60 border border-slate-800 space-y-3">
            <div class="flex items-start justify-between gap-2">
              <div>
                <div class="text-sm font-bold text-white flex items-center gap-1.5">
                  <span>🚌 ${escapeHtml(v.vehicleId)}</span>
                  <span class="text-[10px] font-mono text-slate-400">(${escapeHtml(v.routeId)})</span>
                </div>
                <div class="text-[11px] text-slate-400">${escapeHtml(v.routeName)}</div>
              </div>
              <span class="px-2 py-0.5 rounded-full border text-[10px] font-mono font-bold ${stCls}">${escapeHtml(v.status)}</span>
            </div>

            <div class="p-2.5 rounded-lg bg-dark-900/90 border border-slate-800/90 text-xs space-y-1">
              <div class="flex items-center justify-between">
                <span class="text-slate-400">Next Stop</span>
                <span class="font-semibold text-sky-300">${escapeHtml(v.nextStopName)}</span>
              </div>
              <div class="flex items-center justify-between font-mono text-[11px]">
                <span class="text-slate-400">Live ETA</span>
                <span class="text-emerald-400 font-bold">${escapeHtml(v.etaText)} (${v.distanceToNextKm} km)</span>
              </div>
            </div>

            <div class="grid grid-cols-3 gap-2 text-center font-mono text-[11px]">
              <div class="p-1.5 rounded bg-dark-900/70">
                <div class="text-[9px] text-slate-500">SPEED</div>
                <div class="font-bold text-white">${v.speedKmh} km/h</div>
              </div>
              <div class="p-1.5 rounded bg-dark-900/70">
                <div class="text-[9px] text-slate-500">HEADING</div>
                <div class="font-bold text-white">${v.headingDeg}°</div>
              </div>
              <div class="p-1.5 rounded bg-dark-900/70">
                <div class="text-[9px] text-slate-500">RIDERS</div>
                <div class="font-bold text-white">${v.passengers}/${v.capacity}</div>
              </div>
            </div>

            <div class="space-y-1">
              <div class="flex justify-between text-[10px] font-mono text-slate-400">
                <span>GPS: ${Number(v.lat).toFixed(4)}, ${Number(v.lon).toFixed(4)}</span>
                <span>Load ${v.occupancyPct}%</span>
              </div>
              <div class="w-full h-1.5 rounded bg-slate-800 overflow-hidden">
                <div class="h-full ${loadColor}" style="width:${v.occupancyPct}%"></div>
              </div>
            </div>

            <button type="button" data-bus-lat="${v.lat}" data-bus-lon="${v.lon}" class="transit-locate-btn w-full py-1.5 rounded-lg text-xs font-semibold bg-purple-500/15 text-purple-300 border border-purple-500/30 hover:bg-purple-500/25 hover:text-white transition cursor-pointer">
              Locate on Urban Map
            </button>
          </div>
        `;
      }).join('');

      grid.querySelectorAll('.transit-locate-btn').forEach((btn) => {
        btn.addEventListener('click', () => {
          const lat = parseFloat(btn.getAttribute('data-bus-lat'));
          const lon = parseFloat(btn.getAttribute('data-bus-lon'));
          const map = this.mapManager?.getMap();
          if (map && Number.isFinite(lat) && Number.isFinite(lon)) {
            document.getElementById('urbanMapSection')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
            map.flyTo({ center: [lon, lat], zoom: 14.5, essential: true });
            return;
          }
          if (Number.isFinite(lat) && Number.isFinite(lon)) {
            const params = new URLSearchParams({
              focusType: 'transit',
              lat: String(lat),
              lon: String(lon),
              name: 'City Bus Live Position'
            });
            window.location.href = `/map?${params.toString()}`;
          }
        });
      });
    }
  }

  // =========================================================================
  // PHASE F: HEALTHCARE SERVICES & EMERGENCY RESPONSE MODULE
  // =========================================================================

  initHealthcareModule() {
    const hudHealthCard = document.getElementById('hudHealthcareCard');
    const refreshBtn = document.getElementById('healthRefreshBtn');
    const sosBtn = document.getElementById('healthPreviewSosBtn');

    if (hudHealthCard) {
      hudHealthCard.addEventListener('click', () => {
        document.getElementById('healthcareEmergencySection')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }

    document.querySelectorAll('.health-place-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const placeId = btn.getAttribute('data-health-place') || 'anand_center';
        await this.fetchHealthcareNearby({ placeId });
        const loc = this.healthcareState.latestPayload?.location;
        if (loc && this.mapManager) {
          this.mapManager.flyTo(loc.lon, loc.lat, 13.5);
        }
      });
    });

    document.querySelectorAll('.health-filter-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.healthcareState.filter = btn.getAttribute('data-health-filter') || 'hospitals';
        this.renderHealthcarePayload(this.healthcareState.latestPayload);
      });
    });

    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        this.fetchHealthcareNearby({ ...this.healthcareState, refresh: true });
      });
    }

    if (sosBtn) {
      sosBtn.addEventListener('click', async () => {
        sosBtn.disabled = true;
        try {
          const res = await fetch('/api/healthcare/sos-preview', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              placeId: this.healthcareState.placeId !== 'custom' ? this.healthcareState.placeId : undefined,
              lat: this.healthcareState.lat,
              lon: this.healthcareState.lon,
              name: this.healthcareState.name,
              incidentType: 'medical'
            })
          });
          if (res.ok) {
            const data = await res.json();
            if (data.nearby) {
              this.healthcareState.latestPayload = data.nearby;
              this.renderHealthcarePayload(data.nearby);
            }
            const d = data.dispatch;
            if (d?.origin && d?.responder) {
              this.mapLayers?.healthcareLayer?.setDispatchRoute(d.origin, d.responder);
              const banner = document.getElementById('healthHazardBanner');
              if (banner) {
                banner.classList.remove('hidden');
                banner.innerHTML = `
                  <span>🚨 <b>108 Emergency Dispatch Route Active:</b> From <b>${escapeHtml(d.origin.name)}</b> → <b>${escapeHtml(d.responder.name)}</b> (${escapeHtml(String(d.responder.distanceKm))} km, ~${escapeHtml(String(d.responder.ambulanceEtaMin))} min drive)</span>
                  <button type="button" id="healthHazardDismissBtn" class="px-2 py-0.5 rounded bg-rose-500/20 text-rose-200 border border-rose-500/40 cursor-pointer">Dismiss</button>
                `;
                document.getElementById('healthHazardDismissBtn')?.addEventListener('click', () => {
                  banner.classList.add('hidden');
                });
              }
              document.getElementById('urbanMapSection')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              this.mapManager?.flyTo(d.responder.lon, d.responder.lat, 14);
            }
          }
        } catch (err) {
          console.warn('[Healthcare] SOS preview error:', err.message);
        } finally {
          sosBtn.disabled = false;
        }
      });
    }

    this.fetchHealthcareNearby({ placeId: 'anand_center' });
  }

  async fetchHealthcareNearby(opts = {}) {
    const icon = document.getElementById('healthRefreshIcon');
    if (icon) icon.classList.add('animate-spin');
    try {
      const params = new URLSearchParams();
      if (opts.placeId && opts.placeId !== 'custom') {
        params.set('placeId', opts.placeId);
      } else if (typeof opts.lat === 'number' && typeof opts.lon === 'number') {
        params.set('lat', String(opts.lat));
        params.set('lon', String(opts.lon));
        if (opts.name) params.set('name', opts.name);
      } else {
        params.set('placeId', 'anand_center');
      }
      if (opts.refresh) params.set('refresh', 'true');
      const liveSpeed = this.latestData?.traffic?.currentSpeed;
      if (Number.isFinite(liveSpeed) && liveSpeed > 8) {
        params.set('speedKmh', String(liveSpeed));
      }

      const res = await fetch(`/api/healthcare/nearby?${params.toString()}`, { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        this.healthcareState.placeId = data.location?.placeId || 'custom';
        this.healthcareState.lat = data.location?.lat ?? 22.5645;
        this.healthcareState.lon = data.location?.lon ?? 72.9289;
        this.healthcareState.name = data.location?.name || 'Anand City Center';
        this.healthcareState.latestPayload = data;
        this.renderHealthcarePayload(data);
      }
    } catch (err) {
      console.warn('[Healthcare] Fetch error:', err.message);
    } finally {
      if (icon) icon.classList.remove('animate-spin');
    }
  }

  renderHealthcareHazardBanner(unifiedData) {
    const banner = document.getElementById('healthHazardBanner');
    if (!banner || !unifiedData) return;
    const gasAlert = Boolean(unifiedData.firebaseSensor?.gas?.isAlert) ||
      (unifiedData.liveNodes?.nodes || []).some(n => n.sensors?.gasAlert && n.securityState !== 'QUARANTINED');
    const nearFire = this.healthcareState.latestPayload?.nearestEmergency?.fireStation;
    const nearHosp = this.healthcareState.latestPayload?.nearestEmergency?.hospital;
    if (gasAlert && nearFire && nearHosp) {
      banner.classList.remove('hidden');
      banner.innerHTML = `
        <span>⚠️ <b>Active MQ-2 Gas Alert Detected:</b> Emergency Hazmat Call <b>101</b> (${escapeHtml(nearFire.name)}, ${nearFire.distanceKm} km) • Medical Support <b>108</b> (${escapeHtml(nearHosp.name)}, ~${nearHosp.ambulanceEtaMin} min)</span>
      `;
    }
  }

  renderHealthcarePayload(data) {
    if (!data) return;

    this.mapLayers?.updateHealthcareData(data);

    const srcBadge = document.getElementById('healthSourceBadge');
    if (srcBadge) {
      srcBadge.textContent = data.source === 'overpass-live'
        ? `OVERPASS LIVE (${data.queryMs}ms)`
        : 'VERIFIED LOCAL FALLBACK';
    }

    const activePlaceId = data.location?.placeId || 'custom';
    document.querySelectorAll('.health-place-btn').forEach((btn) => {
      const pid = btn.getAttribute('data-health-place');
      const act = pid === activePlaceId;
      btn.className = act
        ? 'health-place-btn px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-rose-500/20 text-rose-300 border border-rose-500/40 cursor-pointer'
        : 'health-place-btn px-2.5 py-1.5 rounded-lg text-xs font-semibold bg-dark-800 text-slate-300 border border-slate-700 hover:border-rose-500/50 hover:text-white cursor-pointer';
    });

    this.setText(
      'healthActiveLocationLabel',
      `Active Place: ${data.location?.name || '--'} (${Number(data.location?.lat || 0).toFixed(4)}, ${Number(data.location?.lon || 0).toFixed(4)})`
    );

    const counts = data.counts || {};
    this.setText('healthCountAll', String(counts.hospitals ?? 0));
    this.setText('healthCountTrauma', String(counts.emergency24x7 ?? 0));
    this.setText('healthCountResponders', String((counts.policeStations ?? 0) + (counts.fireStations ?? 0)));

    const nearH = data.nearestEmergency?.hospital;
    if (nearH) {
      this.setText('healthNearestSummary', `Nearest 24x7 Hospital: ${nearH.name} (${nearH.distanceKm} km • ~${nearH.ambulanceEtaMin} min)`);
    }

    // Emergency Helplines Grid
    const helpGrid = document.getElementById('healthHelplinesGrid');
    if (helpGrid && Array.isArray(data.emergencyHelplines)) {
      helpGrid.innerHTML = data.emergencyHelplines.map((h) => `
        <div class="p-2.5 rounded-xl bg-dark-950/70 border border-slate-800 hover:border-rose-500/40 transition block">
          <div class="flex items-center justify-between">
            <span class="text-base font-extrabold font-mono text-rose-400">${escapeHtml(h.number)}</span>
            <span class="text-[9px] font-bold uppercase px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">${escapeHtml(h.category)}</span>
          </div>
          <div class="text-xs font-bold text-slate-200 mt-1 truncate">${escapeHtml(h.title)}</div>
          <div class="text-[10px] text-slate-500 truncate">${escapeHtml(h.sla)}</div>
        </div>
      `).join('');
    }

    // Filter tabs highlight
    const activeFilter = this.healthcareState.filter || 'hospitals';
    document.querySelectorAll('.health-filter-btn').forEach((btn) => {
      const f = btn.getAttribute('data-health-filter');
      btn.className = f === activeFilter
        ? 'health-filter-btn px-3 py-1.5 rounded-lg text-xs font-semibold bg-rose-500/20 text-rose-300 border border-rose-500/30 cursor-pointer'
        : 'health-filter-btn px-3 py-1.5 rounded-lg text-xs font-semibold text-slate-400 hover:text-white cursor-pointer';
    });

    // Facilities Grid
    const facGrid = document.getElementById('healthcareFacilitiesGrid');
    if (facGrid) {
      let items = [];
      if (activeFilter === 'emergency24x7') {
        items = (data.hospitals || []).filter(h => h.emergency24x7);
      } else if (activeFilter === 'responders') {
        items = [...(data.fireStations || []), ...(data.policeStations || [])].sort((a, b) => a.distanceKm - b.distanceKm);
      } else {
        items = data.hospitals || [];
      }

      if (items.length === 0) {
        facGrid.innerHTML = '<div class="col-span-full p-4 rounded-xl bg-dark-950/60 border border-slate-800 text-xs text-slate-400">No matching facilities found within radius for this category.</div>';
      } else {
        facGrid.innerHTML = items.map((item) => {
          const icon = item.category === 'fire_station' ? '🚒' : (item.category === 'police' ? '🚓' : (item.emergency24x7 ? '🏥' : '🩺'));
          const pillCls = item.emergency24x7
            ? 'bg-rose-500/15 text-rose-300 border-rose-500/35'
            : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35';
          const badgeTxt = item.category === 'fire_station' ? 'FIRE' : (item.category === 'police' ? 'POLICE' : (item.emergency24x7 ? '24x7 EMERGENCY' : 'CLINIC'));

          return `
            <div class="p-4 rounded-xl bg-dark-950/60 border border-slate-800 space-y-2.5 flex flex-col justify-between">
              <div class="space-y-2">
                <div class="flex items-start justify-between gap-2">
                  <div class="text-sm font-bold text-white leading-snug">${icon} ${escapeHtml(item.name)}</div>
                  <span class="px-2 py-0.5 rounded-full border text-[10px] font-mono font-bold flex-shrink-0 ${pillCls}">${badgeTxt}</span>
                </div>
                <div class="text-[11px] text-slate-400">${escapeHtml(item.address || '')}</div>
              </div>

              <div class="space-y-2.5 pt-1">
                <div class="grid grid-cols-3 gap-1.5 text-center font-mono text-[11px]">
                  <div class="p-1.5 rounded bg-dark-900/80">
                    <div class="text-[9px] text-slate-500">DISTANCE</div>
                    <div class="font-bold text-white">${item.distanceKm} km</div>
                  </div>
                  <div class="p-1.5 rounded bg-dark-900/80">
                    <div class="text-[9px] text-slate-500">DRIVE ETA</div>
                    <div class="font-bold text-emerald-400">~${item.ambulanceEtaMin} min</div>
                  </div>
                  <div class="p-1.5 rounded bg-dark-900/80">
                    <div class="text-[9px] text-slate-500">CONTACT</div>
                    <div class="font-bold text-sky-300 truncate">${escapeHtml(item.phone || '108')}</div>
                  </div>
                </div>
                <button type="button" data-facility-id="${escapeHtml(item.id)}" data-facility-lat="${item.lat}" data-facility-lon="${item.lon}" data-facility-name="${escapeHtml(item.name)}" class="health-locate-btn w-full py-1.5 rounded-lg text-xs font-semibold bg-rose-500/15 text-rose-300 border border-rose-500/30 hover:bg-rose-500/25 hover:text-white transition cursor-pointer">
                  Locate on Map
                </button>
              </div>
            </div>
          `;
        }).join('');

        facGrid.querySelectorAll('.health-locate-btn').forEach((btn) => {
          btn.addEventListener('click', () => {
            const id = btn.getAttribute('data-facility-id');
            const lat = parseFloat(btn.getAttribute('data-facility-lat'));
            const lon = parseFloat(btn.getAttribute('data-facility-lon'));
            const name = btn.getAttribute('data-facility-name') || '';

            const mapSection = document.getElementById('urbanMapSection');
            if (mapSection && this.mapLayers?.healthcareLayer) {
              mapSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
              this.mapLayers.healthcareLayer.focusFacility(id, { lat, lon, name });
              return;
            }

            const params = new URLSearchParams({ focusType: 'healthcare', focusId: id || '' });
            if (Number.isFinite(lat) && Number.isFinite(lon)) {
              params.set('lat', String(lat));
              params.set('lon', String(lon));
            }
            if (name) params.set('name', name);
            if (this.healthcareState.placeId) params.set('placeId', this.healthcareState.placeId);
            window.location.href = `/map?${params.toString()}`;
          });
        });
      }
    }
  }
}

// Auto-initialize on load
document.addEventListener('DOMContentLoaded', () => {
  window.weatherAirApp = new WeatherAirDashboard();
  window.weatherAirApp.init();
});

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}
