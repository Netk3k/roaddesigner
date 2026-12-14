# RoadDesigner – Development Roadmap

Each phase is tested (unit + end-to-end) before the next begins.

## Phase 1 – Foundation ✅ complete
- [x] Project scaffold (Vite, React, TypeScript, MapLibre)
- [x] Full-screen real-world map: pan, zoom, rotate, scale bar, coordinates
- [x] Location search (Nominatim; also accepts "lat, lon")
- [x] Street map (OSM vector) and satellite imagery basemaps
- [x] OSM road overlay drawn at true metric width by road class, at every zoom
- [x] Road drawing tool (click points, double-click/Enter to finish, Esc cancels,
      Backspace removes last point), straight or curved
- [x] Seven road presets with editable properties (lanes, lane width, width,
      speed limit, colour, name)
- [x] Select and delete custom roads
- [x] Undo / redo
- [x] Save / load projects (browser storage + project file), GeoJSON export

## Phase 2 – Editing (next)
- Edit tool: drag control points, insert points on a segment, remove points
- Move a whole road; duplicate; reverse direction
- Snapping to own road endpoints/vertices; angle and length readouts while drawing

## Phase 3 – Lane-level rendering
- Lane markings (edge lines, lane dividers, centre lines) via metric line offsets
- Per-carriageway lane configuration for dual carriageways and motorways
- Hard shoulders, central reserve, verges as separate bands
- Polygon (footprint) generation for each road for accurate GIS export

## Phase 4 – Junctions
- Create-junction tool: connect road ends/intersections, T, cross, roundabout
- Slip-road generation (diverge/merge tapers) from motorway preset
- Network topology (nodes/edges) stored alongside geometry

## Phase 5 – OSM enrichment & analysis
- Query Overpass for the visible area to read real `lanes`, `width`, `maxspeed`
  tags and render existing roads at their tagged width
- Import an existing OSM road as an editable custom road
- Measurements: lengths, areas, curve radii vs. design speed checks

## Phase 6 – 3D
- Three.js view (MapLibre custom layer) using the same road model
- Terrain (DEM) and vertical alignment (gradients, bridges, tunnels)
