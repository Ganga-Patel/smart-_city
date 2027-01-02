/**
 * Phase F: Healthcare Service Module & Emergency Services Directory
 *
 * Capabilities:
 *  1. Queries OpenStreetMap Overpass API in real time for nearby hospitals, clinics,
 *     police stations, and fire stations around any [lat, lon] or preset Gujarat/Anand place.
 *  2. Maintains a 10-minute spatial cache and transparent curated fallback when Overpass
 *     rate-limits or is offline ('overpass-live' vs. 'verified-local-cache').
 *  3. Computes Haversine distance (km) & traffic-adjusted Ambulance Drive ETA (min).
 *  4. Exposes Gujarat / India Emergency Helplines (108, 112, 100, 101, 1077, 181) and
 *     logs emergency dispatch previews to data/emergency_dispatch_log.jsonl.
 */

const fs = require('fs');
const path = require('path');
const { isValidCoordinates } = require('./telemetry-schema');

const ROOT_DIR = path.resolve(__dirname, '..');
const DEFAULT_DISPATCH_LOG = path.join(ROOT_DIR, 'data', 'emergency_dispatch_log.jsonl');
const OVERPASS_ENDPOINT = 'https://overpass-api.de/api/interpreter';
const CACHE_TTL_MS = 10 * 60 * 1000;

const PRESET_HEALTHCARE_PLACES = [
  {
    placeId: 'anand_center',
    name: 'Anand City Center',
    subtitle: 'Station Rd & Town Hall Zone',
    lat: 22.5645,
    lon: 72.9289
  },
  {
    placeId: 'vv_nagar_karamsad',
    name: 'V.V. Nagar – Karamsad',
    subtitle: 'University & Trauma Hospital Corridor',
    lat: 22.5516,
    lon: 72.9300
  },
  {
    placeId: 'vadodara_central',
    name: 'Vadodara Central (SSG Zone)',
    subtitle: 'Sayajigunj & Raopura Medical Hub',
    lat: 22.3072,
    lon: 73.1812
  }
];

const EMERGENCY_HELPLINES = [
  {
    id: 'ambulance',
    number: '108',
    title: 'Emergency Ambulance (GVK EMRI)',
    category: 'Medical / Trauma',
    sla: 'Avg 8–12 min urban dispatch',
    color: 'rose'
  },
  {
    id: 'erss',
    number: '112',
    title: 'National Unified ERSS',
    category: 'Police / Medical / Fire',
    sla: '24x7 Multi-Agency Command',
    color: 'sky'
  },
  {
    id: 'fire',
    number: '101',
    title: 'Fire & Hazmat Rescue',
    category: 'Fire / Gas Leak',
    sla: 'Immediate Tender Turnout',
    color: 'amber'
  },
  {
    id: 'police',
    number: '100',
    title: 'District Police Control Room',
    category: 'Law & Traffic Escort',
    sla: 'PCR Van Geo-Dispatch',
    color: 'indigo'
  },
  {
    id: 'disaster',
    number: '1077',
    title: 'Anand District EOC / Disaster',
    category: 'Flood / Gas / Cyclone',
    sla: 'District Collectorate Control',
    color: 'emerald'
  },
  {
    id: 'women',
    number: '181',
    title: 'Abhayam Women Helpline',
    category: '24x7 Citizen Safety',
    sla: 'Gujarat Integrated Support',
    color: 'purple'
  }
];

