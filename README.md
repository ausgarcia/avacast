<p align="center">
  <img src="docs/store/feature-graphic.png" alt="AvyCast — 3D avalanche danger, slope by slope" width="100%" />
</p>

<p align="center">
  <img src="public/icon-192.png" alt="AvyCast" width="96" />
</p>

<h1 align="center">AvyCast</h1>

<p align="center">
  3D multi-source avalanche forecast tracker with DEM-computed per-slope danger gradients, avalanche path modeling, safe uphill routing, and an AR camera view (Web + Android).
</p>

<p align="center">
  <a href="https://github.com/ausgarcia/avycast/releases">Releases (Android APK)</a> ·
  <a href="https://github.com/ausgarcia/avycast/releases/tag/v1.0.0">Latest Release: v1.0.0</a>
</p>

---

## Google Play Store Showcase

<table align="center">
  <tr>
    <td align="center" width="25%"><img src="docs/store/phone-1.png" alt="3D per-slope avalanche danger map" width="220" /></td>
    <td align="center" width="25%"><img src="docs/store/phone-2.png" alt="Slope Attribution Inspector" width="220" /></td>
    <td align="center" width="25%"><img src="docs/store/phone-3.png" alt="Avalanche paths and runouts overlay" width="220" /></td>
    <td align="center" width="25%"><img src="docs/store/phone-4.png" alt="Uphill route planner with elevation profile" width="220" /></td>
  </tr>
</table>

## Desktop

<p align="center">
  <img src="docs/screenshots/desktop.png" alt="AvyCast desktop 3D map and Slope Attribution Inspector" width="100%" />
  <br />
  <sub>3D per-slope danger overlay, SNOTEL pins, and Slope Attribution Inspector</sub>
</p>

---

## Features in Release (`v1.0.0`)

Download the Android APK from the [`v1.0.0` release](https://github.com/ausgarcia/avycast/releases/tag/v1.0.0):

- **Multi-Source Live Bulletins**: Aggregates live avalanche forecasts from Avalanche.org (NAC, USA), Avalanche Canada, SLF Switzerland, EAWS Austria & Northern Italy (Tyrol, Carinthia, South Tyrol, Trentino / Dolomites), and Norway Varsom (NVE), along with NAC Avalanche Warnings, Center Advisories, and Forecaster Mountain Weather discussions.
- **3D Per-Slope Danger & Energy-Line Avalanche Paths**: Interactive 3D MapLibre GL terrain (`1.3×` exaggeration) with DEM-computed per-slope danger gradients, an **Avalanche Paths & Runouts** layer (`≥ 30°` crimson starting zones, purple tracks/gullies, and cyan `α ≥ 16°` energy-line runout fans with flat-valley glide and a 28-cell neighbor-tile halo), plus **Slope °**, **Aspect**, and **Zones** overlays.
- **Direct-Data Layers & Weather Telemetry**: Independent layer toggles and per-source checkboxes/Solo controls in the `Layers & Sources` panel, clickable USDA NRCS SNOTEL station pins (Western US snowpack depth, SWE, and temperature), clickable Avy / Snowobs mountain weather stations across 15 US avalanche centers, and Open-Meteo slope weather.
- **Slope Attribution Inspector**: Tap any mountain slope to view its computed danger score, slope angle, aspect, elevation, terrain multiplier, active avalanche problems with aspect-elevation roses, Overhead & Avalanche Path Exposure, nearest SNOTEL and Snowobs telemetry, and direct links to the official bulletin.
- **Dedicated Field Tools (`Uphill Route` & `AR View`)**: Separate `Tools` menu keeping active tools distinct from map overlay layers:
  - **Runout-Aware Safe Uphill Routing**: A* uphill route planner with configurable danger weighting that routes around high-danger slopes as well as overhead release zones and modeled runout paths, paired with an elevation/danger route profile.
  - **Augmented Reality (AR) Camera View**: Live rear-camera overlay projecting DEM-raymarched per-slope danger or avalanche paths (`Drape: Danger / Avy Paths / OFF`), skyline ridge trace, terrain-occluded 3D planned routes, and de-overlapped Snowobs station callouts. Supports tap-to-inspect crosshair, GPS + compass/gyro fusion with an Align Horizon (`±60°`) slider, and drag-to-aim preview fallback.
- **Zone Search & 3D Presets**: Instant search across forecast zones plus 9 built-in 3D presets (Berthoud Pass, Teton Pass, Little Cottonwood / Wasatch, Mt. Baker, Rogers Pass, Zermatt, Stubai / Tyrol, Sella / Dolomites, and Lyngen Alps).
- **Android App Packaging**: Built with Capacitor (`com.ausgarcia.avycast`) with camera/location permissions, adaptive/legacy launcher icons, and Android 14 layout verification.

## Features in Prerelease (`v1.1.0-alpha.1`)

New in [`v1.1.0-alpha.1`](https://github.com/ausgarcia/avycast/releases/tag/v1.1.0-alpha.1) (ahead of `v1.0.0`):

- **Reported Avalanches Layer (MIN & Regobs)**: Toggleable direct-data map layer plotting live geotagged avalanche reports from **Avalanche Canada MIN** and **Norway Varsom Regobs** with clickable photo popups, source attribution, and nearby reports surfaced inside the Slope Inspector.
- **Center Media & Video Briefings**: Direct links in the Slope Inspector to each center's official Instagram (including CAIC `@coavalancheinfo`, NWAC `@nwacus`, BTAC `@btacavy`, SAC `@savycenter`, GNFAC `@mtavalanche`), official observation portals / CAIC Avalanche Explorer, and on-demand inline YouTube video players.

---

## Tech Stack

- **Web / UI**: TypeScript, Vite, MapLibre GL JS (3D terrain + custom `avy://` DEM tile protocol)
- **Mobile**: Capacitor Android (`@capacitor/core`, `@capacitor/android`)
- **Testing**: Vitest, jsdom

## Getting Started

```bash
# Install dependencies
npm install

# Run the local dev server
npm run dev

# Type-check and build for production
npm run build

# Preview the production build
npm run preview

# Run unit tests
npm test

# Build web assets and sync to the Android Capacitor project
npm run android:sync
```

> **Safety Notice**: AvyCast is a planning and visualization aid. Always read the full official avalanche bulletin from your local forecast center and make conservative terrain decisions in the field.
