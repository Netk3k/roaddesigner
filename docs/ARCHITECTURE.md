# RoadDesigner – Architecture

RoadDesigner is a browser-based tool for designing custom road networks over
real-world geography. Phase 1 targets desktop browsers; the code is organised
so that the domain model can later drive a Three.js 3D renderer.

## Stack

| Concern            | Choice                                                         |
|--------------------|----------------------------------------------------------------|
| UI                 | React 19 + TypeScript, bundled with Vite                       |
| Map engine         | MapLibre GL JS (WebGL, vector + raster tiles)                  |
| State              | Zustand store with snapshot-based undo/redo                    |
| Custom road data   | GeoJSON (RFC 7946, WGS84 lon/lat)                              |
| Tests              | Vitest (pure domain code), Playwright (end-to-end in Chromium) |

## Real-world data sources

| Layer              | Provider                               | Licence / terms                                           |
|--------------------|----------------------------------------|-----------------------------------------------------------|
| Street map + OSM roads | OpenFreeMap vector tiles (OpenMapTiles schema, full OSM planet, updated weekly) | ODbL – © OpenStreetMap contributors, free, no key |
| Satellite imagery  | Esri World Imagery (default) or MapTiler Satellite (set `VITE_MAPTILER_KEY`) | Provider terms; attribution shown on the map. For commercial/production use obtain an ArcGIS Location Platform or MapTiler account. |
| Location search    | Nominatim (OSM)                        | ODbL; usage policy: ≤1 req/s, no autocomplete – the app only queries on submit |

Google imagery is **not** used. Providers are configured in one place:
`src/config/mapProviders.ts`.

## Module layout

```
src/
  core/                 Framework-free domain logic (no React, no MapLibre)
    types.ts            Road, RoadProperties, Project, LngLat
    roadPresets.ts      Road-type presets and width derivation
    osmRoadClasses.ts   Real-world metric widths per OSM road class
    history.ts          Undo/redo stack (snapshot based, coalescing)
    geometry/           Local metric projection, Catmull–Rom curves, measurements
    project/            Project file (de)serialisation, browser storage, GeoJSON export
  state/store.ts        Application state (document, selection, tool, map options)
  map/                  MapLibre adapter – the only code that touches MapLibre
    MapController.ts    Owns the map instance; syncs store → map; routes input to tools
    style.ts            Composes the OSM vector style + satellite raster into one style
    scale.ts            Metres→pixels width expressions (true scale at every zoom)
    layers/             OSM road overlay, custom road layers, drawing-draft layers
    tools/              Interaction tools (select, draw, delete) behind one interface
  services/geocoding.ts Nominatim search + coordinate parsing
  ui/                   React components: toolbars, properties panel, dialogs
```

### Separation of custom and OSM data

OSM roads come only from the vector tile source `openmaptiles`. Custom roads
live in the application document and are rendered from their own GeoJSON
sources (`rd-roads`, `rd-draft`, …). They are never merged; saving, loading and
exporting deal exclusively with custom roads.

### Road geometry model

A road is stored as its **control points** (`LngLat[]`) plus properties. When
`curved` is true, the rendered centreline is a centripetal Catmull–Rom spline
passing through every control point, computed in a local metric projection so
curves are geometrically correct in metres, then converted back to lon/lat.
Control points remain the editable source of truth; rendered geometry is
derived and is what GeoJSON export contains.

### True-scale road widths

MapLibre line widths are in screen pixels. Roads must instead appear at their
real width at every zoom level, so every width is generated from metres:

```
pixels = metres × 512 × 2^zoom / (40 075 016.686 × cos(latitude))
```

`map/scale.ts` builds `interpolate exponential 2` zoom expressions (exact for
this formula) with a per-class minimum pixel width so roads stay visible when
zoomed out. The latitude factor is refreshed as the map moves.

* OSM roads get widths from `core/osmRoadClasses.ts` (e.g. motorway
  carriageway ≈ 14 m, residential ≈ 5.5 m), refined by `oneway` and `ramp`
  attributes. OpenMapTiles does not carry OSM `lanes`/`width` tags; reading
  those via Overpass is a roadmap item.
* Custom roads use `lanes × laneWidth + shoulders/central reserve` from their
  preset (overridable). A custom motorway (both carriageways, ≈ 31.5 m)
  therefore lines up with a real motorway's two OSM carriageways.

### Interaction tools

Each tool implements `MapTool` (`activate`, `deactivate`, `onClick`,
`onMouseMove`, `onDoubleClick`, `onKeyDown`). `MapController` routes map
events to the active tool, so new tools (edit, junction) plug in without
touching the others.

### Undo / redo

Every edit replaces the immutable document (`{ roads }`) and pushes the old one
onto the history stack. Rapid edits of the same field (e.g. typing a name) are
coalesced into one undo step.

### Path to 3D (Three.js)

The core model is renderer-agnostic and uses WGS84 coordinates. A Three.js
view can either run as a MapLibre custom layer (sharing the camera) or as a
standalone scene using the same local metric projection from
`core/geometry/projection.ts`. Elevation can be added as an optional third
coordinate on control points.
