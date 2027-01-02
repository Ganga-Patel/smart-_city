const express = require('express');
const fs = require('fs');
const path = require('path');
const { initializeApp, cert } = require('firebase-admin/app');
const { getDatabase } = require('firebase-admin/database');
const smartcityService = require('./smartcity-service');
const mapplsTrafficService = require('./mappls-traffic-service');
const forecastingService = require('./forecasting-service');
const realtimePredictiveService = require('./realtime-predictive-service');
const fogGatewayService = require('./fog-gateway-service');
const parkingFogService = require('./parking-fog-service');
const fogSecurityService = require('./fog-security-service');
const transitTrackingService = require('./transit-tracking-service');
const healthcareEmergencyService = require('./healthcare-emergency-service');

const app = express();
app.disable('x-powered-by');
const PORT = process.env.PORT || 3000;
const FIREBASE_DB_URL = process.env.FIREBASE_DATABASE_URL || 'https://smartcity-61fad-default-rtdb.firebaseio.com';
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);

function isValidCoords(lat, lon) {
  return Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

function setBoundedCache(map, key, value, ttlMs, maxSize = 200) {
  const now = Date.now();
  if (map.size >= maxSize) {
    for (const [k, v] of map.entries()) {
      if (now - v.timestamp >= ttlMs) map.delete(k);
    }
    if (map.size >= maxSize) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }
  map.set(key, { data: value, timestamp: now });
}

// Initialize Firebase Admin SDK
let db = null;
try {
  const serviceAccount = require(path.join(__dirname, '..', 'smartcity-61fad-firebase-adminsdk-fbsvc-eea2762ce1.json'));
  initializeApp({
    credential: cert(serviceAccount),
    databaseURL: "https://smartcity-61fad-default-rtdb.firebaseio.com/"
  });
  db = getDatabase();
  fogGatewayService.setFirebaseDb(db);
  parkingFogService.setFirebaseDb(db);
  transitTrackingService.setFirebaseDb(db);
  console.log("🔥 Firebase Admin SDK connected to smartcity-61fad-default-rtdb");
} catch (err) {
  console.error("⚠️ Failed to initialize Firebase Admin SDK:", err.message);
}

// Middleware for JSON parsing and URL encoding with explicit payload limits
app.use(express.json({ limit: '100kb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ success: false, error: 'Invalid JSON request body' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ success: false, error: 'Request payload too large' });
  }
  return next(err);
});

// Security headers, cache-control & CORS middleware
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(), microphone=()');

  const reqOrigin = req.headers.origin;
  if (ALLOWED_ORIGINS.length > 0) {
    if (reqOrigin && ALLOWED_ORIGINS.includes(reqOrigin)) {
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Vary', 'Origin');
    }
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');

  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');
    res.setHeader('Surrogate-Control', 'no-store');
  }

  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

// Serve static files (cache icons/logos briefly; keep HTML/JS fresh)
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (/\.(png|jpg|jpeg|svg|webp|ico)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=3600');
    } else {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    }
  }
}));

// =========================================================================
// UNIFIED SMART CITY DASHBOARD API ENDPOINT
// =========================================================================

/**
 * GET /api/dashboard-data
 * Single Unified Dashboard Data Endpoint:
 * 1. Firebase Sensor Telemetry (Temperature & Humidity, Rain, Gas)
 * 2. External Weather Information for Anand, Gujarat, India ONLY
 * 3. Air Quality Information for Anand, Gujarat, India ONLY
 * 4. API keys read dynamically from existing text files
 * 5. Clean production payload (no keys, no provider logos, no debug clutter)
 */
app.get('/api/dashboard-data', async (req, res) => {
  try {
    const data = await smartcityService.getUnifiedDashboardData(db);
    res.json(data);
  } catch (err) {
    console.error("Error fetching unified dashboard data:", err);
    res.status(500).json({
      success: false,
      error: 'Unable to fetch unified dashboard data',
      location: smartcityService.FIXED_LOCATION,
      timestamp: new Date().toISOString()
    });
  }
});

// =========================================================================
// GEOCODING & LOCATION SEARCH ENDPOINT (PHASE 3)
// =========================================================================

// In-memory geocoding search cache (10 min TTL)
const searchCache = new Map();
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;

