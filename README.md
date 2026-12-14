# RoadDesigner

Design custom roads, highways, motorways and junctions directly over real-world
geography – anywhere in the world – in the browser.

Phase 1 (this version): real-world street & satellite maps, location search,
existing OpenStreetMap roads drawn at their real width, a road drawing tool
with seven road presets, editable road properties, undo/redo, and project
save/load plus GeoJSON export. See [docs/ROADMAP.md](docs/ROADMAP.md) for what
comes next and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how it works.

## Run it

Requires Node.js 20+ and an internet connection (all map data is live).

```bash
npm install
npm run dev          # http://localhost:5173
```

Production build: `npm run build` then `npm run preview`.

### Optional: MapTiler satellite imagery

By default satellite imagery comes from Esri World Imagery. To use MapTiler
Satellite instead, copy `.env.example` to `.env` and set `VITE_MAPTILER_KEY`.

## Using the app

| Action | How |
|---|---|
| Pan / zoom / rotate | Drag · scroll wheel · right-drag (or Ctrl+drag) to rotate/tilt |
| Search | Type a place, address or `lat, lon` in the top bar and press Enter |
| Street map / satellite | **Map / Satellite** switch, top right; layer options (OSM road overlay, labels, overlay opacity) behind the layers button |
| Draw a road | **Draw** (D), pick a road type in the right panel, click points on the map. Double-click or Enter finishes; Backspace removes the last point; Esc cancels |
| Select / edit properties | **Select** (V), click a custom road; edit name, type, lanes, lane width, shoulders, central reserve, width, speed limit, colour, curved alignment |
| Delete | **Delete** tool (X) and click a road, or select a road and press Delete |
| Undo / redo | Toolbar buttons, Ctrl+Z / Ctrl+Shift+Z (Ctrl+Y) |
| Save / load | **Save** (Ctrl+S) stores the project in this browser; **Load** lists saved projects and can open a project file. The download button saves a project file (`.roaddesigner.json`) |
| Export | **GeoJSON** exports the custom roads (rendered centrelines + properties, WGS84) |

The current view is kept in the URL (`#zoom/lat/lon`), so locations can be bookmarked.

## Real-world road widths

Every road – OSM or custom – is drawn at its real width in metres and stays
correct at every zoom level (and latitude). When zoomed out, roads keep a
minimum on-screen width so the network stays legible. OSM road widths come
from the road class (`core/osmRoadClasses.ts`); custom road widths come from
`lanes × lane width + shoulders + central reserve`, or a manual width.

## Tests

```bash
npm test                                   # unit tests (Vitest)
npm run build && npx vite preview --port 4173 &
npx playwright install chromium            # first time only
npm run e2e                                # end-to-end against live map data
```

The end-to-end test serves a recorded Nominatim response for the search step
because Nominatim rejects headless browsers; everything else uses live data.

## Data sources & licences

* Map data © [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors (ODbL), vector tiles by [OpenFreeMap](https://openfreemap.org) / OpenMapTiles.
* Satellite imagery © Esri, Maxar, Earthstar Geographics and the GIS User Community (or © MapTiler when configured). For commercial or production use, review the imagery provider's terms – Esri basemaps require an ArcGIS account for production use.
* Search by [Nominatim](https://nominatim.org) – please respect its [usage policy](https://operations.osmfoundation.org/policies/nominatim/) (the app queries only on submit). For heavy use, self-host Nominatim or use a commercial geocoder.
* Google Maps imagery is not used.
