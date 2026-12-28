/**
 * Shared Smart City Navigation Shell & Theme Manager
 * Calm control-room header, horizontal nav strip, mobile drawer,
 * skip-to-content link, and Dark/Light theme manager across all 7 pages.
 *
 * Preserves all DOM IDs and lets sensor-dashboard.js own #themeToggleBtn
 * and #connectionBadge on the IoT Sensors page.
 */

const NAV_ITEMS = [
  { key: 'overview', label: 'Overview', href: '/', icon: 'layout-dashboard' },
  { key: 'map', label: 'Live Map', href: '/map', icon: 'map' },
  { key: 'mobility', label: 'Traffic & Transit', href: '/mobility', icon: 'bus' },
  { key: 'services', label: 'Parking & SOS', href: '/services', icon: 'parking-circle' },
  { key: 'analytics', label: 'Analytics', href: '/analytics', icon: 'line-chart' },
  { key: 'security', label: 'Security', href: '/security', icon: 'shield-check' },
  { key: 'sensors', label: 'IoT Sensors', href: '/sensors', icon: 'cpu' }
];

const PAGE_META = {
  overview: {
    title: 'Smart City Command Center',
    subtitle: 'Live conditions, mobility, air quality & urban alerts'
  },
  map: {
    title: 'Live Urban Telemetry Map',
    subtitle: 'Weather, traffic, IoT nodes, parking, buses & hospitals'
  },
  mobility: {
    title: 'Traffic & Public Transit',
    subtitle: 'Bus arrival ETAs, fleet GPS & live arterial corridors'
  },
  services: {
    title: 'Parking & Emergency SOS',
    subtitle: '24x7 helplines, nearby hospitals & smart parking bays'
  },
  analytics: {
    title: 'Analytics & Predictive Forecast',
    subtitle: 'Urban score, microclimate diagnostics & forecasting models'
  },
  security: {
    title: 'Fog AI Security & Nodes',
    subtitle: 'Quarantined nodes, incidents & edge trust monitor'
  },
  sensors: {
    title: 'IoT Sensor Dashboard',
    subtitle: 'Sector 4 hardware readings & 12-hour trends'
  }
};

// Capture install prompt as early as possible (before DOMContentLoaded)
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  window.deferredInstallPrompt = e;
  if (typeof window.__syncPwaInstallButtons === 'function') {
    window.__syncPwaInstallButtons(true);
  }
});

window.addEventListener('appinstalled', () => {
  window.deferredInstallPrompt = null;
  if (typeof window.__syncPwaInstallButtons === 'function') {
    window.__syncPwaInstallButtons(false);
  }
});

