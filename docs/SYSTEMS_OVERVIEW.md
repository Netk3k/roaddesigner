# RoadDesigner – Systems overview (end of Phase 4)

December 2026. A review of every system as it stands after Phase 4 (live
traffic and events), the junction controls and the performance pass: what
each one does, how well it holds up, what is known to be wrong, and what to
do next. Measurements are from this review unless marked otherwise.

## At a glance

| | |
|---|---|
| Code | ~20,900 lines of TypeScript / TSX / CSS in 101 files (React 19, MapLibre GL 6, Zustand 5, Vite 8) |
| Unit tests | 262, all passing (29 files, ~10 s) |
| End-to-end checks | 212 in a real browser on real map data, all passing (Phase 2: 43, Phase 3: 44, Phase 4: 80, fixes before Phase 5: 14, Phase 5: 31) |
| Type check | clean |
| Dependencies | 6 runtime; `npm audit`: 0 vulnerabilities; all within a patch release of latest |
| Bundle | 1.5 MB app script (mostly MapLibre) + 0.5 MB MapLibre worker + 0.17 MB traffic worker |
| Simulation speed | 30 simulated minutes on 9 real z14 tiles: 28 s (normal, ~1,700 vehicles), 54 s (rush hour, ~3,400) |
| Version control | Committed and pushed to a private GitHub repository |

Overall: the design tools and rendering are solid and well covered. The traffic
simulation is detailed and safe (no collisions or red-light running in any
test). Traffic used to lock up on large areas over long runs; it now settles
to a steady state (see Traffic health).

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
real roads too), Junction, Roundabout, Bridge. Select also picks real roads,
which can be **upgraded** to a designed road in their place (then given another
class, lanes or a second carriageway); one-way roads can be reversed, and the
**Link road** type makes one-way connectors. Ends snap to roads and junctions; crossings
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

**Phase 5 so far.** Lane markings and carriageway bands (hard shoulders and
strips, central reserve and barrier; the grass verges were taken out after
the playtest) are drawn from zoom 17. Stage 3 added lane changes along a road
(drawn, and driven by the simulation), smoother tapers into roads with fewer
lanes, joining roads drawn beneath the road they join (no more slip roads
capped in the middle of a carriageway), and lane markings on real roads from
their class. Two traffic fixes from the playtest came with it: a roundabout
placed over a real junction no longer builds overlapping ring links (which
let a lorry get stuck and the ring lock up), and any road drawn into a dual
carriageway like a slip road now merges into lane 1 at speed instead of
waiting for every lane to be empty. Stage 4 added junction and merge
markings: paved gores with chevrons (or hatching) where roads join and leave,
lane arrows on multi-lane approaches, and ghost islands at priority junctions
(the main road widens with a right-turn lane each way, which the simulation
uses). Stage 5 added road footprints to the GeoJSON export: a polygon per
carriageway, shoulder, strip, reserve, gore and merge, fitting together
without overlaps. Phase 5 is complete (see PHASE5_PLAN.md).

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
- ~~Roundabouts don't join every road that runs through them (#22); no
  standalone or bridge-level roundabout (#25)~~: fixed. A road through a
  roundabout becomes two arms; the **R’bout** tool places a roundabout with no
  roads, on the ground or **overhead** (on a bridge over the road beneath, for
  grade-separated interchanges), and roads drawn onto the ring snap to it.
  The ring's road class can be chosen, and an overhead one can have a grass
  island or an open middle showing the road beneath.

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
and overtaking on single carriageways), shortest-time routing. Trips start and
end at the buildings in the tiles (`sim/engine/demand.ts`): each building is a
place sized by floor area, given to the road it fronts onto; shops, industrial
and commercial land, hospitals and the like take deliveries, and only vans and
lorries go there for work; through traffic joins and leaves only on motorways,
trunk roads, dual carriageways and one-way primary roads at the area's edge. Deterministic
for a seed. Safety rules are tested every step: no overlaps, no conflicting
movements at once, no entering on red, no speeding.

### Worker, rendering, overlay (`sim/worker.ts`, `map/traffic/*`)
The engine runs off the main thread and streams 20 frames a second as one
binary buffer. All vehicles are drawn in one WebGL call. The congestion
overlay colours each direction of each road, and the view switches between
vehicles and density lines with zoom.

### Traffic health
30 simulated minutes on the same 9 real tiles (3 tiles across; the app
simulates up to 3.5 across when showing vehicles).

