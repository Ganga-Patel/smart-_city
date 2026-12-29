/**
 * Smart City IoT Minimal Sensor Dashboard Controller
 * Displays ONLY: Temperature, Humidity, Gas, Rain, Heat Index + 12-Hour Analysis
 * Zero Dummy Data Policy • 100% Actual Firebase RTDB / Hardware Telemetry
 */

import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js';
import { getDatabase, ref, onValue, get } from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-database.js';

// Official Firebase Realtime Database Configuration
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyC6BVnaEqgXYZK2MdRDxSK0lXiLWa7zDDc",
  authDomain: "smartcity-61fad.firebaseapp.com",
  databaseURL: "https://smartcity-61fad-default-rtdb.firebaseio.com",
  projectId: "smartcity-61fad",
  storageBucket: "smartcity-61fad.appspot.com",
  messagingSenderId: "367252086307",
  appId: "1:367252086307:web:86b5daefc70b8f41639d67"
};

const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
const STORAGE_KEY_12H = 'smartcity_sensor_12h_log';
const STORAGE_KEY_DAILY = 'smartcity_sensor_daily_log';

// Safe digital bit parser using Number(...) — handles numbers, numeric strings ("0"/"1"), and booleans
function parseDigitalBit(rawVal, fallback) {
  if (rawVal === true) return 1;
  if (rawVal === false) return 0;
  if (rawVal === null || rawVal === undefined || rawVal === '') return fallback;
  const num = Number(rawVal);
  if (!Number.isFinite(num)) return fallback;
  return num === 0 ? 0 : 1;
}

class MinimalSensorDashboardApp {
  constructor() {
    this.app = null;
    this.db = null;
    this.isConnected = false;
    this.isFahrenheit = false;
    this.activeChartTab = 'climate'; // 'climate' | 'gas' | 'rain'

    // 12-Hour Rolling Buffer of Actual Readings
    this.historyBuffer = this.loadStored12hHistory();

    // Chart.js instances
    this.chart = null;
    this.weeklyChart = null;
    this.activeWeeklyMetric = 'both'; // 'both' | 'temperature' | 'humidity'
    this.weeklyData = null;

    this.hasReceivedWebSocketData = false;
    this.lastPacketTimestamp = null;
    this.latestForecast = null;
    this.autoRefreshIntervalMs = 10000; // 10-second auto-refresh (IoT Sensors page only)
    this.autoRefreshTimerId = null;
    this.isRefreshing = false;
  }

  async init() {
    console.log('🚀 Initializing Minimal Sensor Dashboard...');
    this.initTheme();
    this.bindControls();
    this.initChart();
    this.initWeeklyChart();
    this.initFirebase();
    this.render12hStats();
    this.fetchHardwareForecast();
    this.fetchWeeklyTrend();
    this.startAutoRefresh();

    if (window.lucide) window.lucide.createIcons();
  }