// Verified curated fallback catalog used only if public Overpass times out or rate-limits
const VERIFIED_LOCAL_CATALOG = [
  { id: 'local-krishna', name: 'Shree Krishna Hospital & Medical Research Centre', category: 'hospital', lat: 22.5484, lon: 72.8936, emergency24x7: true, phone: '02692-228411', openingHours: '24/7', address: 'Gokal Nagar, Karamsad, Anand' },
  { id: 'local-anand-civil', name: 'General / Civil Hospital Anand', category: 'hospital', lat: 22.5618, lon: 72.9442, emergency24x7: true, phone: '02692-240108', openingHours: '24/7', address: 'Station Road, Anand' },
  { id: 'local-zydus-anand', name: 'Zydus Hospital & Care Unit Anand', category: 'hospital', lat: 22.5594, lon: 72.9498, emergency24x7: true, phone: '02692-267100', openingHours: '24/7', address: 'Lambhvel / Station Rd, Anand' },
  { id: 'local-charusat-clinic', name: 'V.V. Nagar Municipal Health Clinic', category: 'clinic', lat: 22.5529, lon: 72.9278, emergency24x7: false, phone: '02692-230104', openingHours: '08:00-20:00', address: 'Mota Bazaar, Vallabh Vidyanagar' },
  { id: 'local-anand-fire', name: 'Anand Nagar Palika Fire Station', category: 'fire_station', lat: 22.5632, lon: 72.9412, emergency24x7: true, phone: '101', openingHours: '24/7', address: 'Town Hall Rd, Anand' },
  { id: 'local-anand-police', name: 'Anand Town Police Station', category: 'police', lat: 22.5624, lon: 72.9438, emergency24x7: true, phone: '100', openingHours: '24/7', address: 'Near Station Rd, Anand' },
  { id: 'local-vvn-police', name: 'Vallabh Vidyanagar Police Station', category: 'police', lat: 22.5512, lon: 72.9255, emergency24x7: true, phone: '100', openingHours: '24/7', address: 'Nana Bazaar, V.V. Nagar' },
  { id: 'local-ssg-vadodara', name: 'Sir Sayajirao General (SSG) Hospital', category: 'hospital', lat: 22.3036, lon: 73.1894, emergency24x7: true, phone: '0265-2424848', openingHours: '24/7', address: 'Jail Road, Vadodara' },
  { id: 'local-baroda-heart', name: 'Baroda Heart Institute & Research Centre', category: 'hospital', lat: 22.3081, lon: 73.1748, emergency24x7: true, phone: '0265-2321000', openingHours: '24/7', address: 'Race Course / Alkapuri, Vadodara' },
  { id: 'local-vadodara-fire', name: 'Vadodara Dandia Bazaar Fire Station', category: 'fire_station', lat: 22.2995, lon: 73.1972, emergency24x7: true, phone: '101', openingHours: '24/7', address: 'Dandia Bazaar, Vadodara' },
  { id: 'local-vadodara-police', name: 'Sayajigunj Police Station', category: 'police', lat: 22.3112, lon: 73.1818, emergency24x7: true, phone: '100', openingHours: '24/7', address: 'Sayajigunj, Vadodara' }
];