// Curated Anand urban landmarks for zero-latency instant match
const ANAND_LANDMARKS = [
  {
    name: 'Anand City Center',
    display_name: 'Anand City Center, Anand, Gujarat, India',
    lat: 22.5645,
    lon: 72.9289,
    type: 'city'
  },
  {
    name: 'Vallabh Vidyanagar',
    display_name: 'Vallabh Vidyanagar (V.V. Nagar), Anand, Gujarat, India',
    lat: 22.5516,
    lon: 72.9300,
    type: 'suburb'
  },
  {
    name: 'Sardar Patel University (SPU)',
    display_name: 'Sardar Patel University, Vallabh Vidyanagar, Anand, Gujarat, India',
    lat: 22.5532,
    lon: 72.9242,
    type: 'university'
  },
  {
    name: 'Anand Railway Junction',
    display_name: 'Station Road, Anand Railway Junction, Anand, Gujarat, India',
    lat: 22.5640,
    lon: 72.9550,
    type: 'station'
  },
  {
    name: 'Borsad Chokdi',
    display_name: 'Borsad Chokdi Arterial Intersection, Anand, Gujarat, India',
    lat: 22.5450,
    lon: 72.9460,
    type: 'junction'
  },
  {
    name: 'Amul Dairy Plant & Museum',
    display_name: 'Amul Dairy Road, Anand, Gujarat, India',
    lat: 22.5583,
    lon: 72.9602,
    type: 'landmark'
  },
  {
    name: 'National Dairy Development Board (NDDB)',
    display_name: 'NDDB Campus, Anand, Gujarat, India',
    lat: 22.5690,
    lon: 72.9340,
    type: 'institution'
  },
  {
    name: 'Samarkha Crossing (NH 48)',
    display_name: 'Samarkha Expressway Junction, NH 48, Anand, Gujarat, India',
    lat: 22.5760,
    lon: 72.9780,
    type: 'highway'
  }
];

/**
 * GET /api/location/search?q=...
 * Proxies OpenStreetMap Nominatim geocoding with caching, rate-limit protection,
 * and curated local landmarks for Anand, Gujarat.
 */
