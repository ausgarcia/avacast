<p align="center">
  <img src="docs/store/feature-graphic.png" alt="AvaCast — 3D avalanche danger, slope by slope" width="100%" />
</p>

<p align="center">
  <img src="public/icon-192.png" alt="AvaCast" width="96" />
</p>

<h1 align="center">AvaCast</h1>

<p align="center">
  3D multi-source avalanche forecast tracker with DEM-computed per-slope danger gradients, avalanche path modeling, safe uphill routing, offline backcountry packs, an AR camera view, and an offline slope inclinometer (Web + Android).
</p>

<p align="center">
  <a href="https://ausgarcia.github.io/avacast/">Live Web App</a> ·
  <a href="https://github.com/ausgarcia/avacast/releases">Releases (Android APK)</a> ·
  <a href="https://github.com/ausgarcia/avacast/releases/tag/v1.2.1">Latest Release: v1.2.1</a>
</p>

---

## Google Play Store Showcase

<table align="center">
  <tr>
    <td align="center" width="33%"><img src="docs/store/phone-1.png" alt="3D per-slope avalanche danger map" width="240" /></td>
    <td align="center" width="33%"><img src="docs/store/phone-2.png" alt="Slope Attribution Inspector" width="240" /></td>
    <td align="center" width="33%"><img src="docs/store/phone-3.png" alt="Avalanche paths and runouts overlay" width="240" /></td>
  </tr>
  <tr>
    <td align="center" width="33%"><img src="docs/store/phone-4.png" alt="Top-down Offline Pack downloader with auto-sync" width="240" /></td>
    <td align="center" width="33%"><img src="docs/store/phone-5.png" alt="Unified AR View with pinch-zoomable minimap and place labels" width="240" /></td>
    <td align="center" width="33%"><img src="docs/store/phone-6.png" alt="100% offline backcountry inclinometer and 2D bubble level" width="240" /></td>
  </tr>
</table>

## Desktop

<p align="center">
  <img src="docs/screenshots/desktop.png" alt="AvaCast desktop 3D map and Slope Attribution Inspector" width="100%" />
  <br />
  <sub>3D per-slope danger overlay, SNOTEL pins, and Slope Attribution Inspector</sub>
</p>

---

## Features in Release (`v1.2.1`)

Download the Android APK from the [`v1.2.1` release](https://github.com/ausgarcia/avacast/releases/tag/v1.2.1) or open the [live web app](https://ausgarcia.github.io/avacast/):

- **Offline Backcountry Packs & Auto-Sync**: Download unified offline packs (up to 320 DEM tiles per area) via a top-down, north-locked 1:1 square selection frame that caches **3D DEM terrain**, **Esri satellite imagery**, **official forecasts**, **reported avalanches**, and **weather stations** in IndexedDB (`avacast-offline-v1`). Saved packs display translucent coverage boxes with overlap warnings on the Offline map, power both the main 3D map and AR offline, and auto-sync fresh bulletins & reports whenever you're back online.
- **100% Offline Backcountry Inclinometer (`Clino` in AR)**: Hardware-sensor slope meter with three modes — **Camera Sight** (sideways profile sighting with real-horizon counter-rotation), **Phone Edge** (fall-line / ski-pole sighting), and **Lay on Skis** (2D bullseye bubble level with 15°/30°/45° rings) — plus **Hold / Lock Angle**, **Zero Cal**, 30°–45° prime slab band highlighting, and live DEM slope comparison.
- **Augmented Reality (AR) Camera & Map Viewpoint**:
  - Unified `glass-card` AR top header (`GPS | Map | Clino | Exit` + integrated live heading and status) matching the main map UI, with portrait orientation lock on Android and clean GPS startup without Map-mode backdrop pop-in.
  - Live rear-camera GPS/compass overlay **and** satellite-draped **Map Viewpoint** mode with an **Expandable Interactive Minimap** featuring smooth two-finger **pinch-to-zoom**, `−`/`+` zoom buttons, **place/peak/road labels**, offline cached tiles, and multi-tap viewpoint relocation (stays open until you tap `×`).
  - Full collapsible **3D Overlay** dock (`Danger`, `Paths`, `Slope °`, `Aspect`, `Zones`, `Off`) with matching dynamic color keys, **AR Settings** (`Align Horizon ±60°`), center crosshair live **Slope ° (Aspect)** readout, and tap-to-inspect.
- **Multi-Source Live Bulletins**: Aggregates live avalanche forecasts from Avalanche.org (NAC, USA), Avalanche Canada, SLF Switzerland, EAWS Austria & Northern Italy (Tyrol, Carinthia, South Tyrol, Trentino / Dolomites), and Norway Varsom (NVE), along with NAC Avalanche Warnings, Center Advisories, and Forecaster Mountain Weather discussions.
- **Live Reported Avalanches Layer**: Independent toggle plotting recent geotagged avalanche observations from **CAIC Colorado** (`api.avalanche.state.co.us`), **Avalanche Canada MIN**, and **Norway Varsom Regobs** with clickable photo popups, size/trigger/aspect details, and nearby reports surfaced in the Slope Inspector.
- **3D Per-Slope Danger & Energy-Line Avalanche Paths**: Interactive 3D MapLibre GL terrain (true-scale `1×` default with `1.3×`, `1.8×`, and `2D Flat` modes) with DEM-computed per-slope danger gradients, an **Avalanche Paths & Runouts** layer (`≥ 30°` crimson starting zones, purple tracks/gullies, and cyan `α ≥ 16°` energy-line runout fans with flat-valley glide and neighbor-tile halo), plus **Slope °**, **Aspect**, **Zones**, and **Place & Road Labels** overlays.
- **Direct-Data Layers, Weather Telemetry & Center Media**: Independent layer toggles and per-source checkboxes/Solo controls in `Layers`, clickable USDA NRCS SNOTEL and Avy / Snowobs weather station pins, Open-Meteo slope weather, and targeted center conditions media (CAIC official conditions videos, Instagram links, and observation portals).
- **Slope Attribution Inspector & Safe Uphill Routing**: Sticky-header Slope Inspector with aspect-elevation roses and Overhead & Avalanche Path Exposure, paired with a runout-aware A* uphill route planner and elevation/danger profile.
- **Global Town, Peak & Zone Search + Unified Header**: Instant search across forecast zones, towns, peaks, and passes (Photon + Open-Meteo Geocoding) integrated into a 4-column hairline-segmented unified top bar (`Layers | Uphill | Offline | AR`).
- **Android App Packaging**: Built with Capacitor (`com.ausgarcia.avacast`) with portrait lock, camera/location permissions, adaptive/legacy launcher icons, and IndexedDB offline tile protocols.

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

> **Safety Notice**: AvaCast is a planning and visualization aid. Always read the full official avalanche bulletin from your local forecast center and make conservative terrain decisions in the field.
