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
  <a href="https://ausgarcia.github.io/avycast/">Live Web App</a> ·
  <a href="https://github.com/ausgarcia/avycast/releases">Releases (Android APK)</a> ·
  <a href="https://github.com/ausgarcia/avycast/releases/tag/v1.1.6">Latest Release: v1.1.6</a>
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
    <td align="center" width="33%"><img src="docs/store/phone-4.png" alt="Uphill route planner with elevation profile" width="240" /></td>
    <td align="center" width="33%"><img src="docs/store/phone-5.png" alt="AR View with satellite drape, slope readout, and 3D overlay controls" width="240" /></td>
    <td align="center" width="33%"><img src="docs/store/phone-6.png" alt="AR Map Viewpoint expandable interactive minimap" width="240" /></td>
  </tr>
</table>

## Desktop

<p align="center">
  <img src="docs/screenshots/desktop.png" alt="AvyCast desktop 3D map and Slope Attribution Inspector" width="100%" />
  <br />
  <sub>3D per-slope danger overlay, SNOTEL pins, and Slope Attribution Inspector</sub>
</p>

---

## Features in Release (`v1.1.6`)

Download the Android APK from the [`v1.1.6` release](https://github.com/ausgarcia/avycast/releases/tag/v1.1.6) or open the [live web app](https://ausgarcia.github.io/avycast/):

- **Multi-Source Live Bulletins**: Aggregates live avalanche forecasts from Avalanche.org (NAC, USA), Avalanche Canada, SLF Switzerland, EAWS Austria & Northern Italy (Tyrol, Carinthia, South Tyrol, Trentino / Dolomites), and Norway Varsom (NVE), along with NAC Avalanche Warnings, Center Advisories, and Forecaster Mountain Weather discussions.
- **Live Reported Avalanches Layer**: Independent toggle plotting recent geotagged avalanche observations from **CAIC Colorado** (`api.avalanche.state.co.us`), **Avalanche Canada MIN**, and **Norway Varsom Regobs** with clickable photo popups, size/trigger/aspect details, and nearby reports surfaced in the Slope Inspector.
- **3D Per-Slope Danger & Energy-Line Avalanche Paths**: Interactive 3D MapLibre GL terrain (true-scale `1×` default with `1.3×`, `1.8×`, and `2D Flat` modes) with DEM-computed per-slope danger gradients, an **Avalanche Paths & Runouts** layer (`≥ 30°` crimson starting zones, purple tracks/gullies, and cyan `α ≥ 16°` energy-line runout fans with flat-valley glide and neighbor-tile halo), plus **Slope °**, **Aspect**, **Zones**, and **Place & Road Labels** overlays.
- **Augmented Reality (AR) Camera & Map Viewpoint**:
  - Live rear-camera GPS/compass overlay **and** satellite-draped **Map Viewpoint** mode for remote terrain previewing.
  - Full collapsible **3D Overlay** dock (`Danger`, `Paths`, `Slope °`, `Aspect`, `Zones`, `Off`) with matching dynamic color keys and a dedicated **AR Settings** section (`Align Horizon ±60°`).
  - **Expandable Interactive Minimap** in Map Viewpoint mode showing your position, live viewing-direction FOV cone, and active overlay — expand full-width and tap anywhere to relocate your AR viewpoint without leaving AR.
  - Center crosshair with explicit live **Slope ° (Aspect)**, danger score, elevation, and distance readout, plus direct tap-to-inspect anywhere on the terrain.
- **Direct-Data Layers, Weather Telemetry & Center Media**: Independent layer toggles and per-source checkboxes/Solo controls in `Layers & Sources`, clickable USDA NRCS SNOTEL and Avy / Snowobs weather station pins, Open-Meteo slope weather, and targeted center conditions media (CAIC official conditions videos, Instagram links, and observation portals).
- **Slope Attribution Inspector & Safe Uphill Routing**: Sticky-header Slope Inspector with aspect-elevation roses and Overhead & Avalanche Path Exposure, paired with a runout-aware A* uphill route planner and elevation/danger profile.
- **Global Town, Peak & Zone Search + Unified Header**: Instant search across forecast zones, towns, peaks, and passes (Photon + Open-Meteo Geocoding) integrated into a 3-column hairline-segmented unified top bar (`Uphill | AR View | Layers`) with keyboard-safe layout and consistent close controls across all popups.
- **Android App Packaging**: Built with Capacitor (`com.ausgarcia.avycast`) with camera/location permissions, adaptive/legacy launcher icons, smooth tile-render throttling/caching, and Android 14 layout verification.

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