app.get('/api/location/search', async (req, res) => {
  const query = String(req.query.q || '').trim().slice(0, 100);
  if (!query || query.length < 2) {
    return res.json([]);
  }

  const queryLower = query.toLowerCase();

  // Check cache
  const cached = searchCache.get(queryLower);
  if (cached && (Date.now() - cached.timestamp < SEARCH_CACHE_TTL_MS)) {
    return res.json(cached.data);
  }

  // Filter curated Anand landmarks first
  const landmarkMatches = ANAND_LANDMARKS.filter(l => 
    l.name.toLowerCase().includes(queryLower) ||
    l.display_name.toLowerCase().includes(queryLower)
  );

  try {
    // Forward to Nominatim (OpenStreetMap Geocoding)
    const nominatimUrl = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(query)}&format=json&addressdetails=1&limit=5`;
    const response = await fetch(nominatimUrl, {
      headers: {
        'User-Agent': 'SmartCityDashboard/1.0'
      },
      signal: AbortSignal.timeout(6000)
    });

    let externalResults = [];
    if (response.ok) {
      const items = await response.json();
      externalResults = items.map(item => ({
        name: item.name || (item.display_name ? item.display_name.split(',')[0].trim() : query),
        display_name: item.display_name,
        lat: parseFloat(item.lat),
        lon: parseFloat(item.lon),
        type: item.type || item.class || 'location'
      }));
    }

    // Merge curated landmarks with external results (deduplicating)
    const combined = [...landmarkMatches];
    externalResults.forEach(ext => {
      const isDuplicate = combined.some(c => 
        Math.abs(c.lat - ext.lat) < 0.005 && Math.abs(c.lon - ext.lon) < 0.005
      );
      if (!isDuplicate) {
        combined.push(ext);
      }
    });

    const finalResults = combined.slice(0, 6);
    setBoundedCache(searchCache, queryLower, finalResults, SEARCH_CACHE_TTL_MS, 200);
    res.json(finalResults);
  } catch (err) {
    console.error('Error in /api/location/search:', err.message);
    res.json(landmarkMatches);
  }
});

/**
 * GET /api/location/reverse?lat=...&lon=...
 * Reverse geocodes GPS coordinates to human-readable city, town, or locality name.
 */
app.get('/api/location/reverse', async (req, res) => {
  const rawLat = req.query.lat;
  const rawLon = req.query.lon;
  const lat = rawLat !== undefined && rawLat !== '' ? Number(rawLat) : NaN;
  const lon = rawLon !== undefined && rawLon !== '' ? Number(rawLon) : NaN;

  if (!isValidCoords(lat, lon)) {
    return res.status(400).json({ success: false, error: 'Invalid lat or lon query parameters' });
  }

  try {
    const nominatimUrl = `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}&format=json&addressdetails=1`;
    const response = await fetch(nominatimUrl, {
      headers: {
        'User-Agent': 'SmartCityDashboard/1.0 (contact@smartcity.local)'
      },
      signal: AbortSignal.timeout(6000)
    });

    if (response.ok) {
      const data = await response.json();
      const addr = data.address || {};
      const name = addr.city || addr.town || addr.village || addr.suburb || addr.municipality || addr.county || addr.state_district || data.name || 'Current Location';
      const state = addr.state || addr.country || '';
      const displayName = state ? `${name}, ${state}` : (data.display_name ? data.display_name.split(',').slice(0, 2).join(',').trim() : name);

      return res.json({
        success: true,
        name,
        display_name: displayName,
        lat,
        lon
      });
    }
    throw new Error('Nominatim reverse lookup HTTP error');
  } catch (err) {
    console.warn('Reverse geocode error:', err.message);
    res.json({
      success: true,
      name: 'Nearest Location',
      display_name: `${lat.toFixed(3)}° N, ${lon.toFixed(3)}° E`,
      lat,
      lon
    });
  }
});

// =========================================================================
// ON-DEMAND COORDINATES WEATHER & TEMPERATURE ENDPOINT (OPTION A)
// =========================================================================

// In-memory cache for searched location weather (5 min TTL)
const locationWeatherCache = new Map();
const LOCATION_WEATHER_TTL_MS = 5 * 60 * 1000;

function decodeWmoWeatherCode(code) {
  switch (code) {
    case 0:
      return { condition: 'Clear Sky', icon: 'https://cdn.worldweatheronline.com/images/wsymbols01_png_64/wsymbol_0001_sunny.png' };
    case 1:
      return { condition: 'Mainly Clear', icon: 'https://cdn.worldweatheronline.com/images/wsymbols01_png_64/wsymbol_0002_sunny_intervals.png' };
    case 2:
      return { condition: 'Partly Cloudy', icon: 'https://cdn.worldweatheronline.com/images/wsymbols01_png_64/wsymbol_0002_sunny_intervals.png' };
    case 3:
      return { condition: 'Overcast', icon: 'https://cdn.worldweatheronline.com/images/wsymbols01_png_64/wsymbol_0003_white_cloud.png' };
    case 45:
    case 48:
      return { condition: 'Fog / Mist', icon: 'https://cdn.worldweatheronline.com/images/wsymbols01_png_64/wsymbol_0006_mist.png' };
    case 51:
    case 53:
    case 55:
      return { condition: 'Drizzle', icon: 'https://cdn.worldweatheronline.com/images/wsymbols01_png_64/wsymbol_0009_light_rain_showers.png' };
    case 61:
    case 63:
    case 65:
      return { condition: 'Rain', icon: 'https://cdn.worldweatheronline.com/images/wsymbols01_png_64/wsymbol_0018_cloudy_with_heavy_rain.png' };
    case 80:
    case 81:
    case 82:
      return { condition: 'Rain Showers', icon: 'https://cdn.worldweatheronline.com/images/wsymbols01_png_64/wsymbol_0010_heavy_rain_showers.png' };
    case 95:
    case 96:
    case 99:
      return { condition: 'Thunderstorm', icon: 'https://cdn.worldweatheronline.com/images/wsymbols01_png_64/wsymbol_0016_thundery_showers.png' };
    default:
      return { condition: 'Partly Cloudy', icon: 'https://cdn.worldweatheronline.com/images/wsymbols01_png_64/wsymbol_0002_sunny_intervals.png' };
  }
}

function degreesToCompass(deg) {
  const directions = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const index = Math.round((deg % 360) / 22.5) % 16;
  return directions[index] || 'W';
}

/**
 * GET /api/location/weather?lat=...&lon=...&name=...
 * Returns real-time weather, air quality, and urban traffic telemetry for any searched coordinates worldwide.
 */
app.get('/api/location/weather', async (req, res) => {
  const rawLat = req.query.lat;
  const rawLon = req.query.lon;
  const lat = rawLat !== undefined && rawLat !== '' ? Number(rawLat) : NaN;
  const lon = rawLon !== undefined && rawLon !== '' ? Number(rawLon) : NaN;
  const name = req.query.name ? String(req.query.name).trim().slice(0, 120) : 'Searched Location';

  if (!isValidCoords(lat, lon)) {
    return res.status(400).json({ success: false, error: 'Invalid lat or lon query parameters' });
  }

  // Cache key rounded to 2 decimals (~1.1 km resolution)
  const cacheKey = `${lat.toFixed(2)},${lon.toFixed(2)}`;
  const cached = locationWeatherCache.get(cacheKey);
  if (cached && (Date.now() - cached.timestamp < LOCATION_WEATHER_TTL_MS)) {
    return res.json(cached.data);
  }

  try {
    const weatherUrl = `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,rain,weather_code,wind_speed_10m,wind_direction_10m,surface_pressure,visibility,uv_index&daily=sunrise,sunset,daylight_duration&forecast_days=1&timezone=auto`;
    const airUrl = `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lon}&current=us_aqi,pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone&timezone=auto`;

    // Fetch Weather & Air Quality in parallel
    const [wRes, aRes] = await Promise.all([
      fetch(weatherUrl, { signal: AbortSignal.timeout(6000) }).then(r => r.ok ? r.json() : null).catch(() => null),
      fetch(airUrl, { signal: AbortSignal.timeout(6000) }).then(r => r.ok ? r.json() : null).catch(() => null)
    ]);

    if (!wRes || !wRes.current) {
      throw new Error('Failed to fetch live meteorological data');
    }

    const cur = wRes.current || {};
    const wmo = decodeWmoWeatherCode(cur.weather_code);

    const temp = typeof cur.temperature_2m === 'number' ? cur.temperature_2m : 28.0;
    const humidity = typeof cur.relative_humidity_2m === 'number' ? cur.relative_humidity_2m : 65.0;
    const apparentTemp = typeof cur.apparent_temperature === 'number' ? cur.apparent_temperature : (temp + 1.2);
    const dewPoint = temp - ((100 - humidity) / 5);
    const precip = cur.precipitation ?? cur.rain ?? 0.0;
    const windSpeed = Math.round(cur.wind_speed_10m ?? 10);
    const windDeg = Math.round(cur.wind_direction_10m ?? 270);
    const pressure = Math.round(cur.surface_pressure ?? 1010);
    const visibilityKm = typeof cur.visibility === 'number' ? Math.round((cur.visibility / 1000) * 10) / 10 : null;
    const uvIndex = typeof cur.uv_index === 'number' ? Math.round(cur.uv_index * 10) / 10 : null;
    const rainProb = precip > 0 ? 90 : (cur.weather_code >= 51 ? 65 : 20);

    let finalCondition = wmo.condition;
    let finalIcon = wmo.icon;
    if (precip > 0 && cur.weather_code < 51) {
      finalCondition = 'Active Rain';
      finalIcon = 'https://cdn.worldweatheronline.com/images/wsymbols01_png_64/wsymbol_0017_cloudy_with_light_rain.png';
    }

    // 1. Weather Telemetry Payload
    const weatherPayload = {
      temperature: temp,
      feelsLike: apparentTemp,
      heatIndex: apparentTemp,
      dewPoint: dewPoint,
      minTemp: temp - 4,
      maxTemp: temp + 5,
      condition: finalCondition,
      icon: finalIcon,
      humidity: humidity,
      windSpeed: windSpeed,
      windDegree: windDeg,
      windDirection: degreesToCompass(windDeg),
      pressure: pressure,
      visibility: visibilityKm,
      uvIndex: uvIndex,
      precipitation: precip,
      rainProbability: rainProb
    };

    // 2. Air Quality Telemetry Payload (Worldwide Live Telemetry)
    const airCur = aRes?.current || {};
    const aqiScore = typeof airCur.us_aqi === 'number' ? airCur.us_aqi : 68;
    let aqiStatus = 'Good';
    if (aqiScore > 150) aqiStatus = 'Unhealthy';
    else if (aqiScore > 100) aqiStatus = 'Unhealthy for Sensitive Groups';
    else if (aqiScore > 50) aqiStatus = 'Moderate';

    const airQualityPayload = {
      location: name,
      aqi: aqiScore,
      status: aqiStatus,
      pm25: airCur.pm2_5 ?? 18.2,
      pm10: airCur.pm10 ?? 29.5,
      co: airCur.carbon_monoxide ?? 210,
      no2: airCur.nitrogen_dioxide ?? 8.4,
      so2: airCur.sulphur_dioxide ?? 6.1,
      o3: airCur.ozone ?? 45
    };

    // 3. Urban Traffic Mobility Payload (Worldwide Corridor Telemetry)
    const trafficPayload = await mapplsTrafficService.fetchTrafficForLocation(lat, lon, name);

    // 4. Solar & Lunar Ephemeris Payload
    const astronomyPayload = smartcityService.computeAstronomy(wRes.daily, new Date(), wRes.utc_offset_seconds);

    const payload = {
      success: true,
      location: { lat, lon, name },
      weather: weatherPayload,
      airQuality: airQualityPayload,
      traffic: trafficPayload,
      astronomy: astronomyPayload,
      timestamp: new Date().toISOString()
    };

    setBoundedCache(locationWeatherCache, cacheKey, payload, LOCATION_WEATHER_TTL_MS, 200);
    res.json(payload);
  } catch (err) {
    console.error(`Error fetching telemetry for [${lat}, ${lon}]:`, err.message);
    res.status(500).json({ success: false, error: 'Unable to fetch weather telemetry for location' });
  }
});






// Multi-page clean UI routes (no-cache)
const sendNoCachePage = (fileName) => (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(path.join(__dirname, 'public', fileName));
};

app.get('/map', sendNoCachePage('map.html'));
app.get('/mobility', sendNoCachePage('mobility.html'));
app.get('/services', sendNoCachePage('services.html'));
app.get('/analytics', sendNoCachePage('analytics.html'));
app.get('/security', sendNoCachePage('security.html'));
app.get('/sensors', sendNoCachePage('sensor-dashboard.html'));

// Dedicated Sensor Monitoring Dashboard route
app.get('/sensor-dashboard', sendNoCachePage('sensor-dashboard.html'));

// Dedicated Sensor Telemetry API endpoint
app.get('/api/sensors', async (req, res) => {
  try {
    let fullRaw = null;
    if (db) {
      try {
        const snap = await db.ref('/smartcity').once('value');
        const smartcityNode = snap.val();
        if (smartcityNode) fullRaw = { smartcity: smartcityNode };
      } catch (e) {}
    }
    if (!fullRaw) {
      try {
        const restRes = await fetch(`${FIREBASE_DB_URL.replace(/\/+$/, '')}/smartcity.json`, {
          signal: AbortSignal.timeout(6000)
        });
        if (restRes.ok) {
          const smartcityNode = await restRes.json();
          if (smartcityNode) fullRaw = { smartcity: smartcityNode };
        }
      } catch (e) {}
    }
    const normalized = fullRaw
      ? smartcityService.normalizeFirebaseData(fullRaw)
      : await smartcityService.fetchFirebaseSensorData(db, FIREBASE_DB_URL);
    res.json({ success: true, sensors: normalized, timestamp: Date.now() });
  } catch (err) {
    console.error('Error in /api/sensors:', err.message);
    res.status(500).json({ success: false, error: 'Unable to read live sensor telemetry' });
  }
});

/**
 * GET /api/sensors/history-7d
 * Aggregates real logged Firebase RTDB hardware sensor readings from
 * data/hardware_telemetry.jsonl into up to 7 daily Min/Max buckets for
 * Temperature and Humidity only (no Weather API, no forecast, no gas alerts).
 */
app.get('/api/sensors/history-7d', (req, res) => {
  try {
    const telemetryPath = path.join(__dirname, '..', 'data', 'hardware_telemetry.jsonl');
    if (!fs.existsSync(telemetryPath)) {
      return res.json({ success: true, source: 'hardware_telemetry', totalSamples: 0, daysAvailable: 0, days: [] });
    }

    const lines = fs.readFileSync(telemetryPath, 'utf8').split(/\r?\n/).filter(Boolean);
    const byDay = new Map();
    let totalSamples = 0;

    for (const line of lines) {
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      const day = typeof row?.timestamp === 'string' ? row.timestamp.slice(0, 10) : '';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;

      const temp = Number(row.temperature);
      const hum = Number(row.humidity);

      const entry = byDay.get(day) || {
        date: day,
        tempMin: Infinity,
        tempMax: -Infinity,
        humMin: Infinity,
        humMax: -Infinity,
        samples: 0
      };

      if (Number.isFinite(temp)) {
        if (temp < entry.tempMin) entry.tempMin = temp;
        if (temp > entry.tempMax) entry.tempMax = temp;
      }
      if (Number.isFinite(hum)) {
        if (hum < entry.humMin) entry.humMin = hum;
        if (hum > entry.humMax) entry.humMax = hum;
      }
      entry.samples += 1;
      totalSamples += 1;
      byDay.set(day, entry);
    }

    const days = [...byDay.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-7)
      .map((d) => ({
        date: d.date,
        tempMin: Number.isFinite(d.tempMin) ? Math.round(d.tempMin * 10) / 10 : null,
        tempMax: Number.isFinite(d.tempMax) ? Math.round(d.tempMax * 10) / 10 : null,
        humMin: Number.isFinite(d.humMin) ? Math.round(d.humMin) : null,
        humMax: Number.isFinite(d.humMax) ? Math.round(d.humMax) : null,
        samples: d.samples
      }));

    res.json({
      success: true,
      source: 'hardware_telemetry',
      totalSamples,
      daysAvailable: days.length,
      days
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// MULTI-MODULE PREDICTIVE ANALYTICS & FORECASTING ENDPOINTS (PHASE D)
// =========================================================================

/**
 * GET /api/forecast?module=temperature|traffic&horizon=1h|3h|6h|24h&model=ridge_ar|holt_winters|seasonal_naive
 * Returns time-series predictions, Weather API comparison (for temperature),
 * and recorded dataset/model/evaluation metrics.
 */
app.get('/api/forecast', async (req, res) => {
  try {
    const moduleName = (req.query.module || 'temperature').toLowerCase();
    const horizon = (req.query.horizon || '6h').toLowerCase();
    const model = (req.query.model || 'ridge_ar').toLowerCase();
    const lat = req.query.lat !== undefined ? parseFloat(req.query.lat) : 22.5645;
    const lon = req.query.lon !== undefined ? parseFloat(req.query.lon) : 72.9289;
    const forceRefresh = req.query.refresh === 'true';

    let latestHardwareSensor = null;
    if (moduleName === 'temperature') {
      const cfg = smartcityService.readConfigFromTextFiles();
      latestHardwareSensor = await smartcityService.fetchFirebaseSensorData(db, cfg.firebaseDbUrl);
      forecastingService.appendHardwareSample(latestHardwareSensor);
    }

    const forecast = await forecastingService.getModuleForecast({
      module: moduleName,
      horizon,
      model,
      lat,
      lon,
      forceRefresh,
      latestHardwareSensor
    });
    res.json(forecast);
  } catch (err) {
    console.error('Error generating forecast:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/forecast/metrics
 * Returns all recorded forecasting datasets, horizons, models, and evaluation metrics.
 */
app.get('/api/forecast/metrics', async (req, res) => {
  try {
    let registry = forecastingService.readForecastRegistry();
    if (!registry.runs || Object.keys(registry.runs).length === 0) {
      registry = await forecastingService.evaluateAllModels();
    }
    res.json({ success: true, ...registry });
  } catch (err) {
    console.error('Error reading forecast metrics:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/forecast/evaluate
 * Runs full walk-forward evaluation across modules, models, and horizons and updates registry.
 */
app.post('/api/forecast/evaluate', async (req, res) => {
  try {
    const cfg = smartcityService.readConfigFromTextFiles();
    const latestHardwareSensor = await smartcityService.fetchFirebaseSensorData(db, cfg.firebaseDbUrl);
    forecastingService.appendHardwareSample(latestHardwareSensor);

    const registry = await forecastingService.evaluateAllModels({
      latestHardwareSensor
    });
    res.json({ success: true, ...registry });
  } catch (err) {
    console.error('Error running forecast evaluation:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// REAL-TIME PREDICTIVE STREAMING & PROACTIVE INCIDENT ENDPOINTS
// =========================================================================

/**
 * GET /api/realtime/predictive-summary?module=temperature|traffic|aqi&mode=live|replay
 * Returns current rolling nowcasts (+5m..+60m), live prediction drift,
 * recurring patterns, and proactive incident predictions with mitigations.
 */
app.get('/api/realtime/predictive-summary', async (req, res) => {
  try {
    const moduleName = (req.query.module || 'temperature').toLowerCase();
    const mode = (req.query.mode || 'live').toLowerCase();
    const engine = mode === 'replay' ? realtimePredictiveService.replayEngine : realtimePredictiveService;

    if (mode === 'replay') {
      engine.stepDatasetReplay();
    } else {
      const current = engine.getPredictiveSummary(moduleName);
      if (current.bufferCount === 0) {
        await smartcityService.getUnifiedDashboardData(db);
      }
    }

    res.json(engine.getPredictiveSummary(moduleName));
  } catch (err) {
    console.error('Error generating real-time predictive summary:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/realtime/predictive-stream?module=temperature|traffic|aqi&mode=live|replay
 * Server-Sent Events (SSE) endpoint pushing live predictive analytics every 5 seconds.
 */
app.get('/api/realtime/predictive-stream', async (req, res) => {
  let moduleName = (req.query.module || 'temperature').toLowerCase();
  const mode = (req.query.mode || 'live').toLowerCase();
  const engine = mode === 'replay' ? realtimePredictiveService.replayEngine : realtimePredictiveService;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const sendPacket = () => {
    try {
      const payload = engine.getPredictiveSummary(moduleName);
      res.write(`event: predictive\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch (_) {}
  };

  // Seed initial data if empty
  if (mode === 'replay') {
    engine.stepDatasetReplay();
  } else if (engine.getPredictiveSummary(moduleName).bufferCount === 0) {
    await smartcityService.getUnifiedDashboardData(db).catch(() => {});
  }
  sendPacket();

  const unsub = engine.subscribe(() => {
    sendPacket();
  });

  const intervalId = setInterval(() => {
    if (mode === 'replay') {
      engine.stepDatasetReplay();
    } else {
      sendPacket();
    }
  }, 5000);

  req.on('close', () => {
    clearInterval(intervalId);
    unsub();
    res.end();
  });
});