  startAutoRefresh() {
    if (this.autoRefreshTimerId) {
      clearInterval(this.autoRefreshTimerId);
    }

    this.autoRefreshTimerId = setInterval(() => {
      if (!document.hidden) {
        this.triggerRestFallback();
      }
    }, this.autoRefreshIntervalMs);

    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        this.triggerRestFallback();
      }
    });

    window.addEventListener('beforeunload', () => {
      if (this.autoRefreshTimerId) {
        clearInterval(this.autoRefreshTimerId);
        this.autoRefreshTimerId = null;
      }
    });
  }

  // Load actual readings persisted across the 12-hour window
  loadStored12hHistory() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_12H);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      const cutoff = Date.now() - TWELVE_HOURS_MS;
      return parsed
        .filter(item => item && typeof item.timestamp === 'number' && item.timestamp >= cutoff)
        .map(item => {
          const rainRaw = parseDigitalBit(item.rainRaw, 0);
          const mq2Raw = parseDigitalBit(item.mq2Raw, 1);
          return {
            ...item,
            rainRaw,
            isRaining: rainRaw === 1, // Verified hardware: 0 = Dry/Clear, 1 = Rain Detected
            mq2Raw,
            isGasAlert: mq2Raw === 0  // Verified hardware (active-LOW DO): 1 = Safe, 0 = Gas/Smoke Alert
          };
        });
    } catch (e) {
      return [];
    }
  }

  save12hHistory() {
    try {
      const cutoff = Date.now() - TWELVE_HOURS_MS;
      this.historyBuffer = this.historyBuffer.filter(item => item && item.timestamp >= cutoff);
      localStorage.setItem(STORAGE_KEY_12H, JSON.stringify(this.historyBuffer.slice(-200)));
    } catch (e) {}
  }

  // =========================================================================
  // 1. THEME MANAGEMENT (Synchronized with City Dashboard)
  // =========================================================================
  initTheme() {
    const html = document.documentElement;
    const savedTheme = localStorage.getItem('smartcity_theme') || localStorage.getItem('theme');
    const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
    let isLight = savedTheme === 'light' || (!savedTheme && prefersLight);

    const applyTheme = (light) => {
      if (light) {
        html.classList.add('light-theme');
        html.classList.remove('dark');
        this.updateThemeIcon(true);
      } else {
        html.classList.remove('light-theme');
        html.classList.add('dark');
        this.updateThemeIcon(false);
      }
      localStorage.setItem('smartcity_theme', light ? 'light' : 'dark');
      localStorage.setItem('theme', light ? 'light' : 'dark');
      const themeMeta = document.querySelector('meta[name="theme-color"]');
      if (themeMeta) themeMeta.setAttribute('content', light ? '#ffffff' : '#0b1120');
      this.applyChartTheme(light);
      if (window.lucide) window.lucide.createIcons();
    };

    applyTheme(isLight);

    const themeBtn = document.getElementById('themeToggleBtn');
    if (themeBtn) {
      themeBtn.addEventListener('click', () => {
        isLight = !html.classList.contains('light-theme');
        applyTheme(isLight);
      });
    }
  }

  applyChartTheme(isLight) {
    if (!this.chart) return;
    const gridColor = isLight ? 'rgba(15, 23, 42, 0.08)' : 'rgba(255, 255, 255, 0.06)';
    const tickColor = isLight ? '#475569' : '#94a3b8';
    const tooltipBg = isLight ? 'rgba(255, 255, 255, 0.98)' : 'rgba(15, 23, 42, 0.96)';
    const tooltipTitle = isLight ? '#0f172a' : '#f1f5f9';
    const tooltipBody = isLight ? '#334155' : '#cbd5e1';
    const tooltipBorder = isLight ? '#cbd5e1' : 'rgba(148, 163, 184, 0.25)';

    if (this.chart.options.scales?.x) {
      this.chart.options.scales.x.grid.color = gridColor;
      this.chart.options.scales.x.ticks.color = tickColor;
    }
    if (this.chart.options.scales?.yLeft) {
      this.chart.options.scales.yLeft.grid.color = gridColor;
    }
    if (this.chart.options.plugins?.tooltip) {
      this.chart.options.plugins.tooltip.backgroundColor = tooltipBg;
      this.chart.options.plugins.tooltip.titleColor = tooltipTitle;
      this.chart.options.plugins.tooltip.bodyColor = tooltipBody;
      this.chart.options.plugins.tooltip.borderColor = tooltipBorder;
    }
    this.chart.update('none');

    if (this.weeklyChart) {
      if (this.weeklyChart.options.scales?.x) {
        this.weeklyChart.options.scales.x.grid.color = gridColor;
        this.weeklyChart.options.scales.x.ticks.color = tickColor;
      }
      if (this.weeklyChart.options.scales?.y) {
        this.weeklyChart.options.scales.y.grid.color = gridColor;
        this.weeklyChart.options.scales.y.ticks.color = tickColor;
      }
      if (this.weeklyChart.options.scales?.yRight) {
        this.weeklyChart.options.scales.yRight.ticks.color = isLight ? '#0284c7' : '#38bdf8';
      }
      if (this.weeklyChart.options.plugins?.legend?.labels) {
        this.weeklyChart.options.plugins.legend.labels.color = tickColor;
      }
      if (this.weeklyChart.options.plugins?.tooltip) {
        this.weeklyChart.options.plugins.tooltip.backgroundColor = tooltipBg;
        this.weeklyChart.options.plugins.tooltip.titleColor = tooltipTitle;
        this.weeklyChart.options.plugins.tooltip.bodyColor = tooltipBody;
        this.weeklyChart.options.plugins.tooltip.borderColor = tooltipBorder;
      }
      this.weeklyChart.update('none');
    }
  }

  updateThemeIcon(isLight) {
    const themeIcon = document.getElementById('themeIcon');
    if (themeIcon) {
      themeIcon.setAttribute('data-lucide', isLight ? 'moon' : 'sun');
      if (window.lucide) window.lucide.createIcons();
    }
  }

  // =========================================================================
  // 2. FIREBASE REAL-TIME TELEMETRY INGESTION
  // =========================================================================
  initFirebase() {
    try {
      this.app = initializeApp(FIREBASE_CONFIG);
      this.db = getDatabase(this.app);

      // Connection state listener
      const connectedRef = ref(this.db, '.info/connected');
      onValue(connectedRef, (snap) => {
        this.updateConnectionStatus(snap.val() === true);
      });

      // Real-time listener on /smartcity (ESP8266 node) — fires immediately with current value and on every live change
      const smartcityRef = ref(this.db, 'smartcity');
      onValue(smartcityRef, (snapshot) => {
        if (snapshot.exists()) {
          this.hasReceivedWebSocketData = true;
          this.handleIncomingData({ smartcity: snapshot.val() }, 'Live Stream');
        }
      }, () => {
        this.triggerRestFallback();
      });

      // Backup check if WebSockets delayed
      setTimeout(() => {
        if (!this.hasReceivedWebSocketData) {
          this.triggerRestFallback();
        }
      }, 2000);

    } catch (err) {
      this.triggerRestFallback();
    }
  }

  async triggerRestFallback() {
    if (this.isRefreshing) return;
    this.isRefreshing = true;
    try {
      try {
        const localRes = await fetch('/api/sensors', { cache: 'no-store' });
        if (localRes.ok) {
          const localData = await localRes.json();
          if (localData?.raw) {
            this.handleIncomingData(localData.raw, 'Live Connected');
            this.updateConnectionStatus(true);
            return;
          } else if (localData?.sensors) {
            this.handleIncomingData({ smartcity: localData.sensors }, 'Live Connected');
            this.updateConnectionStatus(true);
            return;
          }
        }
      } catch (e) {}

      // Fallback to /api/dashboard-data
      try {
        const dashRes = await fetch('/api/dashboard-data', { cache: 'no-store' });
        if (dashRes.ok) {
          const dashData = await dashRes.json();
          if (dashData?.firebaseSensor) {
            this.handleIncomingData({ smartcity: dashData.firebaseSensor }, 'Live Connected');
            this.updateConnectionStatus(true);
          }
        }
      } catch (e) {
        this.updateConnectionStatus(false);
      }
    } finally {
      this.isRefreshing = false;
    }
  }

  // =========================================================================
  // 3. SENSOR TELEMETRY PROCESSING (STRICTLY ACTUAL DATA ONLY)
  // =========================================================================
  handleIncomingData(rawPayload, sourceLabel = 'Live') {
    if (!rawPayload) return;

    const smartcity = rawPayload.smartcity || {};
    const sensor = rawPayload.sensor || {};

    // 1. Temperature (°C)
    let temp = null;
    if (smartcity.DHT22?.temperature !== undefined) {
      temp = parseFloat(smartcity.DHT22.temperature);
    } else if (smartcity.temperature !== undefined) {
      temp = parseFloat(smartcity.temperature);
    } else if (sensor.temperature?.value !== undefined) {
      temp = parseFloat(sensor.temperature.value);
    }

    // 2. Humidity (%)
    let humidity = null;
    if (smartcity.DHT22?.humidity !== undefined) {
      humidity = parseFloat(smartcity.DHT22.humidity);
    } else if (smartcity.humidity !== undefined) {
      humidity = parseFloat(smartcity.humidity);
    } else if (sensor.humidity?.value !== undefined) {
      humidity = parseFloat(sensor.humidity.value);
    }

    // 3. Rain Sensor (/smartcity/Rain/value: 0 = Dry / Clear, 1 = Rain Detected)
    let rainRawInput = undefined;
    if (smartcity.Rain?.value !== undefined) {
      rainRawInput = smartcity.Rain.value;
    } else if (smartcity.rain?.value !== undefined) {
      rainRawInput = smartcity.rain.value;
    } else if (rawPayload.rain !== undefined) {
      rainRawInput = typeof rawPayload.rain === 'object' ? rawPayload.rain?.value : rawPayload.rain;
    }
    const rainRaw = parseDigitalBit(rainRawInput, 0);

    // 4. MQ-2 Gas Sensor (/smartcity/MQ2/value: active-LOW DO -> 1 = Safe / Clean Air, 0 = Gas / Smoke Alert)
    let mq2RawInput = undefined;
    if (smartcity.MQ2?.value !== undefined) {
      mq2RawInput = smartcity.MQ2.value;
    } else if (smartcity.gas?.value !== undefined) {
      mq2RawInput = smartcity.gas.value;
    } else if (rawPayload.gas !== undefined) {
      mq2RawInput = typeof rawPayload.gas === 'object' ? rawPayload.gas?.value : rawPayload.gas;
    }
    const mq2Raw = parseDigitalBit(mq2RawInput, 1);

    const timestamp = Date.now();
    this.lastPacketTimestamp = timestamp;

    // Heat Index (Rothfusz regression equation)
    let heatIndex = null;
    if (temp != null && humidity != null && !isNaN(temp) && !isNaN(humidity)) {
      const TF = temp * 1.8 + 32;
      let HIF = 0.5 * (TF + 61.0 + ((TF - 68.0) * 1.2) + (humidity * 0.094));
      if (HIF >= 80) {
        HIF = -42.379 + 2.04901523 * TF + 10.14333127 * humidity - 0.22475541 * TF * humidity
              - 0.00683783 * TF * TF - 0.05481717 * humidity * humidity
              + 0.00122874 * TF * TF * humidity + 0.00085282 * TF * humidity * humidity
              - 0.00000199 * TF * TF * humidity * humidity;
      }
      heatIndex = (HIF - 32) / 1.8;
    }

    const currentRecord = {
      temperature: temp,
      humidity: humidity,
      rainRaw,
      isRaining: rainRaw === 1, // 0 = Dry / Clear, 1 = Rain Detected
      mq2Raw,
      isGasAlert: mq2Raw === 0, // Active-LOW DO: 1 = Safe / Clean Air, 0 = Gas / Smoke Alert
      heatIndex: heatIndex,
      timestamp: timestamp
    };

    // Append to 12-hour actual history buffer & daily sensor log
    this.historyBuffer.push(currentRecord);
    this.save12hHistory();
    this.recordDailySensorSample(currentRecord);

    // Render live sensor cards
    this.renderLiveCards(currentRecord);

    // Compute & render 12-hour min, max, average
    this.render12hStats();

    // Update 12-hour charts
    this.update12hChart();

    // Update Last Updated time
    this.updateLastUpdatedTime(timestamp);
  }

  // =========================================================================
  // 4. RENDER TOP 4 SENSOR CARDS + HEAT INDEX
  // =========================================================================
  renderLiveCards(r) {
    // 1. Temperature Card
    const tempValEl = document.getElementById('tempValue');
    const tempUnitEl = document.getElementById('tempUnit');
    const tempBadgeEl = document.getElementById('tempStatusBadge');
    const tempRangeBar = document.getElementById('tempRangeBar');

    if (r.temperature != null && !isNaN(r.temperature)) {
      const displayTemp = this.isFahrenheit ? (r.temperature * 9/5 + 32) : r.temperature;
      if (tempValEl) tempValEl.textContent = displayTemp.toFixed(1);
      if (tempUnitEl) tempUnitEl.textContent = this.isFahrenheit ? '°F' : '°C';

      if (tempBadgeEl) {
        if (r.temperature > 36) {
          tempBadgeEl.textContent = 'High Heat Alert';
          tempBadgeEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-rose-500/15 text-rose-400 border border-rose-500/30';
        } else if (r.temperature < 15) {
          tempBadgeEl.textContent = 'Cool';
          tempBadgeEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-sky-500/15 text-sky-400 border border-sky-500/30';
        } else {
          tempBadgeEl.textContent = 'Optimal';
          tempBadgeEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30';
        }
      }

      if (tempRangeBar) {
        const pct = Math.max(5, Math.min(100, (r.temperature / 50) * 100));
        tempRangeBar.style.width = `${pct}%`;
      }
    }

    // 2. Humidity Card
    const humValEl = document.getElementById('humidityValue');
    const humBadgeEl = document.getElementById('humidityStatusBadge');
    const humRangeBar = document.getElementById('humidityRangeBar');

    if (r.humidity != null && !isNaN(r.humidity)) {
      if (humValEl) humValEl.textContent = r.humidity.toFixed(1);
      if (humRangeBar) humRangeBar.style.width = `${Math.min(100, Math.max(0, r.humidity))}%`;

      if (humBadgeEl) {
        if (r.humidity < 35) {
          humBadgeEl.textContent = 'Dry Air';
          humBadgeEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-amber-500/15 text-amber-400 border border-amber-500/30';
        } else if (r.humidity > 70) {
          humBadgeEl.textContent = 'High Moisture';
          humBadgeEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-indigo-500/15 text-indigo-400 border border-indigo-500/30';
        } else {
          humBadgeEl.textContent = 'Comfortable';
          humBadgeEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30';
        }
      }
    }

    // 3. Gas & Air Safety Card
    const gasBadgeEl = document.getElementById('gasStatusBadge');
    const gasTitleEl = document.getElementById('gasValueTitle');
    const gasDescEl = document.getElementById('gasValueDesc');
    const gasIconBox = document.getElementById('gasIconBox');
    const gasIcon = document.getElementById('gasIcon');
    const gasRangeBar = document.getElementById('gasRangeBar');

    if (r.isGasAlert) {
      if (gasBadgeEl) {
        gasBadgeEl.textContent = 'Gas Alert!';
        gasBadgeEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-rose-500/20 text-rose-300 border border-rose-500/40 animate-pulse';
      }
      if (gasTitleEl) gasTitleEl.textContent = 'Gas / Smoke Alert';
      if (gasDescEl) gasDescEl.textContent = 'Active-low DO triggered (raw 0)';
      if (gasIconBox) {
        gasIconBox.className = 'p-1.5 rounded-lg bg-rose-500/20 text-rose-400 border border-rose-500/30 shrink-0';
        gasIconBox.innerHTML = '<i id="gasIcon" data-lucide="alert-triangle" class="w-4 h-4" aria-hidden="true"></i>';
      }
      if (gasRangeBar) gasRangeBar.style.width = '100%';
    } else {
      if (gasBadgeEl) {
        gasBadgeEl.textContent = 'Air Safe';
        gasBadgeEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30';
      }
      if (gasTitleEl) gasTitleEl.textContent = 'Nominal / Clean Air';
      if (gasDescEl) gasDescEl.textContent = 'Safe ambient level (raw 1)';
      if (gasIconBox) {
        gasIconBox.className = 'p-1.5 rounded-lg bg-emerald-500/15 text-emerald-400 border border-emerald-500/20 shrink-0';
        gasIconBox.innerHTML = '<i id="gasIcon" data-lucide="shield-check" class="w-4 h-4" aria-hidden="true"></i>';
      }
      if (gasRangeBar) gasRangeBar.style.width = '15%';
    }

    // 4. Rain Card (/smartcity/Rain/value: 0 = Dry / Clear, 1 = Rain Detected)
    const rainBadgeEl = document.getElementById('rainStatusBadge');
    const rainTitleEl = document.getElementById('rainValueTitle');
    const rainDescEl = document.getElementById('rainValueDesc');
    const rainIconBox = document.getElementById('rainIconBox');
    const rainRangeBar = document.getElementById('rainRangeBar');

    if (r.isRaining) {
      if (rainBadgeEl) {
        rainBadgeEl.textContent = 'Rain Alert';
        rainBadgeEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 animate-pulse';
      }
      if (rainTitleEl) rainTitleEl.textContent = 'Rain Detected';
      if (rainDescEl) rainDescEl.textContent = 'Moisture detected on physical surface (raw 1)';
      if (rainIconBox) {
        rainIconBox.className = 'p-1.5 rounded-lg bg-cyan-500/20 text-cyan-400 border border-cyan-500/30 shrink-0';
        rainIconBox.innerHTML = '<i id="rainIcon" data-lucide="cloud-rain" class="w-4 h-4" aria-hidden="true"></i>';
      }
      if (rainRangeBar) rainRangeBar.style.width = '100%';
    } else {
      if (rainBadgeEl) {
        rainBadgeEl.textContent = 'Dry Surface';
        rainBadgeEl.className = 'text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-400 border border-emerald-500/30';
      }
      if (rainTitleEl) rainTitleEl.textContent = 'Clear & Dry';
      if (rainDescEl) rainDescEl.textContent = 'Zero precipitation detected on plate (raw 0)';
      if (rainIconBox) {
        rainIconBox.className = 'p-1.5 rounded-lg bg-amber-500/15 text-amber-400 border border-amber-500/20 shrink-0';
        rainIconBox.innerHTML = '<i id="rainIcon" data-lucide="sun" class="w-4 h-4" aria-hidden="true"></i>';
      }
      if (rainRangeBar) rainRangeBar.style.width = '5%';
    }

    // 5. Heat Index Highlight Card
    const heatValEl = document.getElementById('heatIndexValue');
    const heatUnitEl = document.getElementById('heatIndexUnit');
    const heatStatusEl = document.getElementById('heatStatusBadge');
    const heatDeltaEl = document.getElementById('heatDeltaText');

    if (r.heatIndex != null && !isNaN(r.heatIndex)) {
      const displayHI = this.isFahrenheit ? (r.heatIndex * 9/5 + 32) : r.heatIndex;
      if (heatValEl) heatValEl.textContent = displayHI.toFixed(1);
      if (heatUnitEl) heatUnitEl.textContent = this.isFahrenheit ? '°F' : '°C';

      if (heatStatusEl) {
        if (r.heatIndex >= 38) {
          heatStatusEl.textContent = 'Extreme Heat';
          heatStatusEl.className = 'px-2 py-0.5 rounded text-[10px] font-bold bg-rose-500/15 text-rose-400 border border-rose-500/30';
        } else if (r.heatIndex >= 28) {
          heatStatusEl.textContent = 'Caution / Warm';
          heatStatusEl.className = 'px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-400 border border-amber-500/30';
        } else {
          heatStatusEl.textContent = 'Comfortable';
          heatStatusEl.className = 'px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30';
        }
      }

      if (heatDeltaEl && r.temperature != null) {
        const diff = r.heatIndex - r.temperature;
        heatDeltaEl.textContent = `${diff >= 0 ? '+' : ''}${diff.toFixed(1)}°C vs Base`;
      }
    }

    if (window.lucide) window.lucide.createIcons();
  }

  // =========================================================================
  // 5. 12-HOUR STATISTICAL ANALYSIS (MIN, MAX, AVERAGE)
  // =========================================================================
  render12hStats() {
    const cutoff = Date.now() - TWELVE_HOURS_MS;
    const records = this.historyBuffer.filter(r => r && r.timestamp >= cutoff);

    const countEl = document.getElementById('dataPointsCount');
    if (countEl) {
      countEl.textContent = `${records.length} Actual Point${records.length === 1 ? '' : 's'}`;
    }

    const temps = records.map(r => r.temperature).filter(t => t != null && !isNaN(t));
    const hums = records.map(r => r.humidity).filter(h => h != null && !isNaN(h));
    const gasAlerts = records.filter(r => r.isGasAlert).length;
    const rainEvents = records.filter(r => r.isRaining).length;

    // Temperature (12h)
    const tMinEl = document.getElementById('statTempMin');
    const tMaxEl = document.getElementById('statTempMax');
    const tAvgEl = document.getElementById('statTempAvg');
    if (temps.length > 0) {
      const minT = Math.min(...temps);
      const maxT = Math.max(...temps);
      const avgT = temps.reduce((a, b) => a + b, 0) / temps.length;
      const unit = this.isFahrenheit ? '°F' : '°C';
      const toDisp = (v) => this.isFahrenheit ? (v * 9/5 + 32).toFixed(1) : v.toFixed(1);

      if (tMinEl) tMinEl.textContent = `${toDisp(minT)}${unit}`;
      if (tMaxEl) tMaxEl.textContent = `${toDisp(maxT)}${unit}`;
      if (tAvgEl) tAvgEl.textContent = `${toDisp(avgT)}${unit}`;
    } else {
      if (tMinEl) tMinEl.textContent = '--';
      if (tMaxEl) tMaxEl.textContent = '--';
      if (tAvgEl) tAvgEl.textContent = '--';
    }

    // Humidity (12h)
    const hMinEl = document.getElementById('statHumMin');
    const hMaxEl = document.getElementById('statHumMax');
    const hAvgEl = document.getElementById('statHumAvg');
    if (hums.length > 0) {
      const minH = Math.min(...hums);
      const maxH = Math.max(...hums);
      const avgH = hums.reduce((a, b) => a + b, 0) / hums.length;

      if (hMinEl) hMinEl.textContent = `${minH.toFixed(0)}%`;
      if (hMaxEl) hMaxEl.textContent = `${maxH.toFixed(0)}%`;
      if (hAvgEl) hAvgEl.textContent = `${avgH.toFixed(0)}%`;
    } else {
      if (hMinEl) hMinEl.textContent = '--';
      if (hMaxEl) hMaxEl.textContent = '--';
      if (hAvgEl) hAvgEl.textContent = '--';
    }

    // Gas Safety (12h)
    const gasStateEl = document.getElementById('statGasState');
    const gasAlertsEl = document.getElementById('statGasAlerts');
    if (gasStateEl) {
      gasStateEl.textContent = gasAlerts === 0 ? '100% Safe' : `${gasAlerts} Alerts`;
      gasStateEl.className = gasAlerts === 0 ? 'text-emerald-400 font-bold' : 'text-rose-400 font-bold';
    }
    if (gasAlertsEl) {
      gasAlertsEl.textContent = `${gasAlerts} Event${gasAlerts === 1 ? '' : 's'}`;
    }

    // Precipitation (12h)
    const rainEventsEl = document.getElementById('statRainEvents');
    const rainCondEl = document.getElementById('statRainCondition');
    if (rainEventsEl) {
      rainEventsEl.textContent = `${rainEvents} Event${rainEvents === 1 ? '' : 's'}`;
    }
    if (rainCondEl) {
      rainCondEl.textContent = rainEvents > 0 ? 'Moisture Active' : 'Dry Ground';
      rainCondEl.className = rainEvents > 0 ? 'text-cyan-400 font-bold' : 'text-emerald-400 font-bold';
    }
  }

  // =========================================================================
  // 6. 12-HOUR TELEMETRY GRAPHS (ZERO DUMMY DATA)
  // =========================================================================
  initChart() {
    const canvas = document.getElementById('twelveHourChartCanvas');
    if (!canvas) return;

    const ctx = canvas.getContext('2d');
    this.chart = new Chart(ctx, {
      type: 'line',
      data: {
        labels: [],
        datasets: [
          {
            label: 'Temperature',
            data: [],
            borderColor: '#f43f5e',
            backgroundColor: 'rgba(244, 63, 94, 0.08)',
            borderWidth: 2.5,
            pointRadius: 3,
            tension: 0.3,
            fill: true,
            yAxisID: 'yLeft'
          },
          {
            label: 'Humidity (%)',
            data: [],
            borderColor: '#38bdf8',
            backgroundColor: 'rgba(56, 189, 248, 0.08)',
            borderWidth: 2.5,
            pointRadius: 3,
            tension: 0.3,
            fill: true,
            yAxisID: 'yRight'
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 300 },
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: 'rgba(10, 15, 29, 0.95)',
            titleColor: '#e2e8f0',
            bodyColor: '#cbd5e1',
            borderColor: 'rgba(255, 255, 255, 0.12)',
            borderWidth: 1,
            padding: 10,
            usePointStyle: true
          }
        },
        scales: {
          x: {
            grid: { color: 'rgba(255, 255, 255, 0.04)', drawBorder: false },
            ticks: { color: '#64748b', font: { size: 10, family: 'JetBrains Mono' }, maxTicksLimit: 8 }
          },
          yLeft: {
            type: 'linear',
            position: 'left',
            grid: { color: 'rgba(255, 255, 255, 0.04)', drawBorder: false },
            ticks: {
              color: '#f43f5e',
              font: { size: 10, family: 'JetBrains Mono' },
              callback: (v) => `${v}${this.isFahrenheit ? '°F' : '°C'}`
            }
          },
          yRight: {
            type: 'linear',
            position: 'right',
            min: 0,
            max: 100,
            grid: { drawOnChartArea: false },
            ticks: {
              color: '#38bdf8',
              font: { size: 10, family: 'JetBrains Mono' },
              callback: (v) => `${v}%`
            }
          }
        }
      }
    });

    this.applyChartTheme(document.documentElement.classList.contains('light-theme'));
    this.update12hChart();
  }

  update12hChart() {
    if (!this.chart) return;

    const overlay = document.getElementById('chartLoadingOverlay');
    const cutoff = Date.now() - TWELVE_HOURS_MS;
    const records = this.historyBuffer.filter(r => r && r.timestamp >= cutoff);

    if (records.length > 0 && overlay) {
      overlay.classList.add('hidden');
    }

    const labels = records.map(r => {
      const d = new Date(r.timestamp);
      return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    });

    const activeTab = this.activeChartTab;

    if (activeTab === 'climate') {
      const temps = records.map(r => {
        if (r.temperature == null) return null;
        return this.isFahrenheit ? +(r.temperature * 9/5 + 32).toFixed(1) : +(r.temperature).toFixed(1);
      });
      const hums = records.map(r => r.humidity != null ? +r.humidity.toFixed(1) : null);

      this.chart.data.labels = labels;
      this.chart.data.datasets = [
        {
          label: `Temperature (${this.isFahrenheit ? '°F' : '°C'})`,
          data: temps,
          borderColor: '#f43f5e',
          backgroundColor: 'rgba(244, 63, 94, 0.08)',
          borderWidth: 2.5,
          pointRadius: records.length > 30 ? 0 : 3,
          tension: 0.3,
          fill: true,
          yAxisID: 'yLeft'
        },
        {
          label: 'Humidity (%)',
          data: hums,
          borderColor: '#38bdf8',
          backgroundColor: 'rgba(56, 189, 248, 0.08)',
          borderWidth: 2.5,
          pointRadius: records.length > 30 ? 0 : 3,
          tension: 0.3,
          fill: true,
          yAxisID: 'yRight'
        }
      ];

      this.chart.options.scales.yLeft.display = true;
      this.chart.options.scales.yLeft.min = undefined;
      this.chart.options.scales.yLeft.max = undefined;
      this.chart.options.scales.yLeft.ticks.stepSize = undefined;
      this.chart.options.scales.yLeft.ticks.color = '#f43f5e';
      this.chart.options.scales.yLeft.ticks.callback = (v) => `${v}${this.isFahrenheit ? '°F' : '°C'}`;

      this.chart.options.scales.yRight.display = true;
      this.chart.options.scales.yRight.min = 0;
      this.chart.options.scales.yRight.max = 100;
      this.chart.options.scales.yRight.ticks.color = '#38bdf8';
      this.chart.options.scales.yRight.ticks.callback = (v) => `${v}%`;
      if (this.chart.options.plugins?.tooltip) {
        this.chart.options.plugins.tooltip.callbacks = {};
      }

    } else if (activeTab === 'gas') {
      // Inverted from raw active-LOW MQ-2 DO (raw 1 = Safe -> 0; raw 0 = Alert -> 1)
      const gasLevels = records.map(r => r.isGasAlert ? 1 : 0);
      const hasAlert = gasLevels.some(v => v === 1);

      this.chart.data.labels = labels;
      this.chart.data.datasets = [
        {
          label: 'Gas Safety State (0=Safe, 1=Alert • MQ-2 raw: 1=Safe, 0=Alert)',
          data: gasLevels,
          borderColor: hasAlert ? '#f43f5e' : '#10b981',
          backgroundColor: hasAlert ? 'rgba(244, 63, 94, 0.12)' : 'rgba(16, 185, 129, 0.10)',
          borderWidth: 2.5,
          pointRadius: 4,
          stepped: true,
          fill: true,
          yAxisID: 'yLeft'
        }
      ];

      this.chart.options.scales.yLeft.display = true;
      this.chart.options.scales.yLeft.min = 0;
      this.chart.options.scales.yLeft.max = 1;
      this.chart.options.scales.yLeft.ticks.stepSize = 1;
      this.chart.options.scales.yLeft.ticks.color = hasAlert ? '#f43f5e' : '#10b981';
      this.chart.options.scales.yLeft.ticks.callback = (v) => v === 0 ? 'Safe' : (v === 1 ? 'Alert' : '');
      this.chart.options.scales.yRight.display = false;
      if (this.chart.options.plugins?.tooltip) {
        this.chart.options.plugins.tooltip.callbacks = {
          label: (ctx) => ctx.parsed.y === 1
            ? 'Gas / Smoke Alert (MQ-2 raw DO: 0)'
            : 'Safe / Clean Air (MQ-2 raw DO: 1)'
        };
      }

    } else if (activeTab === 'rain') {
      // Matches verified hardware directly (0 = Dry/Clear, 1 = Rain Detected)
      const rainLevels = records.map(r => r.isRaining ? 1 : 0);

      this.chart.data.labels = labels;
      this.chart.data.datasets = [
        {
          label: 'Precipitation State (0=Dry, 1=Rain)',
          data: rainLevels,
          borderColor: '#06b6d4',
          backgroundColor: 'rgba(6, 182, 212, 0.12)',
          borderWidth: 2.5,
          pointRadius: 4,
          stepped: true,
          fill: true,
          yAxisID: 'yLeft'
        }
      ];

      this.chart.options.scales.yLeft.display = true;
      this.chart.options.scales.yLeft.min = 0;
      this.chart.options.scales.yLeft.max = 1;
      this.chart.options.scales.yLeft.ticks.stepSize = 1;
      this.chart.options.scales.yLeft.ticks.color = '#06b6d4';
      this.chart.options.scales.yLeft.ticks.callback = (v) => v === 0 ? 'Dry' : (v === 1 ? 'Rain' : '');
      this.chart.options.scales.yRight.display = false;
      if (this.chart.options.plugins?.tooltip) {
        this.chart.options.plugins.tooltip.callbacks = {
          label: (ctx) => ctx.parsed.y === 1
            ? 'Rain Detected (Rain raw: 1)'
            : 'Clear & Dry (Rain raw: 0)'
        };
      }
    }

    this.chart.update('none');
  }

  // =========================================================================
  // 7. CONTROLS, CLOCK & STATUS
  // =========================================================================
  bindControls() {
    // Unit Toggle
    const unitBtn = document.getElementById('tempUnitToggleBtn');
    if (unitBtn) {
      unitBtn.addEventListener('click', () => {
        this.isFahrenheit = !this.isFahrenheit;
        unitBtn.textContent = this.isFahrenheit ? '°F / °C' : '°C / °F';
        
        const lastRec = this.historyBuffer[this.historyBuffer.length - 1];
        if (lastRec) this.renderLiveCards(lastRec);
        this.render12hStats();
        this.update12hChart();
        if (this.latestForecast) this.renderHardwareForecast(this.latestForecast);
        if (this.weeklyData) this.renderWeeklyChart();
      });
    }

    // Refresh Button
    const refreshBtn = document.getElementById('manualRefreshBtn');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        const icon = document.getElementById('refreshIcon');
        if (icon) icon.classList.add('animate-spin');
        this.triggerRestFallback().finally(() => {
          setTimeout(() => {
            if (icon) icon.classList.remove('animate-spin');
          }, 600);
        });
      });
    }

    // Graph Tabs
    const btnClimate = document.getElementById('btnTabClimate');
    const btnGas = document.getElementById('btnTabGas');
    const btnRain = document.getElementById('btnTabRain');
    const label = document.getElementById('chartActiveMetricLabel');

    const setTab = (tab) => {
      this.activeChartTab = tab;
      [btnClimate, btnGas, btnRain].forEach(b => {
        if (b) {
          b.className = 'px-2.5 py-1 rounded-lg text-slate-400 hover:text-white transition';
        }
      });

      if (tab === 'climate') {
        if (btnClimate) btnClimate.className = 'px-2.5 py-1 rounded-lg bg-sky-500/20 text-sky-300 font-bold transition';
        if (label) label.textContent = 'Temperature & Humidity Trend';
      } else if (tab === 'gas') {
        if (btnGas) btnGas.className = 'px-2.5 py-1 rounded-lg bg-emerald-500/20 text-emerald-300 font-bold transition';
        if (label) label.textContent = 'Gas & Air Safety Timeline';
      } else if (tab === 'rain') {
        if (btnRain) btnRain.className = 'px-2.5 py-1 rounded-lg bg-cyan-500/20 text-cyan-300 font-bold transition';
        if (label) label.textContent = 'Precipitation Detection Timeline';
      }

      this.update12hChart();
    };

    if (btnClimate) btnClimate.addEventListener('click', () => setTab('climate'));
    if (btnGas) btnGas.addEventListener('click', () => setTab('gas'));
    if (btnRain) btnRain.addEventListener('click', () => setTab('rain'));

    // 7-Day Hardware Min/Max Metric Tabs (Combined, Temperature, Humidity)
    const wBoth = document.getElementById('btnWeeklyBoth');
    const wTemp = document.getElementById('btnWeeklyTemp');
    const wHum = document.getElementById('btnWeeklyHum');
    const setWeeklyTab = (metric) => {
      this.activeWeeklyMetric = metric;
      [wBoth, wTemp, wHum].forEach((b) => {
        if (b) b.className = 'px-3 min-h-[36px] rounded-md text-slate-400 hover:text-white transition cursor-pointer';
      });
      if (metric === 'both' && wBoth) {
        wBoth.className = 'px-3 min-h-[36px] rounded-md bg-sky-500/20 text-sky-300 font-bold transition cursor-pointer';
      } else if (metric === 'temperature' && wTemp) {
        wTemp.className = 'px-3 min-h-[36px] rounded-md bg-rose-500/20 text-rose-300 font-bold transition cursor-pointer';
      } else if (metric === 'humidity' && wHum) {
        wHum.className = 'px-3 min-h-[36px] rounded-md bg-sky-500/20 text-sky-300 font-bold transition cursor-pointer';
      }
      if (this.weeklyData) this.renderWeeklyChart();
    };
    if (wBoth) wBoth.addEventListener('click', () => setWeeklyTab('both'));
    if (wTemp) wTemp.addEventListener('click', () => setWeeklyTab('temperature'));
    if (wHum) wHum.addEventListener('click', () => setWeeklyTab('humidity'));
  }

  updateConnectionStatus(connected) {
    this.isConnected = connected;
    const badge = document.getElementById('connectionBadge');
    const text = document.getElementById('connectionStatusText');
    if (!badge || !text) return;

    if (connected) {
      badge.className = 'flex items-center gap-2 px-3 py-1.5 rounded-xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 text-xs font-semibold shadow-sm';
      text.textContent = 'Live Connected';
      badge.querySelector('.animate-ping')?.classList.remove('bg-rose-400');
      badge.querySelector('.animate-ping')?.classList.add('bg-emerald-400');
    } else {
      badge.className = 'flex items-center gap-2 px-3 py-1.5 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-400 text-xs font-semibold shadow-sm';
      text.textContent = 'Reconnecting...';
      badge.querySelector('.animate-ping')?.classList.remove('bg-emerald-400');
      badge.querySelector('.animate-ping')?.classList.add('bg-rose-400');
    }
  }

  updateLastUpdatedTime(timestamp) {
    const el = document.getElementById('lastUpdatedText');
    if (el) {
      el.textContent = new Date(timestamp).toLocaleTimeString('en-GB');
    }
  }

  async fetchHardwareForecast() {
    try {
      const res = await fetch('/api/forecast?module=temperature&horizon=6h&model=ridge_ar', { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (data?.success) {
        this.latestForecast = data;
        this.renderHardwareForecast(data);
      }
    } catch (_) {}
  }

  renderHardwareForecast(data) {
    const unit = this.isFahrenheit ? '°F' : '°C';
    const conv = (c) => typeof c === 'number' ? (this.isFahrenheit ? (c * 1.8 + 32).toFixed(1) : c.toFixed(1)) : '--';
    const lastPt = data.forecast?.[data.forecast.length - 1];
    const m = data.metrics?.primaryModel || {};

    const provEl = document.getElementById('sensorForecastProvenance');
    if (provEl) provEl.textContent = `${data.model} • ${data.dataset?.provenance || ''}`;

    const hwEl = document.getElementById('sensorForecastHwVal');
    if (hwEl && lastPt) hwEl.textContent = `${conv(lastPt.predicted)} ${unit}`;

    const apiEl = document.getElementById('sensorForecastApiVal');
    if (apiEl && lastPt) apiEl.textContent = lastPt.weatherApiForecast != null ? `${conv(lastPt.weatherApiForecast)} ${unit}` : '--';

    const errEl = document.getElementById('sensorForecastErrVal');
    if (errEl && m.mae != null && m.rmse != null) {
      const mae = this.isFahrenheit ? (m.mae * 1.8).toFixed(2) : m.mae.toFixed(2);
      const rmse = this.isFahrenheit ? (m.rmse * 1.8).toFixed(2) : m.rmse.toFixed(2);
      errEl.textContent = `${mae} / ${rmse} ${unit}`;
    }
  }

  // =========================================================================
  // 8. LAST 7 DAYS HARDWARE MIN / MAX (TEMPERATURE & HUMIDITY ONLY)
  // =========================================================================
  initWeeklyChart() {
    const canvas = document.getElementById('weeklyTrendChartCanvas');
    if (!canvas) return;
    const isLight = document.documentElement.classList.contains('light-theme');
    const gridColor = isLight ? 'rgba(15, 23, 42, 0.08)' : 'rgba(255, 255, 255, 0.06)';
    const tickColor = isLight ? '#475569' : '#94a3b8';

    this.weeklyChart = new Chart(canvas.getContext('2d'), {
      type: 'line',
      data: { labels: [], datasets: [] },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: {
            display: true,
            position: 'top',
            align: 'end',
            labels: {
              color: tickColor,
              usePointStyle: true,
              boxWidth: 8,
              font: { size: 11, family: 'Inter, sans-serif' }
            }
          },
          tooltip: {
            backgroundColor: isLight ? 'rgba(255, 255, 255, 0.98)' : 'rgba(15, 23, 42, 0.96)',
            titleColor: isLight ? '#0f172a' : '#f1f5f9',
            bodyColor: isLight ? '#334155' : '#cbd5e1',
            borderColor: isLight ? '#cbd5e1' : 'rgba(148, 163, 184, 0.25)',
            borderWidth: 1,
            padding: 10,
            usePointStyle: true
          }
        },
        scales: {
          x: {
            grid: { color: gridColor, drawBorder: false },
            ticks: { color: tickColor, font: { size: 10, family: 'JetBrains Mono' }, maxRotation: 0 }
          },
          y: {
            type: 'linear',
            position: 'left',
            grid: { color: gridColor, drawBorder: false },
            ticks: { color: tickColor, font: { size: 10, family: 'JetBrains Mono' } }
          },
          yRight: {
            type: 'linear',
            position: 'right',
            display: false,
            min: 0,
            max: 100,
            grid: { drawOnChartArea: false },
            ticks: { color: isLight ? '#0284c7' : '#38bdf8', font: { size: 10, family: 'JetBrains Mono' }, callback: (v) => `${v}%` }
          }
        }
      }
    });
  }

  recordDailySensorSample(record) {
    try {
      const day = new Date(record.timestamp).toISOString().slice(0, 10);
      const raw = localStorage.getItem(STORAGE_KEY_DAILY);
      const map = raw ? JSON.parse(raw) : {};
      const entry = map[day] || { date: day, tempMin: null, tempMax: null, humMin: null, humMax: null, samples: 0 };

      if (typeof record.temperature === 'number' && Number.isFinite(record.temperature)) {
        entry.tempMin = entry.tempMin == null ? record.temperature : Math.min(entry.tempMin, record.temperature);
        entry.tempMax = entry.tempMax == null ? record.temperature : Math.max(entry.tempMax, record.temperature);
      }
      if (typeof record.humidity === 'number' && Number.isFinite(record.humidity)) {
        entry.humMin = entry.humMin == null ? record.humidity : Math.min(entry.humMin, record.humidity);
        entry.humMax = entry.humMax == null ? record.humidity : Math.max(entry.humMax, record.humidity);
      }
      entry.samples = (Number(entry.samples) || 0) + 1;
      map[day] = entry;

      const keys = Object.keys(map).sort().slice(-14);
      const trimmed = {};
      keys.forEach((k) => { trimmed[k] = map[k]; });
      localStorage.setItem(STORAGE_KEY_DAILY, JSON.stringify(trimmed));
    } catch (_) {}
  }

  getLocalDailySensorRows() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_DAILY);
      if (!raw) return [];
      const map = JSON.parse(raw);
      return Object.values(map)
        .filter((d) => d && /^\d{4}-\d{2}-\d{2}$/.test(d.date))
        .map((d) => ({
          date: d.date,
          tempMin: typeof d.tempMin === 'number' ? Math.round(d.tempMin * 10) / 10 : null,
          tempMax: typeof d.tempMax === 'number' ? Math.round(d.tempMax * 10) / 10 : null,
          humMin: typeof d.humMin === 'number' ? Math.round(d.humMin) : null,
          humMax: typeof d.humMax === 'number' ? Math.round(d.humMax) : null,
          samples: Number(d.samples) || 0
        }));
    } catch {
      return [];
    }
  }

  async fetchWeeklyTrend() {
    const badge = document.getElementById('weeklyTrendSourceBadge');
    const emptyMsg = document.getElementById('weeklyTrendEmptyMsg');
    const mergedByDay = new Map();

    // 1. Real hardware history logged on server (data/hardware_telemetry.jsonl)
    try {
      const res = await fetch('/api/sensors/history-7d', { cache: 'no-store' });
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data?.days)) {
          data.days.forEach((d) => {
            mergedByDay.set(d.date, {
              date: d.date,
              tempMin: typeof d.tempMin === 'number' ? d.tempMin : null,
              tempMax: typeof d.tempMax === 'number' ? d.tempMax : null,
              humMin: typeof d.humMin === 'number' ? d.humMin : null,
              humMax: typeof d.humMax === 'number' ? d.humMax : null,
              samples: Number(d.samples) || 0
            });
          });
        }
      }
    } catch (_) {}

    // 2. Merge live browser-logged Firebase RTDB daily Min/Max (never overwrite wider real bounds)
    const mergeDay = (row) => {
      const existing = mergedByDay.get(row.date);
      if (!existing) {
        mergedByDay.set(row.date, { ...row });
        return;
      }
      const pickMin = (a, b) => (a == null ? b : (b == null ? a : Math.min(a, b)));
      const pickMax = (a, b) => (a == null ? b : (b == null ? a : Math.max(a, b)));
      mergedByDay.set(row.date, {
        date: row.date,
        tempMin: pickMin(existing.tempMin, row.tempMin),
        tempMax: pickMax(existing.tempMax, row.tempMax),
        humMin: pickMin(existing.humMin, row.humMin),
        humMax: pickMax(existing.humMax, row.humMax),
        samples: Math.max(existing.samples, row.samples)
      });
    };

    this.getLocalDailySensorRows().forEach(mergeDay);

    // 3. Merge live 12h buffer points for today
    if (this.historyBuffer.length > 0) {
      const todayKey = new Date().toISOString().slice(0, 10);
      const todayPts = this.historyBuffer.filter((r) => new Date(r.timestamp).toISOString().slice(0, 10) === todayKey);
      if (todayPts.length > 0) {
        const temps = todayPts.map((r) => r.temperature).filter((v) => typeof v === 'number' && Number.isFinite(v));
        const hums = todayPts.map((r) => r.humidity).filter((v) => typeof v === 'number' && Number.isFinite(v));
        mergeDay({
          date: todayKey,
          tempMin: temps.length ? Math.round(Math.min(...temps) * 10) / 10 : null,
          tempMax: temps.length ? Math.round(Math.max(...temps) * 10) / 10 : null,
          humMin: hums.length ? Math.round(Math.min(...hums)) : null,
          humMax: hums.length ? Math.round(Math.max(...hums)) : null,
          samples: todayPts.length
        });
      }
    }

    const sortedDays = [...mergedByDay.values()].sort((a, b) => a.date.localeCompare(b.date)).slice(-7);

    if (sortedDays.length === 0) {
      this.weeklyData = null;
      if (emptyMsg) emptyMsg.classList.remove('hidden');
      if (badge) {
        badge.className = 'sc-badge sc-badge--neutral whitespace-nowrap';
        badge.textContent = '0/7 Sensor Days Logged';
      }
      return;
    }

    if (emptyMsg) emptyMsg.classList.add('hidden');
    const totalSamples = sortedDays.reduce((a, d) => a + (d.samples || 0), 0);
    this.weeklyData = {
      dates: sortedDays.map((d) => d.date),
      tempMin: sortedDays.map((d) => d.tempMin),
      tempMax: sortedDays.map((d) => d.tempMax),
      humMin: sortedDays.map((d) => d.humMin),
      humMax: sortedDays.map((d) => d.humMax),
      samples: sortedDays.map((d) => d.samples),
      totalSamples
    };

    if (badge) {
      badge.className = sortedDays.length >= 7 ? 'sc-badge sc-badge--good whitespace-nowrap' : 'sc-badge sc-badge--warn whitespace-nowrap';
      badge.textContent = `${sortedDays.length}/7 Sensor Days • ${totalSamples} pts`;
    }
    this.renderWeeklyChart();
  }

  renderWeeklyChart() {
    if (!this.weeklyChart || !this.weeklyData) return;

    const mode = this.activeWeeklyMetric;
    const isBoth = mode === 'both';
    const isTemp = mode === 'temperature';
    const tUnit = this.isFahrenheit ? '°F' : '°C';
    const convT = (v) => {
      if (v == null || !Number.isFinite(v)) return null;
      return this.isFahrenheit ? Math.round((v * 1.8 + 32) * 10) / 10 : Math.round(v * 10) / 10;
    };
    const convH = (v) => (v == null || !Number.isFinite(v)) ? null : Math.round(v);

    const tMinArr = this.weeklyData.tempMin.map(convT);
    const tMaxArr = this.weeklyData.tempMax.map(convT);
    const hMinArr = this.weeklyData.humMin.map(convH);
    const hMaxArr = this.weeklyData.humMax.map(convH);

    const shortLabels = this.weeklyData.dates.map((iso) => {
      const d = new Date(`${iso}T00:00:00`);
      return d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' });
    });

    const prettyDates = this.weeklyData.dates.map((iso) => {
      const d = new Date(`${iso}T00:00:00`);
      return d.toLocaleDateString('en-GB', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
    });

    const minEl = document.getElementById('weeklyStatMin');
    const maxEl = document.getElementById('weeklyStatMax');
    const rdEl = document.getElementById('weeklyStatReadings');

    const minValidT = tMinArr.filter((v) => v != null);
    const maxValidT = tMaxArr.filter((v) => v != null);
    const minValidH = hMinArr.filter((v) => v != null);
    const maxValidH = hMaxArr.filter((v) => v != null);

    if (isBoth) {
      if (minEl) minEl.textContent = `${minValidT.length ? Math.min(...minValidT) + tUnit : '--'} • ${minValidH.length ? Math.min(...minValidH) + '%' : '--'}`;
      if (maxEl) maxEl.textContent = `${maxValidT.length ? Math.max(...maxValidT) + tUnit : '--'} • ${maxValidH.length ? Math.max(...maxValidH) + '%' : '--'}`;
    } else if (isTemp) {
      if (minEl) minEl.textContent = minValidT.length ? `${Math.min(...minValidT)}${tUnit}` : '--';
      if (maxEl) maxEl.textContent = maxValidT.length ? `${Math.max(...maxValidT)}${tUnit}` : '--';
    } else {
      if (minEl) minEl.textContent = minValidH.length ? `${Math.min(...minValidH)}%` : '--';
      if (maxEl) maxEl.textContent = maxValidH.length ? `${Math.max(...maxValidH)}%` : '--';
    }
    if (rdEl) rdEl.textContent = `${this.weeklyData.totalSamples} pts`;

    this.weeklyChart.data.labels = shortLabels;

    if (isBoth) {
      // Both Temperature (left axis) and Humidity (right axis) — solid Max + dashed Min
      this.weeklyChart.data.datasets = [
        {
          label: `Temp Max (${tUnit})`,
          data: tMaxArr,
          borderColor: '#f43f5e',
          backgroundColor: 'rgba(244, 63, 94, 0.10)',
          borderWidth: 2.5,
          pointRadius: 4,
          pointHoverRadius: 6,
          tension: 0.3,
          fill: '+1',
          yAxisID: 'y'
        },
        {
          label: `Temp Min (${tUnit})`,
          data: tMinArr,
          borderColor: '#fb7185',
          backgroundColor: 'transparent',
          borderWidth: 2,
          borderDash: [5, 4],
          pointRadius: 4,
          pointStyle: 'rectRot',
          pointHoverRadius: 6,
          tension: 0.3,
          fill: false,
          yAxisID: 'y'
        },
        {
          label: 'Humidity Max (%)',
          data: hMaxArr,
          borderColor: '#38bdf8',
          backgroundColor: 'rgba(56, 189, 248, 0.10)',
          borderWidth: 2.5,
          pointRadius: 4,
          pointHoverRadius: 6,
          tension: 0.3,
          fill: '+1',
          yAxisID: 'yRight'
        },
        {
          label: 'Humidity Min (%)',
          data: hMinArr,
          borderColor: '#34d399',
          backgroundColor: 'transparent',
          borderWidth: 2,
          borderDash: [5, 4],
          pointRadius: 4,
          pointStyle: 'rectRot',
          pointHoverRadius: 6,
          tension: 0.3,
          fill: false,
          yAxisID: 'yRight'
        }
      ];

      this.weeklyChart.options.scales.y.min = undefined;
      this.weeklyChart.options.scales.y.max = undefined;
      this.weeklyChart.options.scales.y.ticks.color = '#f43f5e';
      this.weeklyChart.options.scales.y.ticks.callback = (v) => `${v}${tUnit}`;
      this.weeklyChart.options.scales.yRight.display = true;
      this.weeklyChart.options.plugins.tooltip.callbacks = {
        title: (items) => {
          const idx = items?.[0]?.dataIndex;
          if (idx == null) return '';
          const count = this.weeklyData.samples?.[idx];
          return `${prettyDates[idx]}${count ? ` • ${count} readings` : ''}`;
        },
        label: (ctx) => {
          const names = ['Temp Max', 'Temp Min', 'Humidity Max', 'Humidity Min'];
          const u = ctx.datasetIndex < 2 ? tUnit : '%';
          return `${names[ctx.datasetIndex]}: ${ctx.parsed.y}${u}`;
        }
      };
    } else {
      const unit = isTemp ? tUnit : '%';
      const maxArr = isTemp ? tMaxArr : hMaxArr;
      const minArr = isTemp ? tMinArr : hMinArr;
      const maxColor = isTemp ? '#f43f5e' : '#38bdf8';
      const minColor = isTemp ? '#38bdf8' : '#34d399';
      const fillBand = isTemp ? 'rgba(244, 63, 94, 0.12)' : 'rgba(56, 189, 248, 0.12)';
      const isLight = document.documentElement.classList.contains('light-theme');

      this.weeklyChart.data.datasets = [
        {
          label: `Daily Max (${unit})`,
          data: maxArr,
          borderColor: maxColor,
          backgroundColor: fillBand,
          borderWidth: 2.5,
          pointRadius: 4.5,
          pointHoverRadius: 6,
          tension: 0.3,
          fill: '+1',
          yAxisID: 'y'
        },
        {
          label: `Daily Min (${unit})`,
          data: minArr,
          borderColor: minColor,
          backgroundColor: 'transparent',
          borderWidth: 2,
          borderDash: [5, 4],
          pointRadius: 4.5,
          pointStyle: 'rectRot',
          pointHoverRadius: 6,
          tension: 0.3,
          fill: false,
          yAxisID: 'y'
        }
      ];

      this.weeklyChart.options.scales.y.min = isTemp ? undefined : 0;
      this.weeklyChart.options.scales.y.max = isTemp ? undefined : 100;
      this.weeklyChart.options.scales.y.ticks.color = isLight ? '#475569' : '#94a3b8';
      this.weeklyChart.options.scales.y.ticks.callback = (v) => `${v}${unit}`;
      this.weeklyChart.options.scales.yRight.display = false;
      this.weeklyChart.options.plugins.tooltip.callbacks = {
        title: (items) => {
          const idx = items?.[0]?.dataIndex;
          if (idx == null) return '';
          const count = this.weeklyData.samples?.[idx];
          return `${prettyDates[idx]}${count ? ` • ${count} readings` : ''}`;
        },
        label: (ctx) => `${ctx.datasetIndex === 0 ? 'Max' : 'Min'}: ${ctx.parsed.y}${unit}`
      };
    }

    this.weeklyChart.update('none');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const app = new MinimalSensorDashboardApp();
  window.sensorDashboardApp = app;
  app.init();
});
