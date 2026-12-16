# RoadDesigner – Development Roadmap

Each phase is tested (unit + end-to-end) before the next begins. For the
state of every system after Phase 4, see [SYSTEMS_OVERVIEW.md](SYSTEMS_OVERVIEW.md).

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

## Phase 2 – Editing, junctions, removal, bridges, names ✅ complete
- [x] Two drawing modes: dot-to-dot (corners smoothed into curves) and free draw
      (drag; simplified and smoothed)
- [x] Snapping road ends to junctions, road ends, designed roads and real roads;
      a junction is created where a road is snapped on
- [x] Edit tool: drag / insert / delete control points, move a whole road, move a
      junction (connected road ends follow)
- [x] Junctions with designed and real-world arms: priority, signals, roundabout,
      mini-roundabout; kerb radius for the whole junction and per corner; ring and
      island radius; give-way / stop markings; include or exclude arms; true
      fillet kerb returns; central reserves open across side roads
- [x] Crossings: a new road can bridge over, tunnel under, or join the roads it
      crosses (or ignore them); Bridge tool; "make bridge" from a junction;
      editable bridge and tunnel spans; bridges drawn like real map bridges
- [x] Remove roads, designed or real: whole road, section between two clicks
      (following a real road across the OSM ways it is split into) and an
      adjustable brush; real-road removals are stored as edits, can be restored,
      and their labels follow
- [x] Road names and numbers drawn with the real map's own label and shield
      styles; numbers suggested from the local scheme (e.g. A5xxx around Sutton
      Coldfield), inherited from roads that are snapped onto
- [x] Project format v2 (junctions, structures, real-road edits); v1 files migrate

## Phase 3 – UK road types, carriageways, number plates ✅ complete
- [x] Road types named as placed: Motorway, A road – primary route, A road –
      non-primary, B road, Country road, Slip road, Service road; every main
      type can be drawn as a single or a dual carriageway
- [x] Dual carriageways drawn as two parallel one-way carriageways (keep-left),
      like real map data; single and dual roads of a class share the real map
      colour (a dual B road stays B-road coloured)
- [x] UK road-number plates on the map and in the UI: motorway white on blue,
      primary route yellow on green, non-primary A and B roads black on white
      (BS 381C colours); plate picker per road, limited to what the number
      allows
- [x] Slip roads take the class of the road they serve, get no number of their
      own and merge into the carriageway without a junction
- [x] Where a road runs on into a different class or cross-section, the bigger
      road tapers into the smaller: width narrows, a dual's carriageways
      converge, colours fade
- [x] Shallow-angle connections no longer produce spiky kerb fillets
- [x] Designed roads appear and disappear at the same zoom as real roads of
      their class; removed real roads and their plates stay hidden at every zoom
- [x] Edits apply when a handle is released (live preview while dragging);
      right-click removes the last placed point while drawing
- [x] Project format v3 (carriageways, plates, new road types); v1/v2 migrate

## Phase 4 – Live traffic simulation and events ✅ complete
- [x] Road graph from the real map tiles plus the design (one link per
      carriageway, lane-to-lane movements, conflicts, priorities, signal
      phases, roundabouts, bridge and tunnel levels)
- [x] Engine in a worker: car-following (IDM), gap acceptance, zip merging,
      signals, roundabouts, lane changes, overtaking, shortest-time routing
- [x] All vehicles drawn in one WebGL layer; congestion overlay; vehicles /
      density lines by zoom; play, pause, speed and density controls
- [x] Events: breakdowns, collisions with emergency crews from real stations,
      roadworks, closures, 999 calls, police pursuits with a helicopter,
      A → B scenarios with journey times, random incidents
- [x] Junction controls: prohibited turns, visible traffic lights, editable
      signal timings
- [x] Performance pass (design editing and simulation), behaviour unchanged
- [x] Traffic settles to a steady state on long runs over large areas: routes
      follow measured queues and fewer trips are made into a jam (see
      SYSTEMS_OVERVIEW.md, "Traffic health")
- [x] Demand from the map itself: trips start and end at buildings, deliveries
      at shops and industrial land, through traffic only on main roads
- [x] Fixes before Phase 5: roundabout entry joints, roads through roundabouts,
      one-way reverse and link roads, upgrading real roads, a standalone and an
      overhead (bridge-level) roundabout
- [ ] Peak / off-peak profiles; optionally calibrated with DfT counts and ONS
      population

## Phase 5 – Lane-level rendering (in progress, see PHASE5_PLAN.md)
- [x] Lane markings (edge lines, lane dividers, centre lines, warning lines,
      broken edges at side roads and merges) via metric line offsets
- [x] Hard shoulders, hard strips and central reserve (grass or paved, with a
      barrier) as separate bands (verges taken out after the playtest)
- [x] Per-carriageway lane configuration: lanes gained and dropped along a
      road with tapers, drawn and driven; smoother tapers into roads with
      fewer lanes; joining roads drawn beneath the road they join; lane
      markings on real roads; roundabout ring class and open middle
- [x] Junction and merge markings: paved gores with chevrons or hatching where
      roads join and leave, lane arrows on multi-lane approaches, ghost
      islands with right-turn lanes (drawn and driven)
- Polygon (footprint) generation for each road for accurate GIS export

## Phase 6 – Interchanges & network
- Automatic slip-road generation (diverge/merge tapers) from the motorway preset
- Grade-separated interchange templates (diamond, roundabout interchange)
- Network topology (nodes/edges) stored alongside geometry
- Duplicate / reverse roads; angle and length readouts while drawing

## Phase 7 – OSM enrichment & analysis
- Query Overpass for the visible area to read real `lanes`, `width`, `maxspeed`
  tags and render existing roads at their tagged width
- Import an existing OSM road as an editable custom road
- Measurements: lengths, areas, curve radii vs. design speed checks

The app stays a 2D map: a 3D view is not planned.
