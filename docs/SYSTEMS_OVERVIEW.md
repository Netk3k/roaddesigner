# RoadDesigner – Systems overview (end of Phase 4)

December 2026. A review of every system as it stands after Phase 4 (live
traffic and events), the junction controls and the performance pass: what
each one does, how well it holds up, what is known to be wrong, and what to
do next. Measurements are from this review unless marked otherwise.

## At a glance

| | |
|---|---|
| Code | ~18,100 lines of TypeScript / TSX / CSS in 90 files (React 19, MapLibre GL 6, Zustand 5, Vite 8) |
| Unit tests | 181, all passing (20 files, ~8 s) |
| End-to-end checks | 167 in a real browser on real map data, all passing (Phase 2: 43, Phase 3: 44, Phase 4: 80) |
| Type check | clean |
| Dependencies | 6 runtime; `npm audit`: 0 vulnerabilities; all within a patch release of latest |
| Bundle | 1.5 MB app script (mostly MapLibre) + 0.5 MB MapLibre worker + 0.17 MB traffic worker |
| Simulation speed | 10 simulated minutes on 9 real z14 tiles: 10.6 s (normal, ~3,000 vehicles), 19.4 s (rush hour, ~5,700) |
| Version control | **Only Phase 1 is committed; everything since is uncommitted, with no remote** (see Risks) |

Overall: the design tools and rendering are solid and well covered. The traffic
simulation is detailed and safe (no collisions or red-light running in any
test), but it **does not reach a steady state on large areas over long runs**:
traffic slowly locks up (see Traffic health). That is the most important thing
to fix next.

## 1. Map and base data

**What it does.** OpenFreeMap vector tiles (OpenStreetMap data) as the street
map, Esri World Imagery as satellite, place search through Nominatim (or typed
"lat, lon"). Real roads are redrawn at true metric width by class at every zoom.

**Files.** `config/mapProviders.ts`, `map/style.ts`, `map/layers/network.ts`, `services/geocoding.ts`.

**Health.** Good. Attribution for OpenFreeMap / OpenMapTiles / OpenStreetMap
and Esri is shown. Search is rate-limited to Nominatim's one request a second,
and is mocked in the e2e tests so they don't load the public service.

**Watch.** Esri World Imagery's terms allow this kind of use with attribution;
a public or commercial release should check them again. Both tile services are
free community / public endpoints with no service-level guarantee.

## 2. Design model, history and project files

**What it does.** The design is an immutable document: designed roads (control
points + properties + bridge / tunnel spans), junctions and edits to real
roads. Undo / redo keeps whole documents, with typing and slider drags merged
into one step. Projects save to browser storage or a project file (format v3;
v1 and v2 files migrate), and export as GeoJSON.

**Files.** `core/types.ts`, `core/history.ts`, `state/store.ts`, `core/project/*`.

**Health.** Good. Round-trip tests cover every field, including the new
prohibited turns and signal timings, which the loader previously dropped (fixed
in this round). A failed browser-storage save says so and points to the
project file.

**Watch.** Browser storage holds about 5 MB; a very large design with many
real-road edits can exceed it (the error is handled; the file always works).

## 3. Drawing and editing tools

**What it does.** Draw (dot to dot or free draw), Select, Edit (drag / insert
/ delete points, move roads and junctions), Remove (whole road, section, brush;
real roads too), Junction, Bridge. Ends snap to roads and junctions; crossings
can bridge, tunnel, join or be ignored; drawing onto a dual carriageway joins
one or both carriageways.

**Files.** `map/tools/*`, `map/designOps.ts`, `map/osm.ts`, `core/network/roadOps.ts`.

**Health.** Good. Heavily covered by the e2e tests. Large designs were made
fast in Stage 14: with 120 roads a mouse move in the Junction tool fell from
~8.5 s to ~15 ms, and adding a road from 32 ms to 1 ms.

**Known issues.** The e2e check "Auto road number follows local numbering" is
occasionally flaky (timing of the base-map labels it reads), not a fault in the
feature.

## 4. Road rendering

**What it does.** One road stack per level (tunnel, ground, bridge) shared by
real and designed roads, so they blend. True-scale widths; dual carriageways as
two one-way carriageways; colours match the base map; class and width changes
taper; UK number plates (motorway, primary, non-primary) and road names in the
map's own label style; removed real roads stay hidden at every zoom. Designed
roads are written to the map by difference, so only changed tiles redraw.