/**
 * POST /api/realtime/simulate-tick
 * Allows no-hardware verification of proactive incident prediction & drift detection.
 * Body: { preset: 'heat_ramp' | 'traffic_jam' | 'spike' | 'reset', mode?: 'live'|'replay', activeModule?: 'temperature'|'traffic' }
 */
app.post('/api/realtime/simulate-tick', (req, res) => {
  try {
    const { preset, mode, activeModule, module: modName, value, secondaryValue } = req.body || {};
    const engine = mode === 'replay' ? realtimePredictiveService.replayEngine : realtimePredictiveService;
    const result = engine.simulateIncidentScenario(preset, {
      activeModule,
      module: modName,
      value,
      secondaryValue
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =========================================================================
// PHASE A: UNIFIED FOG GATEWAY & LIVE ESP NODE TRACKING ENDPOINTS
// =========================================================================

function feedRealtimeFromFogPacket(packet) {
  if (!packet?.sensors) return;
  const { temperature, humidity } = packet.sensors;
  if (!Number.isFinite(temperature)) return;
  realtimePredictiveService.ingestLiveSnapshot({
    timestamp: new Date(packet.timestamp || Date.now()).toISOString(),
    firebaseSensor: {
      temperature,
      humidity: Number.isFinite(humidity) ? humidity : 55,
      isLive: true
    }
  });
}

/**
 * POST /api/fog/ingest
 * Accepts canonical or legacy telemetry packets from bridge.js / ESP HTTP fallback.
 */
app.post('/api/fog/ingest', async (req, res) => {
  try {
    const body = req.body || {};
    const result = await fogGatewayService.ingestPacket(body, {
      forceQueue: Boolean(body.forceQueue)
    });
    if (!result.quarantined) {
      feedRealtimeFromFogPacket(result.packet);
    }
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/nodes/live
 * Returns registered ESP/Fog nodes with [lat, lon], GPS fix, sensors, status, and breadcrumb trail.
 */
app.get('/api/nodes/live', (req, res) => {
  try {
    res.json({
      success: true,
      ...fogGatewayService.getLiveNodes()
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/nodes/simulate
 * No-hardware simulator endpoint (presets: 'anand_patrol', 'gas_alert', 'offline_queue').
 */
app.post('/api/nodes/simulate', async (req, res) => {
  try {
    const result = await fogGatewayService.simulateNode(req.body || {});
    if (!result.quarantined) {
      feedRealtimeFromFogPacket(result.packet);
    }
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/fog/flush
 * Manually trigger FIFO flush of buffered Fog packets in data/fog_queue.jsonl.
 */
app.post('/api/fog/flush', async (req, res) => {
  try {
    const result = await fogGatewayService.flushQueue();
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// PHASE B: FOG SMART PARKING OCCUPANCY & LATENCY BENCHMARK ENDPOINTS
// =========================================================================

/**
 * GET /api/parking/lots
 * Returns all Anand parking lots, slot availability, recent events, and latest benchmark.
 */
app.get('/api/parking/lots', (req, res) => {
  try {
    res.json(parkingFogService.getLotsSummary());
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/parking/ingest
 * Ingests a parking bay sensor event (from ESP8266 IR node, MQTT bridge, or UI bay toggle).
 */
app.post('/api/parking/ingest', (req, res) => {
  try {
    const result = parkingFogService.ingestParkingEvent(req.body || {});
    res.json({
      ...result,
      summary: parkingFogService.getLotsSummary()
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/parking/stream
 * Server-Sent Events (SSE) pushing live parking lot occupancy changes in real time.
 */
app.get('/api/parking/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const sendSummary = () => {
    try {
      const payload = parkingFogService.getLotsSummary();
      res.write(`event: parking\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch (_) {}
  };

  sendSummary();
  const unsub = parkingFogService.subscribe(() => sendSummary());
  const heartbeatId = setInterval(() => sendSummary(), 15000);

  req.on('close', () => {
    clearInterval(heartbeatId);
    unsub();
    res.end();
  });
});

/**
 * POST /api/parking/simulate
 * Generates dummy parking arrival/departure events for no-hardware verification.
 */
app.post('/api/parking/simulate', (req, res) => {
  try {
    const result = parkingFogService.simulateDummyTraffic(req.body || {});
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/parking/benchmark & POST /api/parking/benchmark
 * Retrieves or runs Fog vs. Cloud MQTT+Firebase latency comparison benchmark.
 */
app.get('/api/parking/benchmark', (req, res) => {
  try {
    const latest = parkingFogService.readLatestBenchmark();
    res.json({ success: true, benchmark: latest });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/parking/benchmark', async (req, res) => {
  try {
    const report = await parkingFogService.runLatencyBenchmark(req.body || {});
    res.json(report);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// =========================================================================
// PHASE C: FOG AI SECURITY (CLUSTERING + ACO) & QUARANTINE ENDPOINTS
// =========================================================================

/**
 * GET /api/security/status
 * Returns node trust scores, quarantine statuses, incidents, and ACO vs. baseline metrics.
 */
app.get('/api/security/status', (req, res) => {
  try {
    res.json(fogSecurityService.getSecurityStatus());
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/security/stream
 * Server-Sent Events (SSE) stream pushing Fog security & trust updates in real time.
 */
app.get('/api/security/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const sendSecurity = () => {
    try {
      const payload = fogSecurityService.getSecurityStatus();
      res.write(`event: security\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch (_) {}
  };

  sendSecurity();
  const unsub = fogSecurityService.subscribe(() => sendSecurity());
  const heartbeatId = setInterval(() => sendSecurity(), 15000);

  req.on('close', () => {
    clearInterval(heartbeatId);
    unsub();
    res.end();
  });
});

/**
 * POST /api/security/simulate-attack
 * Injects attack preset packets (sensor_spoof, packet_flood, gps_teleport, stuck_fault) through Fog gateway.
 */
app.post('/api/security/simulate-attack', async (req, res) => {
  try {
    const result = await fogGatewayService.simulateAttack(req.body || {});
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/security/aco/train
 * Runs ACO feature selection + K-Means calibration and persists data/security_aco_benchmark.json.
 */
app.post('/api/security/aco/train', (req, res) => {
  try {
    const benchmark = fogSecurityService.runAcoOptimization({ ...(req.body || {}), persist: true });
    fogSecurityService.notifySubscribers();
    res.json({ success: true, benchmark });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/security/quarantine/:nodeId & POST /api/security/release/:nodeId
 * Manual operator quarantine or trust release controls.
 */
app.post('/api/security/quarantine/:nodeId', (req, res) => {
  try {
    const nodeSecurity = fogSecurityService.quarantineNode(
      req.params.nodeId,
      req.body?.reason || 'Manual operator quarantine'
    );
    res.json({ success: true, nodeSecurity, status: fogSecurityService.getSecurityStatus() });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/security/release/:nodeId', (req, res) => {
  try {
    const nodeSecurity = fogSecurityService.releaseNode(req.params.nodeId);
    res.json({ success: true, nodeSecurity, status: fogSecurityService.getSecurityStatus() });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =========================================================================
// PHASE E: LIVE VEHICLE / CITY BUS GPS TRACKING ENDPOINTS
// =========================================================================

app.get('/api/transit/vehicles', (req, res) => {
  try {
    res.json(transitTrackingService.getFleetSummary());
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.post('/api/transit/ingest', (req, res) => {
  try {
    const result = transitTrackingService.ingestVehicleGps(req.body || {});
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.get('/api/transit/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  const sendFleet = () => {
    try {
      res.write(`event: transit\ndata: ${JSON.stringify(transitTrackingService.getFleetSummary())}\n\n`);
    } catch (_) {}
  };

  sendFleet();
  const unsub = transitTrackingService.subscribe(() => sendFleet());
  const heartbeatId = setInterval(() => sendFleet(), 15000);

  req.on('close', () => {
    clearInterval(heartbeatId);
    unsub();
    res.end();
  });
});

app.get('/api/transit/eta', (req, res) => {
  try {
    const result = transitTrackingService.getCitizenEtaForLocation({
      stopKey: req.query.stopKey,
      stopName: req.query.stopName,
      routeId: req.query.routeId,
      lat: req.query.lat,
      lon: req.query.lon
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/transit/simulate', (req, res) => {
  try {
    const { action = 'step', intervalMs = 2000, scenario, delayedVehicleId } = req.body || {};
    let summary;
    if (scenario) {
      transitTrackingService.setSimulationScenario(scenario, delayedVehicleId);
    }
    if (action === 'start') {
      summary = transitTrackingService.startAutoSimulation(intervalMs);
    } else if (action === 'stop') {
      summary = transitTrackingService.stopAutoSimulation();
    } else if (action === 'scenario') {
      summary = transitTrackingService.getFleetSummary();
    } else {
      summary = transitTrackingService.stepFleet();
    }
    res.json(summary);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// =========================================================================
// PHASE F: HEALTHCARE SERVICES & EMERGENCY RESPONSE ENDPOINTS
// =========================================================================

app.get('/api/healthcare/places', (req, res) => {
  try {
    res.json({
      success: true,
      presetPlaces: healthcareEmergencyService.getPresetPlaces(),
      emergencyHelplines: healthcareEmergencyService.getEmergencyHelplines()
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

app.get('/api/healthcare/nearby', async (req, res) => {
  try {
    const data = await healthcareEmergencyService.getNearbyHealthcare({
      placeId: req.query.placeId,
      place: req.query.place,
      name: req.query.name,
      lat: req.query.lat,
      lon: req.query.lon,
      radiusKm: req.query.radiusKm,
      speedKmh: req.query.speedKmh,
      refresh: req.query.refresh === 'true'
    });
    res.json(data);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

app.post('/api/healthcare/sos-preview', async (req, res) => {
  try {
    const data = await healthcareEmergencyService.previewEmergencyDispatch(req.body || {});
    res.json(data);
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

// Health check endpoint
app.get('/api/health', (req, res) => {
  res.json({
    status: 'online',
    location: smartcityService.FIXED_LOCATION,
    firebase: db ? 'connected' : 'rest-fallback',
    timestamp: new Date().toISOString(),
    service: 'Smart City Unified Dashboard Server'
  });
});

// Return JSON 404 for unknown API routes instead of HTML fallback
app.use('/api', (req, res) => {
  res.status(404).json({ success: false, error: 'API endpoint not found' });
});

// Fallback to index.html for SPA routing with zero cache
app.use((req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Start the server
app.listen(PORT, () => {
  console.log(`====================================================`);
  console.log(`🏙️  Smart City Unified Dashboard Server Running`);
  console.log(`📍 Location: Anand, Gujarat, India`);
  console.log(`📡 URL: http://localhost:${PORT}`);
  console.log(`📊 Unified API: http://localhost:${PORT}/api/dashboard-data`);
  console.log(`📁 Serving assets from: ${path.join(__dirname, 'public')}`);
  console.log(`====================================================`);

  // Background real-time telemetry sampler (populates streaming engine every 10s)
  smartcityService.getUnifiedDashboardData(db).catch(() => {});
  const bgTimer = setInterval(() => {
    smartcityService.getUnifiedDashboardData(db).catch(() => {});
  }, 10000);
  if (typeof bgTimer.unref === 'function') bgTimer.unref();
});

module.exports = app;
