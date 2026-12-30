/**
 * Dynamic Real-Time Weather Effects Overlay for Live Urban Map
 * Renders:
 *   1. Smooth temperature-based CSS color tint (#weatherFxTempTint)
 *   2. Lightweight HTML5 <canvas> drifting clouds, falling rain streaks, and
 *      wind direction/speed airflow particles (#weatherFxCanvas)
 *   3. Corner toggle control ("Weather FX: ON / OFF") persisted in localStorage
 *
 * Non-interactive (pointer-events: none) so map pan, zoom, and marker clicks
 * remain unaffected. Optimized for mobile / low-power devices (Android Go).
 */

const STORAGE_KEY_FX = 'smartcity_weather_fx_enabled';

export class WeatherFxOverlay {
  constructor() {
    this.tintEl = document.getElementById('weatherFxTempTint');
    this.canvas = document.getElementById('weatherFxCanvas');
    this.toggleBtn = document.getElementById('weatherFxToggleBtn');
    this.toggleLabel = document.getElementById('weatherFxToggleLabel');
    this.toggleMeta = document.getElementById('weatherFxToggleMeta');
    this.ctx = this.canvas ? this.canvas.getContext('2d') : null;

    this.enabled = this.loadEnabled();
    this.reducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.isLowPower = (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4) || window.innerWidth < 768;

    this.width = 0;
    this.height = 0;
    this.rafId = null;
    this.lastFrameTime = 0;
    this.resizeObserver = null;

    // Live weather state
    this.state = {
      temperature: null,
      condition: '',
      precipitation: 0,
      cloudCover: 0,
      windSpeed: 8,
      windDegree: 270,
      windDirection: 'W',
      sensorRaining: false
    };

    // Derived animation flags
    this.showClouds = false;
    this.showRain = false;
    this.rainIntensity = 0; // 0..1

    // Particle pools
    this.clouds = [];
    this.rainDrops = [];
    this.windParticles = [];

    if (this.canvas && this.ctx) {
      this.init();
    }
  }

