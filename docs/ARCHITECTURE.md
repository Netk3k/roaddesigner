# RoadDesigner – Architecture

RoadDesigner is a browser-based tool for designing custom road networks over
real-world geography, viewed as a 2D map in desktop browsers. A 3D view is
not planned.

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
    types.ts            Road, Junction, OsmRoadEdit, DesignDocument, Project
    network/            Road operations (split, move, structures, crossings),
                        junction geometry (fillets, roundabouts, markings),
                        real-road edits, routing along roads, road numbering,
                        UK number plates (plates.ts), class tapers (roadBlend.ts)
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
    layers/network.ts   The road stack: real + designed roads, junctions, by level
    layers/overlay.ts   Editing overlay (handles, drafts, previews, brush)
    networkData.ts      Document → GeoJSON for roads, labels and junctions
    osm.ts              Real-road access: hit tests, whole-way fetch from tiles,
                        label tracking, routing between clicks, local road numbers
    designOps.ts        Edits that need the live map, each one undo step
    tools/              Select, Draw, Edit, Remove, Junction, Bridge
  services/geocoding.ts Nominatim search + coordinate parsing
  ui/                   React components: toolbars, properties panel, dialogs
```

### Separation of custom and OSM data

OSM roads come only from the vector tile source `openmaptiles`. Designed roads
live in the application document and are rendered from their own GeoJSON
sources (`rd-network`, `rd-junctions`, `rd-labels`). Real roads are never
changed at source: removing (part of) one stores an `OsmRoadEdit` – the way's
id, attributes, original geometry and what remains. The tile way is hidden by
id and the remainder is drawn from the document with identical styling.
Name/number labels in the tiles are merged across several OSM ways, so the
label lines touching an edited road are found, hidden and redrawn without the
removed stretches (`osm.ts → editedLabels`).

### One road stack, by level

Real and designed roads share one set of layers per level – tunnel, ground,
bridge – each with casing → junction surfaces → fill → central reserve. A
designed road therefore joins a real road seamlessly, bridges cover everything
below them, and the higher road class is drawn on top at crossings exactly as
in the base map. Labels, shields and one-way arrows for designed roads are
clones of the base map's own layers pointed at the design sources, so they are
indistinguishable from real ones.

### Carriageways, plates and tapers

A dual carriageway is one road in the document (`dual: true`) and two drawn
lines: `networkData.carriageways` offsets the centreline by
`(reserve + carriageway width) / 2` each side; the left line runs with the
drawing direction and the right one against it (UK traffic keeps left), both
one-way, so arrows, labels and widths match OSM's own dual carriageways.

Road-number plates follow UK sign rules (`core/network/plates.ts`): M and
A(M) numbers are motorway plates, A numbers primary or non-primary, B numbers
non-primary. Plate images are drawn on a canvas at runtime
(`map/plateImages.ts`) and supplied through MapLibre's missing-image resolver;
the base map's shield layer and its designed-road clone both use them.

Where a road's end continues into exactly one other road of a different class
or cross-section, `core/network/roadBlend.ts` gives the larger road a taper:
along it the carriageway offset, width and colour are interpolated (smoothstep)
towards the other road. The taper is drawn as short overlapping steps on
butt-capped layers (`rd-taper-*`) with per-feature blended fill and casing
colours.

### Zoom levels

Designed roads are filtered by the same minimum zoom per class as the base
map (`osmRoadClasses.minZoom`). Below zoom 14 the vector tiles carry merged,
simplified copies of real roads with different ids, so a real-road removal is
re-applied per tile zoom (`osm.ts → zoomedEdits`): the matching low-zoom
features are hidden at that data zoom and their remainders redrawn.

### Lane markings (Phase 5)

`core/network/laneMarkings.ts` builds each designed road's UK markings as
geometry in the road's local metres: every line is the centreline offset by a
distance that follows the cross-section at that point (`profileAt`, so lines
converge through tapers), and dashes are cut in metres from `MARKING_SPEC`
(lane lines, centre and warning lines, edge lines, broken edges). Dual
carriageways get a wider nearside strip (the hard shoulder) and a narrow one
by the reserve. `markingZones` (memoised per document) says where each road's
lines change: from each junction's arms, stop lines (`stopLineDistance`) and
roundabout radius, nothing inside the junction and warning lines on the
approach; on the major road, edges broken across each side road's mouth on its
side, and beside the reserve where roads cross; and, for a road ending on
another with no junction, its lines stop where it runs onto it and the other
road's edge is broken there. `networkData.markingFeatures` groups each road's
lines into one multi-line per level and width (cached per road, tapers and
zones) for the `rd-markings` source, drawn by `rd-markings-ground` (under the
roundabout rings) and `rd-markings-bridge`, true to scale from zoom 16.5.
Tunnels have none. Line colour is white, or grey on roads drawn near-white.

`crossSection` (same file) is the one description of a road's cross-section
that markings and bands share: carriageways, lanes, and the paved strips
beside them (on dual carriageways and one-way roads a hard shoulder or wider
strip on the nearside and a narrow strip on the offside; on two-way roads the
same each side), all scaled through tapers.

### Carriageway bands (Phase 5)

`core/network/roadBands.ts` turns the cross-section into true-scale polygons
(`ribbon`: the centreline offset to two signed distances that may vary along
it, joined into a ring): hard shoulders and hard strips (`BAND_SPEC.shoulderFrom`
decides which), the central reserve between the carriageways' inner edges
(it narrows to nothing through a dual-to-single taper), a barrier line down
the reserve (motorways and roads over 40 mph, trimmed where the reserve is
under 1 m). (Grass verges outside the carriageway were drawn at first and
removed after the playtest: they read as an outline round every road.) It
reuses `markingZones`: shoulders stop inside junctions and where the road runs
onto another, and are cut across side roads' mouths; the reserve and barrier
open where a road crosses. Tunnels have no bands; bridges keep the
carriageway bands and a paved reserve. The reserve surface is
`RoadProperties.reserveSurface` (optional; unset means grass from 2.5 m).

`networkData.bandFeatures` groups each road's bands into one multi-polygon per
level, band and surface plus its barrier lines (cached per road, tapers and
zones) for the `rd-bands` source. Layers: `rd-bands-{level}-under` (the
reserve, below every road casing at that level) and `-barrier`, and
`rd-bands-{level}-over` (shoulders and strips: a light dark tint over the road
surface, under the markings), from zoom 16.5 like the markings. Colours
change with the satellite basemap.

### Lane changes (Phase 5)

`core/network/laneLayout.ts` gives each direction of a road its lanes along
it: `baseLanes` (where its traffic starts), then each `Road.laneChanges` entry
(`{ at, dir, delta, side, taper }`; a forward change's taper runs from `at`
onwards, a backward one's back from `at`, as that traffic meets it) as a
`LaneZone` with a smoothstep count over the taper (`at(s)`, fractional) and a
whole count that switches half-way (`whole(s)`, for the simulation). A road
that tapers into one with fewer lanes per direction (`EndLink.lanes`, from
`roadBlend.linkOf`) gets implicit nearside drops spread over the taper, and
`taperLength` makes such tapers long enough (110 m per lane fast, 55 m slow).
`ownCarriageways` turns the counts into each carriageway's offset and width
(it widens outwards, keeping its inner edge), which `profileAt` blends into
the next road at the ends. Drawing densifies the zones and steps the widths
(`chunkByProfile`, butt-capped taper layers); `crossSection` keeps the lane
lines a fixed distance from the unchanging side, so they run straight on, and
draws the changing boundary as `laneDrop` (diag. 1005.1) over the taper plus a
lead-in. The simulation (`sim/network/build.ts`, `designSections`) cuts a
designed road at the middle of each zone into sections with their own
`lanesPerDir` / `lanesBack` and carriageway offsets, and `sidedMapping` joins
the lanes across each cut (a nearside change shifts the lane numbers; a gain
also opens from the lane beside it).

### Joins drawn beneath

`markingZones` also returns `under`: the end of a road that runs onto another
road without a junction (a slip road merging), from where it first reaches
the other road's surface. `networkData.carriageways` cuts those stretches off
as `under` features, drawn by `rd-under-fill` (butt caps), which sits below
the real and designed road fills, so the joining road stops at the other
road's edge. The other road may be a designed road or a real one: for a real
road, the snap keeps the real road's line and half-width with the designed
road (`Road.joins`, saved in the project, swapped by reverse and dropped from
pieces that lose that end).

### Junction and merge markings (Phase 5)

`markingZones` also returns `gores` and `arrows`. A gore (`goreBetween`, in
`mergeZones`) is two chains of points along the joining road's edge and the
other road's edge, from the tip where they touch to where they are
`MARKING_SPEC.gore.maxGap` apart; `goreMarkings` draws its boundary lines and
chevrons (one-way joining road; apex the way traffic goes) or hatching.
`networkData` adds each gore as a paved Polygon (`gore: 1`, `rd-gore-fill`,
in the main road's colour) and its nose as a line (`goreNose: 1`,
`rd-gore-nose`). An arrow site is a junction approach (an inbound arm, its
distance to the stop line, which of left / ahead / right are possible and
not banned); `laneMoves` gives each lane its arrows by the simulation's lane
rule and `arrowRings` builds them as filled shapes (`MarkingLine.area`),
drawn by `rd-marking-areas-{level}`.

Ghost islands are a junction option (`Junction.ghostIsland`).
`junctionGeometry.ghostRoadId` picks the road that widens (the top-class
two-way single road running through a priority junction), and
`roadBlend.roadTapers` adds a `Ghost` (`at`, `mouth`, `turn`, `taper`,
`fwd`, `back`) to its tapers. `laneLayout.ghostWidth` widens the carriageway
by a lane over the island (both ways move out by half a lane),
`laneZoneSpans` includes it so it is drawn in fine steps, `crossSection`
shifts each half out, and `roadMarkings` draws the warning lines round the
island, the hatching where no turn lane opens and the right-turn arrows, and
leaves the centre line out across it. In the simulation `designSections`
cuts the road at the middle of each taper, where each turn lane opens and at
the junction; the turn-lane section has one more lane that way, flagged
`pocketF` / `pocketB` and set as `SimLink.pocket`, and `laneMapping` lets
only right turns leave from a pocket link's offside lane.

### Export footprints (Phase 5)

`roadBands.ts` builds bands and footprints from one helper (`ribbonKit`: the
cross-section, structure pieces, and a ribbon between two offsets along a
stretch). `roadFootprints` returns the running carriageways, shoulders and
strips, reserve, gores and `merge` pieces (a road's whole width where it runs
onto another), in the road's local metres; it leaves out the stretches inside
junctions (`zones.stop`) and keeps tunnels. `geojsonExport` projects them to
lon/lat, orients rings anticlockwise, and cuts merge and gore pieces back
where they cover another footprint (`polygon-clipping`, bounding boxes first).

### Real-road lane markings

`map/layers/osmMarkings.ts` adds style layers on the vector tiles, one per
line position (left and right edge, centre fast / slow, lane 1 and 2) and
level, between the real road fills and the designed road fills. Positions
come from `osmMarkingPositions(class, two / one / ramp)`, the typical UK
layout of each class (the lanes the simulation assumes), and are drawn with a
metric `line-offset` (sign flipped for ways drawn against their traffic) and
dashes in line widths. They share the hidden-way filters of the other tile
road layers and the lane-markings toggle, and fade with the real roads'
opacity.

### Junctions

A junction is a point plus settings. Its arms are found from the designed
roads passing within a small tolerance plus real-road arms captured when the
junction is made. Priority and signal junctions join plainly, like the
base map: the roads overlap, with every casing drawn beneath every road fill.
Roundabouts get a circulatory carriageway drawn over the approaching roads and
an island; the arms run straight into the ring (entry/exit flares were removed
because their fillets glitched where arms meet at awkward angles). Arms can be
excluded. A road that runs through a roundabout counts as two arms, and the
graph builder cuts it at the ring; road junctions inside the ring (a real
junction it was placed over) are merged into it, the road between them
dropped, and the ring's nodes are laid out in their true clockwise order so
ring links never overlap. On the ring, a vehicle queued just short of an
entry keeps its priority over joining traffic. A roundabout with `overhead: true`
(`isOverhead`) sits on a bridge: only roads that end at its ring are arms, the
road beneath is neither cut nor joined, the ring links are raised to level 1
for the traffic, and the map draws it with the bridge-level junction layers.
The **R’bout** tool (`roundaboutTool.ts`, `designOps.placeRoundabout`) places
one with no roads; road ends drawn within the ring's radius snap to it
(`MapController.snap`). `ringClass` sets the ring's class (colour and casing; otherwise
its busiest arm's) and `island: 'open'` leaves the middle open: the ring is
drawn as a band with a hole, with the island's kerb but no grass, so the road
beneath an overhead roundabout shows through.

A real road can be **upgraded** (`designOps.upgradeOsmRoad`): its OSM way is
fetched, the line under the click becomes a designed road with the same course
and `upgradedFrom` set, and that stretch of the real road is removed in the same
undo step; the graph builder joins the side roads that met the real road at its
vertices. Where a dual carriageway ends, both carriageways join the road that
carries on (the no-crossing-the-reserve rule only applies where the same dual
road continues through the node).

Arms know whether traffic can enter (`inbound`) and leave (`outbound`) by them
(a one-way road only one of the two). A junction may carry `bannedTurns`
(`fromArm>toArm` keys) and, for signals, `signals` timings (`phasing`
'opposite' or 'each', per-arm green seconds, all-red seconds; absent means the
defaults). The traffic graph builder maps each link into and out of a designed
junction node to the arm pointing the same way (`armAlong`) and leaves out
the connector paths of banned movements, so routing goes round them. Signal
phases group opposite approaches (or one approach per phase); a phase's green
is the longest set for the arms in it, and the engine runs green, 3 s amber,
then all-red per phase, with the default (18 s, 2 s) cycle reproduced exactly.
`map/layers/signalHeads.ts` draws a UK signal head (canvas-made icons) at each
stop line from `JunctionShapes.signals`; each approach link carries its head's
key (`signalHead`), the worker posts the lamps when any change and the head
shows the lit lamp (unlit when traffic is off). `core/network/junctionTurns.ts`
names turns (traffic keeps left) and the stages the panel shows.

### Bridges and tunnels

`Road.structures` holds bridge/tunnel spans as distances along the centreline.
Rendering splits the road into ground / bridge / tunnel pieces. Crossing
detection (`roadOps.findCrossings`) sizes spans from the crossing angle and the
other road's width.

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

### Redrawing large designs

Roads, junctions and edits are immutable objects (an edit replaces the road it changes), so the drawing code
caches by object: a road's centreline by its control points (`roadGeometry`), its drawn lines by the road and
its tapers (`networkData.ts`), its label by the road, each junction's shapes by the junction and the roads
within 60 m of it (`junctionShapesLngLat`, with `roadsNear` as a bounding-box filter that `junctionArms` also
uses), and the tapers of the whole design by the road and junction lists. Taper ends are found through a grid
of road ends rather than by comparing every pair. The map sources are written by difference (`diffSource.ts`):
unchanged features are the same objects, so only those added or removed are sent with `updateData`, and MapLibre
redraws only the tiles they touch. The selected road is highlighted from its own small source, so selecting a road
doesn't redraw the network. With 120 roads an edit went from about 55 ms of script to about 15 ms, and adding a
road from 32 ms (growing with every road) to about 1 ms. Searches for crossings (`crossingTargets`) only look at
designed roads whose bounding box reaches the line in question (`roadsInBox`); the Junction tool, which looks for a
crossing under the cursor on every mouse move, only considers the roads and map data within 30 px of it — with 120
roads a mouse move there took about 8.5 s of script before and about 15 ms after. Every tool now spends 15 ms or less
on a mouse move with 120 roads.

For large designs (hundreds to over a thousand roads) `roadsInBox` keeps a grid of the roads' bounding boxes
(cells of 0.002°, about 220 m), built for a road list the second time that list is searched, so `junctionArms`,
`junctionShapesLngLat` and `mergeZones` look at a few cells instead of every road; results come back in the
list's order, so nothing downstream changes. `mergeZones` finds the junctions near a road end from a grid too.
In the traffic network build (`sim/network/build.ts`), junction cuts and road ends skip lines whose bounding box
is out of reach before measuring a distance, the road ends inside each roundabout come from a grid (visited in
edge order, so the keys join exactly as before), and the crossing test between paths compares runs of four
segments by their boxes before testing segments. With 1,128 roads an edit's script went from about 125 ms to
about 40 ms and the network rebuild from about 350 ms to about 160 ms, with every result identical.

### Interaction tools

Each tool implements `MapTool` (`activate`, `deactivate`, `onClick`,
`onMouseDown/Move/Up`, `onDoubleClick`, `onContextMenu`, `onKeyDown`).
`MapController` routes map events to the active tool and gives it a
`ToolContext` (hit tests, snapping, overlay, pan lock), so tools never touch
MapLibre events directly.

### Undo / redo

Every edit replaces the immutable document (`{ roads, junctions, osmEdits }`)
and pushes the old one onto the history stack. Rapid edits of the same field
(typing a name, one drag) are coalesced into one undo step. Operations that need
data from the map first (e.g. fetching a whole real road) gather it, then
commit a single change.

### Live traffic (Phase 4)

Traffic is a separate, optional feature that only *reads* the design. See
[PHASE4_PLAN.md](PHASE4_PLAN.md) for the full plan.

| Part | Where | What it does |
|---|---|---|
| Road graph | `sim/network/` | Builds directed links (one per carriageway, with lanes), lane-to-lane connector paths through junctions, conflicts between paths, priority, signal phases and roundabout rings from the z14 vector tiles plus the design document |
| Engine | `sim/engine/` | Intelligent Driver Model car-following, junction entry (signals, give way, gap acceptance, zip merging), lane changes, demand from the buildings on the map (or between road ends) and shortest-time routing over destination trees. Deterministic for a seed; 10 steps per simulated second |
| Worker | `sim/worker.ts` | Runs the engine off the main thread: fetches tiles, rebuilds on design or area changes (carrying vehicles over), streams 20 frames per second as one transferable `Float32Array` (`sim/protocol.ts`) |
| Renderer | `map/traffic/vehicleLayer.ts` | A WebGL canvas of its own over the map: all vehicles in a single instanced draw call, shaped in the fragment shader, interpolated between frames; no DOM element or map feature per vehicle. A tiny invisible custom layer (`rd-traffic-vehicles`) hands it the map's camera each time the map draws; between map draws it animates on its own, so traffic never makes the map redraw |
| Density overlay | `sim/engine/density.ts`, `map/traffic/densityLayer.ts` | Congestion level 0–4 per link (speed ratio, occupancy, queues, smoothed); a MapLibre line layer per direction, coloured by feature state, fading out as the vehicles fade in |
| Controller | `map/traffic/TrafficController.ts` | Starts / stops the worker, sends settings and design changes, moves the simulated area with the view, publishes status to the store |
| Controls | `ui/TrafficPanel.tsx`, `traffic` slice of the store | On/off, pause, speed, density. Runtime-only state, never saved with a project |

**Simulation speed.** Every vehicle is decided on every step (10 a second),
so the per-vehicle path is kept free of allocation and pointer-chasing:
per-link and per-movement constants the engine reads every step (speed,
lanes, slip-road flag, path length, how many movements merge) sit in typed
arrays; the leader, the merge gap and the junction-entry checks return
through fields instead of new objects and closures; each track keeps a count
of vehicles wanting to change lanes, so the "let someone in" check only
searches a neighbouring lane that has one (`checkWanting()` verifies the
counts in tests); and `poseInto` writes a vehicle's position into a shared
array, finding the segment by bisection over flat copies of the geometry.
The worker keeps each drawn vehicle's previous pose in one map updated in
place. All of it does the same arithmetic in the same order as before: a
fixed-seed fingerprint of the whole state (every vehicle's position, speed,
lane and route, every counter, the density levels and the events) on 9 real
z14 tiles in Birmingham is bit-for-bit unchanged, while 10 simulated minutes
take 26–34 % less time and building a frame ~40 % less.

**Traffic discipline.** The tiles don't mark roundabouts, so the graph
builder finds real ones by shape (a short clockwise loop of one-way links that
bends gently at every node and encloses a roundish island): traffic on the
circle has priority, joining traffic gives way, lanes follow on round and any
lane may leave. Slip roads give way to the road they join (even a class
below) and join into the lane on their own side whatever angle they meet it
at; designed slips, which are drawn to a dual carriageway's centreline, are
steered onto the nearside edge of their carriageway so they taper into lane 1.
So is any other designed road that runs into (or out of) a dual carriageway
at a shallow angle (under 35°), the way a slip does: all its lanes merge into
lane 1 rather than crossing the lanes beyond.
Joining traffic accelerates along the end of the slip, lines itself up behind
the traffic it is joining (closing up to about half its usual gap) and goes
when the driver who will end up behind it only needs to ease off gently;
whoever is nearer the merge point goes first, which is also who follows whom.
Drivers on the main road move out a lane for joining traffic when they can.

Traffic events (`src/sim/events/`) run in the worker in an `EventManager`. The
definitions are a separate store slice (`events`), not part of the design
document; the main thread sends the whole list whenever it changes and the
worker reports each event's status about once a second. Events are anchored to
a map position and found again on every rebuilt network (link ids change). They
act on traffic only through small engine hooks: *held vehicles* (stopped and
kept where they are, an ordinary obstruction in their lane that drivers behind
move out of; never taken out by the gridlock breaker, nor are the queues behind
them), and *speed zones* (lower speed over part of a link, optionally steering
passing vehicles sideways round the obstruction), and *closed links* (`closeLink`:
the router no longer uses the link, vehicles heading for it are rerouted unless
they are already committed to it, nothing spawns on it, and those trapped on it
wait). A held vehicle can be drawn skewed in its lane (a crash) or as an
emergency vehicle (`look`). *Lane closures* (`closeLane`, roadworks): part of a lane is
coned off; drivers leave it before the start (moving a lane at a time towards the nearest
open lane when several are closed) and don't move back into it until past the end. A *soft*
closure is a stop line (temporary lights at red): drivers who can still stop wait behind it,
nobody changes lane for it. Cones, works vehicles, portable lights and barriers are scene
props drawn by the vehicle layer (kinds 7–10). A closed link shows as density level 5
(**Closed**) on the overlay. *Emergency vehicles* (`dispatch`): a police car, ambulance or
fire engine put on the road as traffic with a destination on the event's link, on blue lights
(`siren`). Their route ignores closures, they take junctions unless someone is already in the
way, and the traffic up to 220 m ahead makes way: on a road with several lanes a corridor (the
offside lane moves right, every other lane left; until the vehicle reaches the offside lane, either
side of its own lane), on a single carriageway drivers slow and pull left and oncoming traffic slows
by the centre line; vehicles making way are passed side by side (the track's order is not forced
there), and the blue-light vehicle keeps to about 20 mph above them. Each event's crews are
`Responder`s in the manager: they set off from the nearest hospital / fire station / police
station within ~8 min (stations come from the tiles' `poi` layer, `decodeTile` reads roads and
stations in one pass; a station joins whichever direction of its road reaches the incident
soonest, from a reverse search of blue-light times `emergencyTimesTo`) or enter at the area edge
timed like a crew from further away, leave the traffic when they get there and move into their
parking spot on scene (along the edge of the road past the wreckage), then rejoin it to go back
to their station, to hospital or out of the area. An event's stages follow the real arrivals.
An air ambulance is drawn only (kind 11, a helicopter: rotor, shadow by height). *Pursuits*: the engine has
a fleeing driver (`setFlee`: brisker driving parameters, a higher desired speed, its own lane choice
`fleeLaneChange` / `fleeMove` that only moves into gaps both neighbours can stop for, and `tryOvertake` on
single carriageways, which checks the whole oncoming lane, side roads and slips with `oncomingRoom` before
pulling out and aborts if that stops holding; vehicles it is passing are marked `out` and ignored as leaders)
and chasing patrol cars (`setChase`, `follow`, which re-route to it every half second). Each risky manoeuvre
counts up `risky`, which the pursuit rolls against its risk setting. The event modules are `crew.ts` (shared
helpers, `Responder`, `Helicopter`, `EventRun`), `collision.ts` (also the aftermath of a pursuit crash, with the
wreck and patrol cars handed over) and `pursuit.ts` (the chase, the stinger and arrest, the escape and the
tracking police helicopter); `manager.ts` keeps the list of runs. Event vehicles that aren't
traffic (a car on the hard shoulder, a recovery truck) are "scene" vehicles the
manager moves itself and the worker appends to each frame. Each event keeps its
own clock in simulated seconds (paused with it, or with the traffic). Placing
an event is a mode in `MapController`: the next click goes to the traffic
controller instead of the active design tool. Markers are a GeoJSON layer.
`EventManager` runs every event call through `guard`: an exception stops only
that event (its status becomes `failed` with the message) and the worker wraps
each message and tick, so one failure never stops the traffic. Single-carriageway
overtakes use `passRun` (the stretch from the vehicle over straight, uncontrolled
or priority junctions while the road stays one lane each way and the oncoming lane
is clear) and `passAround` (who is ahead, behind and being passed, across junctions);
oncoming drivers and the driver behind an overtaker that has to pull back in are
told to stop short of it (`stopGap`), and a stranded overtaker comes to a stand
rather than creeping on. The traffic controller keeps live events inside the
simulated area (`area.ts`, `keepInside`) when the view is wider than the area can be.
*Scenarios* (`scenario.ts`) send vehicles on trips: `spotsAt` finds every carriageway and direction
under A and B, `engine.tripRoute` picks the quickest pair (free-flow time from link lengths and speeds),
`startTrip` places each vehicle at A with a trip id and the distance along the last link where it arrives,
and the engine reports arrivals and stuck removals through `takeTripEnds`. Trip vehicles carry frame flag 64
(violet outline). Journey times use `engine.time`; a rebuild re-binds carried vehicles with `setTrip`, and
removing the scenario hands them back to the traffic with `endTrip`.
*Random incidents* (`incidents.ts`): the worker's `IncidentGenerator` is ticked every step on the simulation
clock; when one is due (and fewer than the limit are running) it picks a kind and a spot (`incidentSpot`,
links weighted by length × class traffic, inside the inner part of the area, spaced from other events) and
posts an `incident` message. The traffic controller names the road and adds the event to the store with
`auto: true`; it removes auto events once they are done (after 20 s) or unplaced. The generator only proposes:
an incident is an ordinary event once it is in the list, so placed and random events share all their code.

Route choice avoids turning round: a destination whose route doubles back
within about 60 m (into a side road and straight out again, round a tiny block,
through a gap in the central reserve) is only used when no other will do, and
the router charges hairpin movements heavily. Joining a roundabout or a main
road, drivers judge the gap with the traffic's real pace into the shared lane
(slowing for the roundabout), and ignore traffic that still has to give way at
an earlier entry itself.

**Steady state: route choice and demand follow the queues.** Entry flow is set
per road end from its class and lanes, so on a large area it can be more than
the junctions inside can pass; with fixed demand the surplus would pile up until
the whole area locked. Two feedbacks stop that, as in real life:

* *Drivers follow the time roads take now.* The engine counts the vehicles on
  each link once a second and those leaving it, and every 30 s works out each
  link's time from them (Little's law: vehicles on it ÷ the rate they leave,
  with a two-minute memory; at least the speed-limit time, at most ten minutes
  more). `Router.setTimes` swaps those in for the normal-speed link times and
  throws away the cached trees. New trips route round queues, and when the times
  change half the drivers already on the road look again as they reach their
  next link, switching only to a way that saves at least 30 s and a fifth of
  what is left. Emergency routing (`routeAny`, `timesTo`) keeps normal speeds.
* *Fewer people set off into a jam.* A new trip's queueing delay is the time on
  its links beyond normal driving (speed-limit time plus 6 s a link for slowing
  and pulling away). A trip that would take r times as long as normal is made
  with chance r⁻³; the rest are counted as `deterred` (they go later or another
  way). Busy pinch points then carry what they can and the area holds a steady
  number of vehicles. `EngineOptions.respondToDelay: false` keeps demand fixed,
  which the junction tests use to load a junction at a set flow.

**Trips from buildings** (`sim/engine/demand.ts`). The tiles' building outlines
become places (`placePoints`): one per building over 15 m², weighted by floor
area (area ÷ 120 m², 0.4–8), flagged as taking deliveries when within 60 m of a
shop, café, pub, fuel station or hospital point or inside industrial,
commercial, retail, railway or hospital land use (`DecodedTile.goodsAreas`,
`goodsPoints`). `mainNetwork` finds the largest strongly connected set of links,
counting road ends as joined through the world outside, so a tree of roads is
still one piece; `joinedToMain` then marks, by real movements only, the links
you can drive from into it (somewhere to start) and get to from it (somewhere
to go). `assignPlaces` gives each place to the nearest link within 70 m that
can take frontages (not motorways, trunk roads, slips or roundabouts), split
half and half with the other direction of a two-way road, and records the
stretch along it the places front onto. The engine keeps the road ends' total
flow (it sets how much traffic the area has) but hands at least 35 % of it, and
all but the through traffic, to the places: through traffic enters and leaves
only at road ends on motorways, trunk roads, dual carriageways and one-way
primary roads. A car starts part way along its place's stretch in the nearside
lane, pulling out slowly, and leaves the road at a point along the stretch of
its destination (`arrivalSpot`; where that link is also a way out of the area,
a share by weight drives on out). Vans and lorries start and end only at
delivery places or as through traffic; a few delivery places are always kept
among the 48 destinations. With no buildings (`places` empty or absent) the
engine runs between road ends exactly as before, with the same random
sequence.

Junctions keep clear: a vehicle whose movement crosses others enters only with
room beyond (`exitHasRoom`), and the room a moving queue will make is not
counted where its head is about to stop at its own junction, so two short
links between staggered junctions don't fill with drivers each waiting on the
other.

Vehicles are drawn on their own WebGL canvas laid over the map (see the
renderer row above), so moving them never redraws the map. The graph builder
marks where each link runs over a bridge or through a tunnel (`SimLink.levels`,
sampled against the bridge/tunnel stretches of OSM roads and designed roads'
structure spans). From those stretches the worker builds a `DeckIndex`
(`sim/network/decks.ts`): every raised stretch of link or path, widened to its
carriageway edges plus 1.5 m, in a 40 m grid. Each frame it flags each vehicle
raised, in a tunnel, or covered (beneath a deck higher than its own level), and
the renderer leaves out tunnel and covered vehicles, so a bridge still hides
the traffic passing under it. The canvas draws above the whole map, labels
included. Zoomed
out past the sprites the worker sends statistics only and the map does not
repaint for traffic.