**Files.** `map/networkData.ts`, `map/diffSource.ts`, `map/layers/*`, `core/network/roadBlend.ts`, `map/plateImages.ts`.

**Health.** Good. The fillet and flare glitches from earlier phases are gone
(flares on roundabouts were removed for that reason).

**Not yet.** Lane markings, hard-shoulder and verge bands, and lane drops are
Phase 5 on the roadmap.

## 5. Junctions

**What it does.** Priority, signals, roundabout and mini-roundabout; corner
radii; ring and island radius; markings; which roads join. New in this round:
**prohibited turns** (per movement, traffic re-routes), **visible traffic
lights** (UK heads at each stop line, lit from the simulation), and **editable
timings** (stages, green per road, all-red, cycle shown).

**Files.** `core/network/junctionGeometry.ts`, `core/network/junctionTurns.ts`, `ui/panels/JunctionPanel.tsx`, `map/layers/signalHeads.ts`.

**Health.** Good; 8 new unit tests and 6 new e2e checks.

**Gaps.**
- Real roads carry no signal data in the tiles, so **every real junction runs
  as give-way** (the test area has 4,629 junctions and no signals). Only
  junctions the player marks as signals get lights.
- No red + amber phase before green, and no filter arrows or pedestrian stages.
- Roundabouts don't yet join every road that runs through them (backlog #22),
  and there is no standalone roundabout tool or bridge-level roundabout (#25).

## 6. Traffic simulation

### Road graph (`sim/network/build.ts`)
Builds directed links (one per carriageway, with lanes) from the z14 tiles
plus the design, lane-to-lane movements through junctions, conflicts between
movements, priorities, signal phases and roundabout rings, and bridge / tunnel
levels. Real roundabouts are found by shape. 230–300 ms for 9 tiles (9,361
links, 14,853 movements), run in the worker on each design change.

### Engine (`sim/engine/`)
Intelligent Driver Model car-following, gap acceptance, zip merging, signals,
roundabout priority, lane changes (including making room for merging traffic
and overtaking on single carriageways), shortest-time routing. Deterministic
for a seed. Safety rules are tested every step: no overlaps, no conflicting
movements at once, no entering on red, no speeding.

### Worker, rendering, overlay (`sim/worker.ts`, `map/traffic/*`)
The engine runs off the main thread and streams 20 frames a second as one
binary buffer. All vehicles are drawn in one WebGL call. The congestion
overlay colours each direction of each road, and the view switches between
vehicles and density lines with zoom.

### Traffic health (measured in this review)
30 simulated minutes on the same 9 real tiles (3 tiles across; the app
simulates up to 3.5 across when showing vehicles):

| Density | Vehicles at end | Arrived | Removed as stuck | Mean speed | Stationary |
|---|---|---|---|---|---|
| Normal | 5,999 (cap 6,000) | 4,047 | 1,290 (13 % of those entering) | 8.2 mph | 51 % |
| Rush hour | 6,000 (cap) | 4,127 | 2,042 (21 %) | 5.6 mph | 59 % |

Sampled every 5 minutes at normal density, the number on the road rises the
whole time (2,088 → 3,022 → 3,841 → 4,659 → 5,376 → 5,999): vehicles enter
faster than the network lets them leave. The queues are mostly on main roads
behind ordinary junctions where real roads are cut into short pieces, and a
few real roundabouts are jammed from the fifth minute on and stay jammed.
"Normal" traffic should settle to a steady state instead.

Likely causes, to confirm when fixing:
1. **Demand is not tied to capacity.** Entry flow is set per boundary road
   from its class and lane count, independent of what the junctions inside
   can carry.
2. **Spill-back locks junctions.** Once a queue reaches back across a
   junction, crossing traffic waits on it and the jam spreads; nothing
   unlocks a circular wait (most visible at small real roundabouts).
3. **Stuck vehicles are removed only after a long wait,** so a jam holds for
   minutes before it eases.

Smaller areas and shorter runs (what the e2e tests and most playtesting use)
don't show it, which is why it hasn't come up.

### Known issues (traffic)
- **Gridlock on long runs over large areas** (above). High.
- Vehicles at slip-road give-way lines on very short links can overlap the
  main lane visually. Low.
- Roundabout entry joints: some vehicles turn right, then swing left round
  the ring (#33). Medium (visual).
- Trips start and end at road ends weighted by road class, not at buildings,
  and through traffic isn't limited to long dual carriageways and motorways (#30).

## 7. Events

**What it does.** Breakdowns, collisions (minor / serious, with police,
ambulance and fire crews from real stations, road closures, air ambulance),
roadworks (lanes coned off, temporary lights, closures), road closures, 999
calls (medical, vehicle fire, police stop), police pursuits (crash / caught /
escape, police helicopter), A → B scenarios with journey-time statistics, and
random incidents that happen on their own. Events only affect the traffic,
never the design.

**Files.** `sim/events/*` (manager, collision, crew, pursuit, scenario, incidents), `ui/EventsSection.tsx`, `map/traffic/eventLayer.ts`.

**Health.** Good. 50 unit tests, and most of the 80 Phase 4 e2e checks. A failing event stops
only itself and shows its error. All event types running together are part of
the performance fingerprint.

**Known issues.** A fleeing suspect ignores road closures and drives through
them. Low.

## 8. Interface

Left toolbar, top bar (project, save / load, GeoJSON, undo / redo, map /
satellite), right panel (tool options, road and junction properties, project
overview), the Live traffic panel (controls, visualisation, events) and the
status bar. Keyboard shortcuts for every tool.

**Health.** Good. The traffic panel's road-type and vehicle choices now wrap
instead of overflowing.

**Gaps.** No onboarding or help screen beyond tooltips. Keyboard access to the
map tools works, but the panels haven't had an accessibility review.

## 9. Performance

| Where | Result |
|---|---|
| Design editing with 120 roads | adding a road ~1 ms; rename ~15 ms; Junction tool mouse move ~15 ms |
| Simulation | 26–34 % faster after the performance pass, with a fixed-seed fingerprint of the whole state unchanged to the last bit |
| Frame building | 0.78 ms (normal), 1.4 ms (rush hour) per frame |
| Graph build | 230–300 ms per rebuild (in the worker) |

**Headroom.** At 1× rush hour on the largest area the worker uses about 6 % of
one core (simulation plus frames); at 8× about 30 %. The remaining engine cost is memory
access (reading the vehicle ahead), not arithmetic.

## 10. Risks

1. **No version control since Phase 1.** All of Phases 2–4 exist only in this
   working copy and the zips. One lost container or a bad edit can't be
   rolled back. Commit now and push to a private GitHub repository.
2. **Traffic lock-up on long runs** (section 6). It undermines what the
   simulation is for: judging whether a design copes.
3. **Large core files.** `sim/engine/engine.ts` is 2,586 lines and
   `sim/events/manager.ts` 1,014. They are well commented and tested, but
   splitting the engine (junction entry, lane changing, signals, event hooks)
   would make further work safer.
4. **Free public services** (map tiles, imagery, search) with no guarantee.
   Acceptable for a design tool; worth a fallback before any public release.

## 11. Backlog

| # | Item | Status |
|---|---|---|
| 22 | Roundabouts join every road that runs through them | open |
| 23 | One-way direction flip; one-way dual-carriageway connectors | open |
| 24 | Upgrade real roads (class, lanes, dual) | open |
| 25 | Standalone roundabout tool; bridge-level roundabouts | open |
| 30 | Trips from buildings; through traffic only on long main roads | open |
| 31 | Emergency vehicles from real stations; air ambulance; police helicopter | **done** (Stages 9–13) |
| 33 | Roundabout entry joints (turn right, then swing left) | open |
| 44 | UK advance direction sign preview | idea only, not to start until asked |
| – | Region setting (e.g. Polish roads, driving on the right) | discussed, not started |

## 12. Recommended next steps

In order:

1. **Commit the work and push it to a private repository** (minutes; removes
   the biggest risk).
2. **Fix the traffic lock-up.** Tie entry flow to what the network can
   carry, stop vehicles from entering a junction they can't clear (already
   done for crossings; extend it to merges and short links), and resolve
   circular waits at small roundabouts. Use the 30-minute health run above as
   the test: the number on the road should level off, and few should be
   removed as stuck.
3. **Roundabout fixes**: entry joints (#33), then joining every road through
   them (#22).
4. **Real-road upgrades and one-way tools** (#24, #23), which players will
   reach for once they redesign real junctions.
5. **Trips from buildings** (#30), which makes demand more realistic and also
   helps with step 2.
6. **Split `engine.ts`** before the next large traffic feature.
7. Then the roadmap: Phase 5 lane-level rendering, Phase 6 interchanges, and
   the region setting if wanted.
