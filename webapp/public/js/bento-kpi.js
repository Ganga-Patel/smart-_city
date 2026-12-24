/**
 * Executive KPI Strip Mirror & Contextual Overview Alert Bar (Read-Only)
 *
 * Mirrors existing live-updated DOM telemetry IDs into the top KPI strip
 * and reveals a concise operator alert banner whenever real thresholds
 * are breached — without modifying weather-dashboard.js, API calls, or IDs.
 *
 * Accessibility: Status is always communicated with text label + color token.
 */

function applySemanticTone(badgeEl, dotEl, cardEl, tone) {
  if (!badgeEl) return;
  const tones = {
    good: { badge: 'sc-badge sc-badge--good', dot: 'sc-dot sc-dot--good', tone: 'good' },
    moderate: { badge: 'sc-badge sc-badge--warn', dot: 'sc-dot sc-dot--warn', tone: 'warn' },
    hazardous: { badge: 'sc-badge sc-badge--danger', dot: 'sc-dot sc-dot--danger', tone: 'danger' },
    neutral: { badge: 'sc-badge sc-badge--neutral', dot: 'sc-dot sc-dot--neutral', tone: 'neutral' }
  };
  const cfg = tones[tone] || tones.neutral;
  badgeEl.className = cfg.badge;
  if (dotEl) dotEl.className = cfg.dot;
  if (cardEl) cardEl.dataset.tone = cfg.tone;
}

function getText(id) {
  const el = document.getElementById(id);
  return el ? el.textContent.trim() : '';
}

function isPlaceholder(val) {
  return !val || val === '--' || val === '--%' || /loading|syncing|waiting/i.test(val);
}

function updateOverviewAlertBar(alerts, lastSyncText) {
  const bar = document.getElementById('scOverviewAlertBar');
  const titleEl = document.getElementById('scOverviewAlertTitle');
  const detailEl = document.getElementById('scOverviewAlertDetail');
  const actionEl = document.getElementById('scOverviewAlertAction');
  if (!bar || !titleEl || !detailEl) return;

  if (!alerts.length) {
    bar.classList.add('hidden');
    bar.dataset.tone = 'neutral';
    return;
  }

  const hasDanger = alerts.some((a) => a.level === 'danger');
  const top = alerts[0];
  bar.classList.remove('hidden');
  bar.dataset.tone = hasDanger ? 'danger' : 'warn';
  titleEl.textContent = hasDanger ? 'Attention required' : 'Advisory';
  detailEl.textContent = alerts.map((a) => a.message).join(' · ') + (lastSyncText && lastSyncText !== '--:--:--' ? ` (Updated ${lastSyncText})` : '');

  if (actionEl && top.href) {
    actionEl.href = top.href;
    actionEl.textContent = top.actionLabel || 'Inspect';
    actionEl.classList.remove('hidden');
  } else if (actionEl) {
    actionEl.classList.add('hidden');
  }
}