**When first measured in this review** the area locked up: vehicles entered
faster than the network let them leave (about 6 a second in, 2–4 out), so the
number on the road rose the whole time until it hit the 6,000 cap. Entry flow is
set per boundary road from its class and lane count, and the busiest junctions
(trunk-road merges where four lanes become two, a three-lane motorway narrowing
into a two-lane trunk road, and give-ways onto trunk roads) can't pass that much.
With demand fixed and routes chosen on normal speeds, nothing pushed back.

**Fixed** (see ARCHITECTURE, "Steady state"): routing now follows the time
links actually take, queues included; half the drivers already on the road
look again when that changes and switch to a clearly quicker way; and fewer
people set off on a trip that is badly delayed. Results:

| Density | Vehicles at end | Arrived | Removed as stuck | Trips put off | Mean speed | Stationary |
|---|---|---|---|---|---|---|
| Normal, before | 5,999 (cap 6,000) | 4,047 | 1,290 | – | 8.2 mph | 51 % |
| Normal, after | 1,705 | 6,255 | 185 | 5,299 | 21.6 mph | 18 % |
| Rush hour, before | 6,000 (cap) | 4,127 | 2,042 | – | 5.6 mph | 59 % |
| Rush hour, after | 3,390 | 7,291 | 685 | 15,619 | 14.8 mph | 31 % |

The number on the road now levels off: at normal density it holds at about
1,700–1,850 from the ninth minute; over 90 minutes of rush hour it swings
between about 3,000 and 3,500 with no upward trend. More trips finish than
before (+55 % at normal density) because the network is no longer clogged. The
trips put off show that this area's demand is above what its unsignalled real
junctions can carry; peak profiles and signals at big real junctions would let
more of it through.

**Trips from buildings (#30).** On the 2 × 2 test tiles (7,878 buildings, 701
taking deliveries; 1,519 road links with frontages) building trips settle just
as road-end trips do. Over two seeds and 20 simulated minutes at normal
density, 4–5 vehicles were removed as stuck with buildings against 8–12 with
road ends, at 21–23 mph against 22–24 mph. Building the engine takes about
twice as long (about 120 ms against 60 ms); stepping is unchanged. Drivers now
also wait at the line when the short stretch beyond a junction is held by a
vehicle about to stop at the next junction (a 6 m link between two staggered
junctions used to lock up).

### Known issues (traffic)
- ~~Gridlock on long runs over large areas~~: fixed (above).
- Vehicles at slip-road give-way lines on very short links can overlap the
  main lane visually. Low.
- ~~Roundabout entry joints: some vehicles turn right, then swing left round
  the ring (#33)~~: fixed.
- ~~Trips start and end at road ends, not at buildings (#30)~~: fixed. No
  peak / off-peak profile yet; the density setting stands in for it.
- Vehicles pull in to a building at the kerb and vanish; there are no drives
  or car parks in the tiles to turn into. Low (visual).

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

**Large designs (after Phase 5).** A second pass measured big designs with
heavy traffic: a grid of up to 1,128 designed roads and 576 junctions (signals,
roundabouts, ghost islands) with a motorway and slip roads, over a real town
at rush hour.

| Measured | Before | After |
|---|---|---|
| Work per edit, 190 roads (tapers, marking zones, map features) | ~20 ms | ~12 ms |
| Work per edit, 1,128 roads | ~125 ms | ~40 ms |
| Traffic network rebuild after an edit, 190 / 1,128 roads (worker) | 63 / 347 ms | 35 / 160 ms |
| Simulation, 480 vehicles over the town and 112 designed roads | 1.8 ms per simulated second (8× uses ~1.5 % of a core) | unchanged |
| Two simulated hours at rush hour | step time flat, memory flat at ~30 MB | unchanged |

What changed: searches for the roads near a junction or a road end used to
scan every road (junctions × roads); they now use a grid of the roads'
bounding boxes, built for the design's road list the second time it is
searched. Road ends look only at junctions in nearby grid cells. The
traffic network build skips lines whose bounding box is out of reach before
measuring distances, finds the road ends inside each roundabout from a grid,
and tests paths for crossings by runs of segments with their own boxes. Every
one of these gives exactly the same result: a fingerprint of the traffic
networks, marking zones, tapers, markings, footprints and a 150-second traffic
run (two grids and a real town) is identical before and after, and
`tests/designScale.test.ts` checks the index against a plain search and keeps
a 600-road design under generous time limits.

Also measured, needing no change: the map draws a big design as fast as a
small one (with the same real map behind it, frame times match; the cost
of a frame is the map itself, not the number of designed roads), edits are
sent to the map as differences, and with live traffic the main thread spends
under 1 % of its time in the app's own code (the vehicles are one instanced
draw; the status display is throttled). In this test environment's
software-rendered browser the frame rate is set by the renderer, so frame
rates there say little about a real GPU.

**Smooth traffic (after the large-design pass).** That last point hid the
real cost. Drawn inside the map, the vehicles made MapLibre redraw the whole
map, about 140 layers and 480–560 draw calls, on every display frame for as
long as traffic ran. That was 3–6 ms of script per frame here before any GPU
work, so on an ordinary laptop the app ran flat out just to move the cars.
Vehicles now have their own WebGL canvas over the map: moving them redraws
only the vehicles (one draw call), and the map redraws only when the view or
the roads change. A tiny invisible layer in the map passes the camera to the
vehicle canvas each time the map draws, so the two stay in step while panning
and zooming. Bridges still hide what passes beneath: the worker flags vehicles
under a deck from the traffic network's bridge stretches (`sim/network/decks.ts`,
a grid lookup per vehicle) and those, like vehicles in tunnels, aren't drawn.
Two other sources of redraws were cut:

- Signal heads: the junction geometry was rebuilt and the whole layer
  re-uploaded for every lamp change (5–18 times a second on a design with
  many signal junctions). Head positions are now worked out once per edit, only
  the changed heads are sent, lamps change at most 5 times a second, and changes
  off screen or below the zoom where heads show wait until the view reaches them.
- Density colours wait while the density lines are hidden (vehicles-only zooms).

| Measured (live traffic, view still, software renderer) | Before | After |
|---|---|---|
| Map redraws per second, real town, zoom 16 | every frame (~8/s, renderer-bound) | ~1 (density colour updates) |
| Same, 378-road design with 1,250 vehicles, zoom 16 / 17 | every frame | ~2 / ~0–2 |
| Display frame rate while traffic runs (same renderer, empty design) | ~7 fps | ~54 fps at zoom 16, 60 at 17 (only the occasional map redraw costs a frame) |

Note that the vehicles now draw above place and road names and the editing
handles, where they used to draw below them.

## 10. Risks

1. ~~No version control since Phase 1~~: done, pushed to a private GitHub
   repository.
2. ~~Traffic lock-up on long runs~~: fixed (section 6).
3. **Large core files.** `sim/engine/engine.ts` is 2,586 lines and
   `sim/events/manager.ts` 1,014. They are well commented and tested, but
   splitting the engine (junction entry, lane changing, signals, event hooks)
   would make further work safer.
4. **Free public services** (map tiles, imagery, search) with no guarantee.
   Acceptable for a design tool; worth a fallback before any public release.

## 11. Backlog

| # | Item | Status |
|---|---|---|
| 22 | Roundabouts join every road that runs through them | **done** |
| 23 | One-way direction flip; one-way dual-carriageway connectors | **done** |
| 24 | Upgrade real roads (class, lanes, dual) | **done** |
| 25 | Standalone roundabout tool; bridge-level roundabouts | **done** |
| 30 | Trips from buildings; through traffic only on long main roads | **done** |
| 31 | Emergency vehicles from real stations; air ambulance; police helicopter | **done** (Stages 9–13) |
| 33 | Roundabout entry joints (turn right, then swing left) | **done** |
| 44 | UK advance direction sign preview | idea only, not to start until asked |
| – | Region setting (e.g. Polish roads, driving on the right) | discussed, not started |

## 12. Recommended next steps

In order:

1. ~~Commit the work and push it to a private repository~~: done.
2. ~~Fix the traffic lock-up~~: done (section 6).
3. ~~**Roundabout fixes**~~: done (#33, #22, #25).
4. ~~**Real-road upgrades and one-way tools** (#24, #23)~~: done; players will
   reach for once they redesign real junctions.
5. ~~**Trips from buildings** (#30)~~: done; it makes demand more realistic and also
   helps with step 2.
6. **Split `engine.ts`** before the next large traffic feature.
7. Then the roadmap: Phase 5 lane-level rendering, Phase 6 interchanges, and
   the region setting if wanted.