function renderSharedNav() {
  const activePage = document.body.dataset.page || 'overview';
  const meta = PAGE_META[activePage] || PAGE_META.overview;
  const host = document.getElementById('appHeader');
  if (!host) return;

  const isSensorPage = activePage === 'sensors';

  const desktopLinks = NAV_ITEMS.map((item) => {
    const isActive = item.key === activePage;
    return `
      <a href="${item.href}"
         aria-current="${isActive ? 'page' : 'false'}"
         class="sc-nav-tab ${isActive ? 'sc-nav-tab--active' : ''}">
        <i data-lucide="${item.icon}" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
        <span>${item.label}</span>
      </a>`;
  }).join('');

  const mobileLinks = NAV_ITEMS.map((item) => {
    const isActive = item.key === activePage;
    return `
      <a href="${item.href}"
         aria-current="${isActive ? 'page' : 'false'}"
         class="sc-mobile-nav-link ${isActive ? 'sc-mobile-nav-link--active' : ''}">
        <i data-lucide="${item.icon}" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
        <span>${item.label}</span>
      </a>`;
  }).join('');

  host.innerHTML = `
    <a href="#mainContent" class="sc-skip-link">Skip to main content</a>
    <header class="sc-header sticky top-0 z-50">
      <!-- Brand & Primary Controls -->
      <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 h-16 flex items-center justify-between gap-3">
        <!-- Brand -->
        <a href="/" class="flex items-center gap-3 min-w-0 group focus-visible:outline-none">
          <div class="brand-logo-img shrink-0 !w-9 !h-9 !rounded-lg" aria-hidden="true"></div>
          <div class="min-w-0">
            <div class="flex items-center gap-2 min-w-0">
              <h1 class="text-sm sm:text-lg font-bold tracking-tight sc-text truncate">
                ${meta.title}
              </h1>
              ${!isSensorPage ? `
              <span class="hidden sm:inline-flex sc-chip sc-chip--neutral shrink-0">
                <i data-lucide="map-pin" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                <span id="headerLocationName" class="truncate max-w-[150px]">Anand, Gujarat</span>
              </span>` : `
              <span class="hidden sm:inline-flex sc-chip sc-chip--info shrink-0">
                <i data-lucide="cpu" class="w-3 h-3 shrink-0" aria-hidden="true"></i>
                <span>Sector 4 Node</span>
              </span>`}
            </div>
            <p class="text-xs sc-text-muted truncate hidden md:block">${meta.subtitle}</p>
          </div>
        </a>

        <!-- Right Controls -->
        <div class="flex items-center gap-2 shrink-0">
          ${!isSensorPage ? `
          <span class="hidden sm:inline-flex sc-status-pill sc-status-pill--neutral" title="Manual refresh mode — click refresh to pull latest data">
            <i data-lucide="radio" class="w-3.5 h-3.5 shrink-0" aria-hidden="true"></i>
            <span>Manual</span>
          </span>
          <div class="hidden lg:flex items-center gap-1.5 sc-timestamp-chip" title="Last successful data refresh">
            <i data-lucide="clock" class="w-3.5 h-3.5 shrink-0 sc-text-muted" aria-hidden="true"></i>
            <span>Updated <b id="lastSyncTime" class="sc-tabular sc-text">--:--:--</b></span>
          </div>` : `
          <div id="connectionBadge" class="sc-live-pill" role="status" aria-live="polite">
            <span class="relative flex h-2 w-2" aria-hidden="true">
              <span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
              <span class="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
            </span>
            <span id="connectionStatusText">Connecting</span>
          </div>
          <div class="hidden lg:flex items-center gap-1.5 sc-timestamp-chip" title="Last hardware packet received">
            <i data-lucide="clock" class="w-3.5 h-3.5 shrink-0 sc-text-muted" aria-hidden="true"></i>
            <span>Updated <b id="lastUpdatedText" class="sc-tabular sc-text">--:--:--</b></span>
          </div>`}

          <button id="pwaInstallBtn"
                  type="button"
                  title="Install SmartCity app"
                  aria-label="Install SmartCity app"
                  class="hidden sc-btn sc-btn--primary min-h-[40px] py-1.5 px-2.5 text-xs">
            <i data-lucide="download" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
            <span class="hidden sm:inline">Install</span>
          </button>

          <button id="themeToggleBtn"
                  type="button"
                  title="Toggle light or dark theme"
                  aria-label="Toggle light or dark theme"
                  class="sc-icon-btn">
            <i id="themeIcon" data-lucide="sun" class="w-4 h-4" aria-hidden="true"></i>
          </button>

          <button id="manualRefreshBtn"
                  type="button"
                  title="Refresh live data"
                  aria-label="Refresh live data"
                  class="sc-icon-btn">
            <i id="refreshIcon" data-lucide="rotate-cw" class="w-4 h-4" aria-hidden="true"></i>
          </button>

          <button id="mobileMenuToggleBtn"
                  type="button"
                  title="Open navigation menu"
                  aria-label="Open navigation menu"
                  aria-expanded="false"
                  aria-controls="mobileNavDrawer"
                  class="md:hidden sc-icon-btn">
            <i id="mobileMenuIcon" data-lucide="menu" class="w-4 h-4" aria-hidden="true"></i>
          </button>
        </div>
      </div>

      <!-- Desktop Horizontal Page Tabs -->
      <nav aria-label="Primary navigation" class="hidden md:block sc-nav-bar">
        <div class="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 flex items-center justify-between gap-4">
          <div class="flex items-center gap-1 overflow-x-auto nav-strip-scroll" role="list">
            ${desktopLinks}
          </div>
          ${!isSensorPage ? `
          <span class="hidden xl:inline-flex items-center gap-1.5 text-xs sc-text-muted shrink-0">
            <span>Manual Refresh Only</span>
          </span>` : `
          <span class="hidden xl:inline-flex items-center gap-1.5 text-xs sc-text-muted shrink-0">
            <span>Auto-Refresh: 10s</span>
          </span>`}
        </div>
      </nav>

      <!-- Mobile Dropdown Navigation Drawer -->
      <nav id="mobileNavDrawer" aria-label="Mobile navigation" class="hidden md:hidden sc-mobile-drawer px-4 py-3 space-y-1">
        ${mobileLinks}
        <button id="pwaInstallBtnMobile"
                type="button"
                class="hidden sc-btn sc-btn--primary w-full mt-2 min-h-[44px] justify-center">
          <i data-lucide="download" class="w-4 h-4 shrink-0" aria-hidden="true"></i>
          <span>Install App on Home Screen</span>
        </button>
      </nav>
    </header>
  `;

  // Ensure <main> has #mainContent target for skip link without overriding any existing id
  const mainEl = document.querySelector('main');
  if (mainEl && !mainEl.id) mainEl.id = 'mainContent';

  // Wire Theme Toggle (skip on sensors page where sensor-dashboard.js manages theme + chart redraw)
  if (!isSensorPage) {
    const themeBtn = document.getElementById('themeToggleBtn');
    const themeIcon = document.getElementById('themeIcon');
    const applyTheme = (isLight) => {
      document.documentElement.classList.toggle('light-theme', isLight);
      document.documentElement.classList.toggle('dark', !isLight);
      syncThemeColorMeta(isLight);
      if (themeIcon) themeIcon.setAttribute('data-lucide', isLight ? 'moon' : 'sun');
      if (themeBtn) themeBtn.setAttribute('aria-pressed', String(isLight));
      if (window.lucide) window.lucide.createIcons();
    };

    const savedTheme = localStorage.getItem('smartcity_theme');
    const prefersLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
    let isLight = savedTheme === 'light' || (!savedTheme && prefersLight);
    applyTheme(isLight);

    if (themeBtn) {
      themeBtn.addEventListener('click', () => {
        isLight = !isLight;
        localStorage.setItem('smartcity_theme', isLight ? 'light' : 'dark');
        applyTheme(isLight);
      });
    }
  }

  // Wire Mobile Menu Drawer
  const menuBtn = document.getElementById('mobileMenuToggleBtn');
  const drawer = document.getElementById('mobileNavDrawer');
  const menuIcon = document.getElementById('mobileMenuIcon');
  if (menuBtn && drawer) {
    menuBtn.addEventListener('click', () => {
      const isOpen = drawer.classList.toggle('hidden') === false;
      menuBtn.setAttribute('aria-expanded', String(isOpen));
      menuBtn.setAttribute('aria-label', isOpen ? 'Close navigation menu' : 'Open navigation menu');
      if (menuIcon) menuIcon.setAttribute('data-lucide', isOpen ? 'x' : 'menu');
      if (window.lucide) window.lucide.createIcons();
    });

    // Close drawer with Escape
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !drawer.classList.contains('hidden')) {
        drawer.classList.add('hidden');
        menuBtn.setAttribute('aria-expanded', 'false');
        if (menuIcon) menuIcon.setAttribute('data-lucide', 'menu');
        if (window.lucide) window.lucide.createIcons();
        menuBtn.focus();
      }
    });
  }

  // Wire native 1-tap Install App prompt when the browser allows install
  const syncInstallButtons = (show) => {
    ['pwaInstallBtn', 'pwaInstallBtnMobile'].forEach((id) => {
      const btn = document.getElementById(id);
      if (btn) btn.classList.toggle('hidden', !show);
    });
  };
  window.__syncPwaInstallButtons = (show) => {
    const standalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true;
    syncInstallButtons(show && !standalone);
  };

  const triggerInstall = async () => {
    const promptEvt = window.deferredInstallPrompt;
    if (!promptEvt) return;
    promptEvt.prompt();
    try {
      await promptEvt.userChoice;
    } catch (_) {}
    window.deferredInstallPrompt = null;
    syncInstallButtons(false);
  };

  ['pwaInstallBtn', 'pwaInstallBtnMobile'].forEach((id) => {
    const btn = document.getElementById(id);
    if (btn) btn.addEventListener('click', triggerInstall);
  });

  if (window.deferredInstallPrompt) {
    window.__syncPwaInstallButtons(true);
  }

  if (window.lucide) window.lucide.createIcons();
}

// Register PWA Service Worker safely across all 7 pages (HTTPS or localhost only)
function registerPwaServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  const host = window.location.hostname;
  const isSecure =
    window.location.protocol === 'https:' ||
    host === 'localhost' ||
    host === '127.0.0.1';
  if (!isSecure) return;

  window.addEventListener('load', () => {
    navigator.serviceWorker
      .register('/sw.js', { scope: '/' })
      .catch((err) => console.warn('[PWA] Service worker registration skipped:', err?.message));
  });
}

// Keep mobile browser chrome theme-color synced with Dark / Light theme
function syncThemeColorMeta(isLight) {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', isLight ? '#ffffff' : '#0b1120');
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => {
    renderSharedNav();
    syncThemeColorMeta(document.documentElement.classList.contains('light-theme'));
  });
} else {
  renderSharedNav();
  syncThemeColorMeta(document.documentElement.classList.contains('light-theme'));
}

registerPwaServiceWorker();