  loadEnabled() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY_FX);
      return saved === null ? true : saved === 'true';
    } catch {
      return true;
    }
  }

  saveEnabled(val) {
    try {
      localStorage.setItem(STORAGE_KEY_FX, String(val));
    } catch {}
  }

  init() {
    this.syncToggleUI();
    if (this.toggleBtn) {
      this.toggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.setEnabled(!this.enabled);
      });
    }

    this.resize();
    if (typeof ResizeObserver !== 'undefined' && this.canvas.parentElement) {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(this.canvas.parentElement);
    } else {
      window.addEventListener('resize', () => this.resize());
    }

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) this.stopLoop();
      else if (this.enabled && !this.reducedMotion) this.startLoop();
    });

    if (this.enabled && !this.reducedMotion) {
      this.startLoop();
    }
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    this.saveEnabled(this.enabled);
    this.syncToggleUI();
    this.applyTempTint();

    if (!this.enabled) {
      this.stopLoop();
      this.clearCanvas();
    } else if (!this.reducedMotion) {
      this.seedParticles();
      this.startLoop();
    }
  }

  syncToggleUI() {
    if (this.toggleBtn) {
      this.toggleBtn.setAttribute('aria-pressed', String(this.enabled));
      this.toggleBtn.classList.toggle('is-off', !this.enabled);
    }
    if (this.toggleLabel) {
      this.toggleLabel.textContent = this.enabled ? 'Weather FX: ON' : 'Weather FX: OFF';
    }
    if (this.canvas) {
      this.canvas.style.opacity = this.enabled ? '1' : '0';
    }
    if (this.tintEl) {
      this.tintEl.style.opacity = this.enabled ? '1' : '0';
    }
  }

  resize() {
    if (!this.canvas || !this.canvas.parentElement) return;
    const rect = this.canvas.parentElement.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    this.width = Math.max(1, Math.round(rect.width));
    this.height = Math.max(1, Math.round(rect.height));
    this.canvas.width = Math.round(this.width * dpr);
    this.canvas.height = Math.round(this.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.isLowPower = (navigator.hardwareConcurrency && navigator.hardwareConcurrency <= 4) || this.width < 640;
    this.seedParticles();
  }

  /**
   * Called whenever live weather or hardware rain sensor data updates.
   */
  update(weather = {}, sensorRaining = false) {
    const temp = typeof weather.temperature === 'number' && Number.isFinite(weather.temperature)
      ? weather.temperature
      : null;
    const cond = String(weather.condition || '').toLowerCase();
    const precip = Number(weather.precipitation ?? weather.rain ?? 0) || 0;
    const cloudCover = Number(weather.cloudCover ?? 0) || 0;
    const windSpeed = Number(weather.windSpeed ?? 8);
    const windDegree = Number(weather.windDegree ?? 270);

    this.state = {
      temperature: temp,
      condition: cond,
      precipitation: precip,
      cloudCover,
      windSpeed: Number.isFinite(windSpeed) ? Math.max(0, windSpeed) : 8,
      windDegree: Number.isFinite(windDegree) ? ((windDegree % 360) + 360) % 360 : 270,
      windDirection: weather.windDirection || '',
      sensorRaining: Boolean(sensorRaining)
    };

    const isStorm = /thunder|storm/.test(cond);
    const isRainCond = isStorm || /rain|drizzle|shower/.test(cond) || precip > 0 || this.state.sensorRaining;
    const isCloudCond = isRainCond || /cloud|overcast|mist|fog|haze/.test(cond) || cloudCover >= 45;

    this.showRain = isRainCond;
    this.showClouds = isCloudCond;
    this.rainIntensity = isStorm ? 1 : (precip > 2 ? 0.85 : (/drizzle/.test(cond) ? 0.35 : (isRainCond ? 0.65 : 0)));

    if (this.toggleMeta) {
      const parts = [];
      if (temp !== null) parts.push(`${Math.round(temp)}°C`);
      parts.push(`${Math.round(this.state.windSpeed)} km/h${this.state.windDirection ? ' ' + this.state.windDirection : ''}`);
      if (this.showRain) parts.push('Rain');
      else if (this.showClouds) parts.push('Clouds');
      this.toggleMeta.textContent = parts.join(' • ');
    }

    this.applyTempTint();
    this.seedParticles();

    if (this.enabled && !this.reducedMotion && !this.rafId && !document.hidden) {
      this.startLoop();
    }
  }

  /**
   * 2. Temperature-based subtle map color tint with smooth 1s CSS transition.
   */
  applyTempTint() {
    if (!this.tintEl) return;
    if (!this.enabled || this.state.temperature === null) {
      this.tintEl.style.backgroundColor = 'transparent';
      return;
    }

    const t = this.state.temperature;
    let color = 'rgba(16, 185, 129, 0.06)'; // Pleasant (18°C - 28°C): soft green-blue
    if (t < 18) {
      color = 'rgba(56, 189, 248, 0.14)';   // Cool (< 18°C): cool blue/cyan
    } else if (t > 35) {
      color = 'rgba(239, 68, 68, 0.16)';    // Hot (> 35°C): soft orange/red heat tint
    } else if (t > 28) {
      color = 'rgba(245, 158, 11, 0.12)';   // Warm (28°C - 35°C): subtle amber/yellow
    }

    this.tintEl.style.backgroundColor = color;
  }

  getWindVector() {
    // Meteorological degrees indicate where wind comes FROM (0°=N blows South).
    // Add 180° to get travel direction, then offset -90° for canvas (+x East, +y South).
    const travelDeg = (this.state.windDegree + 180) % 360;
    const rad = ((travelDeg - 90) * Math.PI) / 180;
    return { dx: Math.cos(rad), dy: Math.sin(rad) };
  }

  seedParticles() {
    const w = this.width || 800;
    const h = this.height || 500;

    // 1. Drifting clouds pool
    const cloudCount = this.showClouds ? (this.isLowPower ? 5 : 8) : 0;
    this.clouds = Array.from({ length: cloudCount }, () => ({
      x: Math.random() * (w + 260) - 130,
      y: Math.random() * h * 0.85,
      rx: 95 + Math.random() * 110,
      ry: 38 + Math.random() * 34,
      speed: 8 + Math.random() * 10,
      alpha: this.showRain ? 0.13 + Math.random() * 0.08 : 0.09 + Math.random() * 0.06
    }));

    // 2. Raindrop streaks pool
    const baseRain = this.isLowPower ? 45 : 95;
    const rainCount = this.showRain ? Math.max(20, Math.round(baseRain * this.rainIntensity)) : 0;
    this.rainDrops = Array.from({ length: rainCount }, () => ({
      x: Math.random() * w,
      y: Math.random() * h,
      len: 10 + Math.random() * 12,
      speed: 320 + Math.random() * 180
    }));

    // 3. Wind airflow streaks pool (density scales gently with wind speed)
    const speedNorm = Math.min(1, this.state.windSpeed / 40);
    const minWind = this.isLowPower ? 14 : 24;
    const maxWind = this.isLowPower ? 32 : 58;
    const windCount = this.state.windSpeed > 0
      ? Math.round(minWind + (maxWind - minWind) * speedNorm)
      : 0;
    this.windParticles = Array.from({ length: windCount }, () => ({
      x: Math.random() * w,
      y: Math.random() * h,
      len: 18 + Math.random() * 28 + speedNorm * 16,
      alpha: 0.18 + Math.random() * 0.24,
      factor: 0.75 + Math.random() * 0.5
    }));
  }

  startLoop() {
    if (this.rafId) return;
    this.lastFrameTime = performance.now();
    const tick = (now) => {
      const dt = Math.min(0.05, Math.max(0.001, (now - this.lastFrameTime) / 1000));
      this.lastFrameTime = now;
      this.renderFrame(dt);
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  stopLoop() {
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  clearCanvas() {
    if (this.ctx) {
      this.ctx.clearRect(0, 0, this.width, this.height);
    }
  }

  renderFrame(dt) {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    if (!ctx || w <= 0 || h <= 0) return;

    ctx.clearRect(0, 0, w, h);
    if (!this.enabled) return;

    const isLight = document.documentElement.classList.contains('light-theme');
    const { dx, dy } = this.getWindVector();
    const windPxPerSec = 18 + Math.min(140, this.state.windSpeed * 2.6);

    // 1. Soft drifting clouds
    if (this.showClouds && this.clouds.length) {
      const cloudColor = isLight ? '255, 255, 255' : '148, 163, 184';
      const driftX = (dx === 0 && dy === 0 ? 1 : dx) * (0.35 + this.state.windSpeed * 0.02);
      const driftY = dy * 0.12;
      for (const c of this.clouds) {
        c.x += c.speed * driftX * dt;
        c.y += c.speed * driftY * dt;
        if (c.x - c.rx > w + 40) c.x = -c.rx - 20;
        if (c.x + c.rx < -40) c.x = w + c.rx + 20;
        if (c.y - c.ry > h + 40) c.y = -c.ry;
        if (c.y + c.ry < -40) c.y = h + c.ry;

        const grad = ctx.createRadialGradient(c.x, c.y, c.ry * 0.15, c.x, c.y, c.rx);
        grad.addColorStop(0, `rgba(${cloudColor}, ${c.alpha})`);
        grad.addColorStop(1, `rgba(${cloudColor}, 0)`);
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.ellipse(c.x, c.y, c.rx, c.ry, 0, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // 2. Wind airflow particle streaks
    if (this.windParticles.length) {
      const windRgb = isLight ? '3, 105, 161' : '186, 230, 253';
      ctx.lineWidth = 1.25;
      ctx.lineCap = 'round';
      for (const p of this.windParticles) {
        const step = windPxPerSec * p.factor * dt;
        p.x += dx * step;
        p.y += dy * step;

        if (p.x > w + 40) p.x = -30;
        if (p.x < -40) p.x = w + 30;
        if (p.y > h + 40) p.y = -30;
        if (p.y < -40) p.y = h + 30;

        ctx.strokeStyle = `rgba(${windRgb}, ${isLight ? p.alpha * 0.72 : p.alpha})`;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.lineTo(p.x - dx * p.len, p.y - dy * p.len);
        ctx.stroke();
      }
    }

    // 3. Raindrop streaks slanted by wind
    if (this.showRain && this.rainDrops.length) {
      const slantX = dx * Math.min(180, this.state.windSpeed * 4.5);
      ctx.strokeStyle = isLight ? 'rgba(2, 132, 199, 0.42)' : 'rgba(125, 211, 252, 0.48)';
      ctx.lineWidth = 1.15;
      ctx.lineCap = 'round';
      ctx.beginPath();
      for (const d of this.rainDrops) {
        d.x += slantX * dt;
        d.y += d.speed * dt;
        if (d.y > h + 20) {
          d.y = -15;
          d.x = Math.random() * w;
        }
        if (d.x > w + 20) d.x = -10;
        if (d.x < -20) d.x = w + 10;

        const norm = Math.hypot(slantX, d.speed) || 1;
        const rx = (slantX / norm) * d.len;
        const ry = (d.speed / norm) * d.len;
        ctx.moveTo(d.x, d.y);
        ctx.lineTo(d.x + rx, d.y + ry);
      }
      ctx.stroke();
    }
  }
}