function syncBentoKpis() {
  const alerts = [];

  // 1. Temperature
  const tempVal = getText('weatherTempVal');
  const tempUnit = getText('weatherTempUnit');
  const tempCond = getText('weatherConditionText');
  const kTemp = document.getElementById('kpiTempVal');
  const kTempUnit = document.getElementById('kpiTempUnit');
  const kTempBadge = document.getElementById('kpiTempBadge');
  const kTempDot = document.getElementById('kpiTempDot');
  const kTempText = document.getElementById('kpiTempStatus');
  const kTempCard = document.getElementById('kpiCardTemp');

  if (kTemp) kTemp.textContent = isPlaceholder(tempVal) ? '--' : tempVal;
  if (kTempUnit && tempUnit) kTempUnit.textContent = tempUnit;
  if (kTempText) kTempText.textContent = isPlaceholder(tempCond) ? 'Pending' : tempCond;
  const tempNum = parseFloat(tempVal);
  if (!isNaN(tempNum)) {
    const isF = tempUnit.includes('F');
    const tempC = isF ? (tempNum - 32) / 1.8 : tempNum;
    const tone = tempC >= 37 ? 'hazardous' : (tempC >= 32 ? 'moderate' : 'good');
    applySemanticTone(kTempBadge, kTempDot, kTempCard, tone);
    if (tempC >= 37) {
      alerts.push({
        level: 'danger',
        message: `High heat: ${tempVal}${tempUnit}`,
        href: '/analytics',
        actionLabel: 'Open Analytics'
      });
    }
  } else {
    applySemanticTone(kTempBadge, kTempDot, kTempCard, 'neutral');
  }

  // 2. Humidity
  const humVal = getText('weatherHumidityVal');
  const humStatus = getText('weatherHumidityStatus');
  const kHum = document.getElementById('kpiHumVal');
  const kHumBadge = document.getElementById('kpiHumBadge');
  const kHumDot = document.getElementById('kpiHumDot');
  const kHumText = document.getElementById('kpiHumStatus');
  const kHumCard = document.getElementById('kpiCardHum');

  if (kHum) kHum.textContent = isPlaceholder(humVal) ? '--' : humVal.replace('%', '').trim();
  if (kHumText) kHumText.textContent = isPlaceholder(humStatus) ? 'Pending' : humStatus;
  const humNum = parseFloat(humVal);
  if (!isNaN(humNum)) {
    const tone = humNum > 80 ? 'hazardous' : (humNum < 30 || humNum > 65 ? 'moderate' : 'good');
    applySemanticTone(kHumBadge, kHumDot, kHumCard, tone);
  } else {
    applySemanticTone(kHumBadge, kHumDot, kHumCard, 'neutral');
  }

  // 3. Air Quality (AQI)
  const aqiVal = getText('airAqiScore');
  const aqiStatus = getText('airAqiStatus');
  const kAqi = document.getElementById('kpiAqiVal');
  const kAqiBadge = document.getElementById('kpiAqiBadge');
  const kAqiDot = document.getElementById('kpiAqiDot');
  const kAqiText = document.getElementById('kpiAqiStatus');
  const kAqiCard = document.getElementById('kpiCardAqi');

  if (kAqi) kAqi.textContent = isPlaceholder(aqiVal) ? '--' : aqiVal;
  if (kAqiText) kAqiText.textContent = isPlaceholder(aqiStatus) ? 'Pending' : aqiStatus;
  const aqiNum = parseFloat(aqiVal);
  if (!isNaN(aqiNum)) {
    const tone = aqiNum > 100 ? 'hazardous' : (aqiNum > 50 ? 'moderate' : 'good');
    applySemanticTone(kAqiBadge, kAqiDot, kAqiCard, tone);
    if (aqiNum > 100) {
      alerts.push({
        level: 'danger',
        message: `Unhealthy air quality: AQI ${aqiNum}`,
        href: '/analytics',
        actionLabel: 'Inspect Air'
      });
    } else if (aqiNum > 75) {
      alerts.push({
        level: 'warn',
        message: `Elevated AQI: ${aqiNum}`,
        href: '/analytics',
        actionLabel: 'Inspect Air'
      });
    }
  } else {
    applySemanticTone(kAqiBadge, kAqiDot, kAqiCard, 'neutral');
  }

  // 4. Live Traffic
  const trSpeed = getText('trafficCurrentSpeed');
  const trCong = getText('trafficCongestionVal');
  const trStatus = getText('trafficStatusText');
  const kTr = document.getElementById('kpiTrafficVal');
  const kTrSub = document.getElementById('kpiTrafficSub');
  const kTrBadge = document.getElementById('kpiTrafficBadge');
  const kTrDot = document.getElementById('kpiTrafficDot');
  const kTrText = document.getElementById('kpiTrafficStatus');
  const kTrCard = document.getElementById('kpiCardTraffic');

  if (kTr) kTr.textContent = isPlaceholder(trSpeed) ? '--' : trSpeed;
  if (kTrSub) kTrSub.textContent = isPlaceholder(trCong) ? 'Congestion: --' : `Congestion: ${trCong}`;
  if (kTrText) kTrText.textContent = isPlaceholder(trStatus) ? 'Pending' : trStatus;
  const congNum = parseFloat(trCong);
  if (!isNaN(congNum)) {
    const isErr = /closure|limit|fail|error/i.test(trStatus);
    const isHeavy = congNum > 45 || /heavy/i.test(trStatus);
    const tone = isHeavy || isErr ? 'hazardous' : (congNum > 25 || /moderate/i.test(trStatus) ? 'moderate' : 'good');
    applySemanticTone(kTrBadge, kTrDot, kTrCard, tone);
    if (isErr) {
      alerts.push({
        level: 'warn',
        message: `Traffic feed issue: ${trStatus}`,
        href: '/mobility',
        actionLabel: 'Open Mobility'
      });
    } else if (isHeavy) {
      alerts.push({
        level: 'danger',
        message: `Heavy traffic congestion: ${trCong}`,
        href: '/mobility',
        actionLabel: 'Check Routes'
      });
    }
  } else {
    applySemanticTone(kTrBadge, kTrDot, kTrCard, 'neutral');
  }

  updateOverviewAlertBar(alerts, getText('lastSyncTime'));
}

function initBentoKpiSync() {
  if (!document.getElementById('bentoKpiStrip')) return;

  const sourceIds = [
    'weatherTempVal', 'weatherTempUnit', 'weatherConditionText',
    'weatherHumidityVal', 'weatherHumidityStatus',
    'airAqiScore', 'airAqiStatus',
    'trafficCurrentSpeed', 'trafficCongestionVal', 'trafficStatusText',
    'lastSyncTime'
  ];

  syncBentoKpis();

  const observer = new MutationObserver(() => {
    syncBentoKpis();
  });

  sourceIds.forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      observer.observe(el, { childList: true, characterData: true, subtree: true });
    }
  });

  // Safety pass after initial load
  setTimeout(syncBentoKpis, 1200);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initBentoKpiSync);
} else {
  initBentoKpiSync();
}