function round(val, digits = 2) {
  const f = Math.pow(10, digits);
  return Math.round(val * f) / f;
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

function buildOverpassQuery(lat, lon, radiusMeters = 5000) {
  return `[out:json][timeout:6];(node["amenity"~"hospital|clinic|doctors|police|fire_station"](around:${radiusMeters},${lat},${lon});way["amenity"~"hospital|clinic|police|fire_station"](around:${radiusMeters},${lat},${lon}););out center tags 40;`;
}

function parseOverpassElements(elements = []) {
  const seen = new Set();
  const parsed = [];

  for (const el of elements) {
    const tags = el.tags || {};
    const lat = typeof el.lat === 'number' ? el.lat : el.center?.lat;
    const lon = typeof el.lon === 'number' ? el.lon : el.center?.lon;
    if (!isValidCoordinates(lat, lon)) continue;

    const rawAmenity = String(tags.amenity || '').toLowerCase();
    const category = rawAmenity === 'doctors' ? 'clinic' : (rawAmenity || 'hospital');
    const name = tags.name || tags['name:en'] || (category === 'hospital' ? 'Medical Hospital' : `${category.replace('_', ' ')}`);
    const dedupeKey = `${category}:${name.toLowerCase()}:${round(lat, 3)}:${round(lon, 3)}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const emergency24x7 =
      tags.emergency === 'yes' ||
      String(tags.opening_hours || '').includes('24/7') ||
      category === 'fire_station' ||
      category === 'police' ||
      /civil|krishna|general|ssg|trauma|hospital/i.test(name);

    const addrParts = [tags['addr:street'], tags['addr:suburb'] || tags['addr:city']].filter(Boolean);
    parsed.push({
      id: `osm-${el.type}-${el.id}`,
      name,
      category,
      lat: round(lat, 6),
      lon: round(lon, 6),
      emergency24x7,
      phone: tags.phone || tags['contact:phone'] || (category === 'fire_station' ? '101' : (category === 'police' ? '100' : '108')),
      openingHours: tags.opening_hours || (emergency24x7 ? '24/7' : '09:00-21:00'),
      address: tags['addr:full'] || (addrParts.length ? addrParts.join(', ') : 'OpenStreetMap Listed Facility')
    });
  }

  return parsed;
}

class HealthcareEmergencyService {
  constructor(options = {}) {
    this.dispatchLogPath = options.dispatchLogPath || DEFAULT_DISPATCH_LOG;
    this.fetchFn = typeof options.fetchFn === 'function' ? options.fetchFn : fetch;
    this.cache = new Map();
    this.dispatchHistory = [];
  }

  getPresetPlaces() {
    return PRESET_HEALTHCARE_PLACES;
  }

  getEmergencyHelplines() {
    return EMERGENCY_HELPLINES;
  }

  resolveLocationInput(query = {}) {
    if (query.placeId) {
      const preset = PRESET_HEALTHCARE_PLACES.find(p => p.placeId === query.placeId);
      if (preset) {
        return { lat: preset.lat, lon: preset.lon, name: preset.name, placeId: preset.placeId };
      }
    }
    const lat = Number(query.lat);
    const lon = Number(query.lon);
    if (isValidCoordinates(lat, lon)) {
      return {
        lat: round(lat, 6),
        lon: round(lon, 6),
        name: query.name || query.place || `${round(lat, 4)}, ${round(lon, 4)}`,
        placeId: query.placeId || 'custom'
      };
    }
    const fallback = PRESET_HEALTHCARE_PLACES[0];
    return { lat: fallback.lat, lon: fallback.lon, name: fallback.name, placeId: fallback.placeId };
  }

  enrichAndSortFacilities(facilities, originLat, originLon, speedKmh = 28, source = 'overpass-live') {
    const effectiveSpeed = Math.max(12, Number(speedKmh) || 28);
    return facilities
      .map((f) => {
        const dist = haversineKm(originLat, originLon, f.lat, f.lon);
        // Multiply road distance factor ~1.25x over straight-line Haversine for realistic urban ambulance ETA
        const roadDistKm = dist * 1.25;
        const ambulanceEtaMin = Math.max(1, Math.round((roadDistKm / effectiveSpeed) * 60 + 1));
        return {
          ...f,
          distanceKm: round(dist, 2),
          ambulanceEtaMin,
          source
        };
      })
      .sort((a, b) => a.distanceKm - b.distanceKm);
  }

  async getNearbyHealthcare(query = {}) {
    const startMs = Date.now();
    const loc = this.resolveLocationInput(query);
    const radiusKm = Math.max(2, Math.min(20, Number(query.radiusKm) || 6));
    const radiusMeters = Math.round(radiusKm * 1000);
    const speedKmh = Number(query.speedKmh) || 28;
    const cacheKey = `${round(loc.lat, 3)},${round(loc.lon, 3)}:${radiusMeters}`;

    let rawFacilities = [];
    let dataSource = 'overpass-live';
    let cachedHit = false;

    const cached = this.cache.get(cacheKey);
    // Allow force-refresh with a 10s cooldown to prevent outbound Overpass hammering
    const forceRefreshAllowed = Boolean(query.refresh) && (!cached || Date.now() - cached.fetchedAt >= 10000);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS && !forceRefreshAllowed) {
      rawFacilities = cached.facilities;
      dataSource = cached.source;
      cachedHit = true;
    } else {
      try {
        const ql = buildOverpassQuery(loc.lat, loc.lon, radiusMeters);
        const res = await this.fetchFn(OVERPASS_ENDPOINT, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'SmartCity-Anand-Dashboard/1.0'
          },
          body: `data=${encodeURIComponent(ql)}`,
          signal: AbortSignal.timeout(6500)
        });

        if (!res.ok) {
          throw new Error(`Overpass HTTP ${res.status}`);
        }
        const json = await res.json();
        rawFacilities = parseOverpassElements(json.elements || []);
        if (rawFacilities.length === 0) {
          throw new Error('Overpass returned 0 amenities within radius');
        }
        dataSource = 'overpass-live';
        if (!this.cache.has(cacheKey) && this.cache.size >= 100) {
          const oldestKey = this.cache.keys().next().value;
          if (oldestKey !== undefined) this.cache.delete(oldestKey);
        }
        this.cache.set(cacheKey, { fetchedAt: Date.now(), facilities: rawFacilities, source: dataSource });
      } catch (err) {
        // Fallback cleanly to verified nearby catalog within 20 km (or closest available)
        dataSource = 'verified-local-cache';
        const nearLocal = VERIFIED_LOCAL_CATALOG.filter(
          f => haversineKm(loc.lat, loc.lon, f.lat, f.lon) <= Math.max(radiusKm * 3, 20)
        );
        rawFacilities = nearLocal.length > 0 ? nearLocal : VERIFIED_LOCAL_CATALOG;
      }
    }

    const enriched = this.enrichAndSortFacilities(rawFacilities, loc.lat, loc.lon, speedKmh, dataSource);
    const hospitals = enriched.filter(f => f.category === 'hospital' || f.category === 'clinic');
    const emergencyHospitals = hospitals.filter(f => f.emergency24x7);
    const policeStations = enriched.filter(f => f.category === 'police');
    const fireStations = enriched.filter(f => f.category === 'fire_station');

    return {
      success: true,
      timestamp: new Date().toISOString(),
      queryMs: Date.now() - startMs,
      cachedHit,
      source: dataSource,
      location: loc,
      radiusKm,
      counts: {
        hospitals: hospitals.length,
        emergency24x7: emergencyHospitals.length,
        policeStations: policeStations.length,
        fireStations: fireStations.length
      },
      nearestEmergency: {
        hospital: emergencyHospitals[0] || hospitals[0] || null,
        fireStation: fireStations[0] || null,
        policeStation: policeStations[0] || null
      },
      hospitals: hospitals.slice(0, 15),
      policeStations: policeStations.slice(0, 5),
      fireStations: fireStations.slice(0, 5),
      emergencyHelplines: EMERGENCY_HELPLINES,
      presetPlaces: PRESET_HEALTHCARE_PLACES
    };
  }

  async previewEmergencyDispatch(body = {}) {
    const nearby = await this.getNearbyHealthcare(body);
    const allowedIncidentTypes = new Set(['medical', 'fire_gas', 'police']);
    const incidentType = allowedIncidentTypes.has(body.incidentType) ? body.incidentType : 'medical';
    const responder =
      incidentType === 'fire_gas'
        ? nearby.nearestEmergency.fireStation || nearby.nearestEmergency.hospital
        : incidentType === 'police'
          ? nearby.nearestEmergency.policeStation || nearby.nearestEmergency.hospital
          : nearby.nearestEmergency.hospital;

    const record = {
      timestamp: new Date().toISOString(),
      incidentType,
      origin: nearby.location,
      responder,
      helpline: incidentType === 'fire_gas' ? '101' : (incidentType === 'police' ? '112' : '108')
    };
    this.dispatchHistory.unshift(record);
    if (this.dispatchHistory.length > 30) this.dispatchHistory.pop();

    try {
      const dir = path.dirname(this.dispatchLogPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.appendFileSync(this.dispatchLogPath, JSON.stringify(record) + '\n', 'utf8');
    } catch (_) {}

    return {
      success: true,
      dispatch: record,
      nearby
    };
  }
}

function createHealthcareEmergencyService(options = {}) {
  return new HealthcareEmergencyService(options);
}

const singleton = new HealthcareEmergencyService();

module.exports = singleton;
module.exports.HealthcareEmergencyService = HealthcareEmergencyService;
module.exports.createHealthcareEmergencyService = createHealthcareEmergencyService;
module.exports.PRESET_HEALTHCARE_PLACES = PRESET_HEALTHCARE_PLACES;
module.exports.EMERGENCY_HELPLINES = EMERGENCY_HELPLINES;
module.exports.parseOverpassElements = parseOverpassElements;
module.exports.buildOverpassQuery = buildOverpassQuery;
