# RoadDesigner

Design custom roads, highways, motorways and junctions directly over real-world
geography – anywhere in the world – in the browser.

Phase 1: real-world street & satellite maps, location search, existing
OpenStreetMap roads drawn at their real width, seven road presets, editable
road properties, undo/redo, project save/load and GeoJSON export.

Phase 2: dot-to-dot and free drawing, an edit tool, fully
customisable junctions and roundabouts that join designed and real roads,
bridges and tunnels so crossings needn't be junctions, removal of designed and
real roads (whole, section or brush), and road names and numbers drawn exactly
like the real map's.

Phase 3: UK road types (motorway, primary and non-primary A
roads, B roads, country roads, slip roads, one-way link roads) each as a single or dual
carriageway, dual carriageways drawn as two one-way carriageways, UK
road-number plates in the correct sign colours, roads that taper and blend
where one class runs into another, and class-correct zoom visibility.

Phase 4: **live traffic**. Cars, vans, buses and lorries drive
the real and designed roads around the view – keeping left, in lane, giving
way, queueing at signals and circulating roundabouts – so you can see how a
design copes. Traffic is an optional overlay: it never edits the design. See [docs/ROADMAP.md](docs/ROADMAP.md) for what
comes next ([docs/PHASE5_PLAN.md](docs/PHASE5_PLAN.md): lane-level rendering, in progress) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how it works; [docs/SYSTEMS_OVERVIEW.md](docs/SYSTEMS_OVERVIEW.md) reviews every system after Phase 4.

## Play it now (ready-built copy)

The `dist` folder holds a ready-built copy. It must be served from a local
address (opening `index.html` directly won't work, because the traffic
simulation runs in a web worker):

- **Windows:** double-click `play.bat`
- **Mac / Linux:** run `./play.sh`

Both open http://localhost:8080 and need Python 3 or Node.js installed. An
internet connection is needed for the live map data.

## Run it from source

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
| Draw a road | **Draw** (D). Pick a road type, **Single / Dual carriageway** and a mode in the right panel. **Dot to dot**: click points (corners are smoothed), double-click or Enter finishes, right-click or Backspace removes the last point (with no points placed, right-click deselects the road just finished), Esc cancels. **Free draw**: drag the road out. Ends snap to roads and junctions (green ring) and join them. **Ending on a dual carriageway**: end *between* the carriageways to join both (a junction with a gap in the central reserve, or where a dual road becomes single at its end); end *on one carriageway* to join just that one, left in / left out, for trumpet interchanges and one-sided junctions |
| Crossings | While drawing, choose what happens where the new road crosses others: bridge over, tunnel under, make junctions, or nothing |
| Select / properties | **Select** (V), click a road or junction (right-click or Esc deselects). Clicking a **real road** outlines it and shows its name, number and class, with **Upgrade this road** (it becomes a designed road in its place, with the same line, so you can change its class, lanes or make it a dual carriageway; undo puts the real road back) and **Remove**. Roads: number (with **Auto** for a locally plausible number), number plate (motorway / primary / non-primary, as the number allows), name, type, single or dual carriageway, map class, one-way (with **Reverse direction**), slip road, lanes, widths, central reserve, speed, bridges & tunnels |
| Edit geometry | **Edit** (E): changes apply when you release the mouse. Drag white handles to move points, drag blue midpoints to add one, right-click / double-click a point to delete it, drag the selected road to move it, drag a junction to move it |
| Junctions | **Junction** (J), click where roads cross or meet (designed or real). In the panel: priority / signals / roundabout / mini, roundabout and island radius (the roads run straight into the ring, with no flares), markings, which roads join, **Make bridge**. Priority and signal junctions join plainly, like the base map. **Turns** (priority and signals): every movement from each road is listed as left / ahead / right with the road it goes into; click one to prohibit it ("No right turn") and live traffic re-routes round it (a warning shows if every exit from a road is banned). **Traffic lights** (signals): UK three-lamp signal heads are drawn at each stop line (and on the central reserve of dual carriageways) from zoom 16; choose **Opposite together** or **One at a time** stages, the green time of each road (5–90 s), the all-red between stages (0–8 s), and see the cycle length; **Reset timings** goes back to 18 s greens. With live traffic on, the heads light red / amber / green as the simulation changes them. Turns and timings are saved with the project |
| Roundabout tool | **R’bout** (O): click to place a roundabout on its own, with no roads yet, choosing its size, island and **Ground** or **Overhead**. On the ground it joins every road it is placed on (a road that runs through becomes two arms). Overhead, it sits at bridge level over a road (for example a motorway) without joining it; draw roads onto the ring afterwards (ends snap to it) to make the slips. The **Overhead** box in a roundabout's junction panel switches it either way. **Road class of the ring** sets its colour (or follows the roads joining it), and an overhead roundabout can have a **grass island** or an open middle where the road beneath shows through; both can be changed later in the junction panel |
| Bridges / tunnels | **Bridge** (B), click a designed road at a crossing (Shift-click for a tunnel); spans are editable in the road's panel |
| Remove roads | **Remove** (X): **Whole road**, **Section** (click start and end – follows real roads across their OSM ways) or **Brush** (drag; `[` `]` or the panel set the size). Works on designed and real roads (**Whole road** on a real road removes the road clicked, not other roads the map data happens to group with it); real roads can be restored from the project overview |
| Undo / redo | Toolbar buttons, Ctrl+Z / Ctrl+Shift+Z (Ctrl+Y) |
| Save / load | **Save** (Ctrl+S) stores the project in this browser; **Load** lists saved projects and can open a project file. The download button saves a project file (`.roaddesigner.json`) |
| Export | **GeoJSON** exports designed roads (centrelines + properties), junctions and their paved areas, removed real-road sections, and each designed road's footprint: one polygon per carriageway, hard shoulder, strip, central reserve, gore and merge, which fit together without overlapping (WGS84) |
| Live traffic | **Live traffic** button, top left of the map (T). Pause / resume (P), simulation speed ½× – 8×, traffic density from very light to rush hour. The simulation covers the view plus a margin and follows when you pan; editing roads updates it without restarting. Trips start and end at the buildings on the map: cars pull out of and into houses, shops and workplaces along the road, vans and lorries only load at shops, industrial and commercial sites, and through traffic joins and leaves only on motorways, trunk roads and dual carriageways at the edge of the area (with no buildings in the tiles, trips run between road ends as before). Drivers route round queues (re-planning on the way when a clearly quicker route opens up), and fewer set off into a jam, so traffic settles to a steady level instead of locking up. Vehicles appear from about zoom 15.5; they pass under bridges (hidden beneath the deck) and out of sight in tunnels. Vehicles are drawn on their own layer over the map, so even heavy traffic doesn't make the map redraw: it stays smooth however many roads you've built |
| Traffic events | In the Live traffic panel, **Events**: pick a type and a clear-up time (short / realistic / long), **Place … on the map**, then click a road (Esc cancels). Each event is listed with what is happening, how long it has run and roughly when it clears; pause or remove each one. Events affect the traffic only, never the design, and aren't saved with the project. **Breakdown**: onto the hard shoulder of a motorway or the verge of a single carriageway (traffic slows past), or in the nearside lane (traffic merges past); recovery arrives after 20–45 min and clears it ~10 min later. **Collision** (minor or serious): a minor shunt blocks the lane under the click until the vehicles are moved aside (traffic officers attend on motorways); a serious one stops every lane; police, ambulance and fire crews drive there on blue lights (from the nearest police station, hospital and fire station on the map, or from beyond the area) as traffic makes way — an emergency corridor on motorways and dual carriageways, pulling over on single carriageways — the police close the road when they arrive (traffic is sent another way, trapped traffic waits), an air ambulance may land beyond the scene (Maybe / Yes / No), trapped traffic is let past after about half an hour and the road reopens after 1–2 hours. **Roadworks**: choose 1 lane, 2 lanes or road closed, a length (100 m–1 km) and how long they last (1 hour to 2 days of simulated time, or until removed). Lanes are coned off with a taper and a lower limit (50 mph on 60–70 mph roads, 40 or 30 mph elsewhere) and drivers merge out before the cones; on a single carriageway one lane is left for both directions under vehicle-actuated temporary lights or with the works side giving way to oncoming traffic; a closure diverts traffic. **Closure**: closes the stretch of road under the click between its junctions, both ways (both carriageways of a dual carriageway) or one way, with barriers or a police car across the road; traffic is diverted, and it reopens after 1 hour to 2 days of simulated time or when removed. Closed roads show charcoal (**Closed**) on the density overlay. **999 call**: **Medical** (an ambulance comes on blue lights, treats the patient by the road and takes them to hospital; optionally an air ambulance lands on open ground nearby, clear of buildings and roads), **Vehicle fire** (a vehicle catches fire and pulls over; a fire engine and police come, the lane beside it closes until the fire is out, then the burnt-out wreck is recovered) or **Police stop** (a patrol car pulls a vehicle over onto the hard shoulder or verge; both drive on afterwards). **Police pursuit**: a car flees from a patrol car (a second joins later) and weaves through traffic, overtaking on single carriageways only when the oncoming lane is clear; choose how it ends (any, crash, suspect caught, suspect escapes), the risk of the suspect losing control and whether a police helicopter tracks it. A crash closes the road until ambulance, fire, police and recovery have been and the lanes reopen one at a time; a caught suspect is stopped with a stinger once a patrol car is right behind it and is arrested only when police are with it (stopping at a junction is not a capture); an escaped one gets away and the police give up. **Scenario**: click a start (A) and a destination (B), choose the vehicles (mixed, cars, vans, lorries or buses), how many (10–100 or non-stop) and how often; they drive the quickest route from A to B (shown as a dashed violet line, the vehicles outlined in violet) and the row shows how many arrived and the average, best and worst journey time against free-flow. **Random incidents** (On / Off at the top of Events): breakdowns, collisions, roadworks, 999 calls and pursuits also happen on their own, rarely, sometimes or often (on the simulation clock), on busy roads in the middle of the simulated area; they are listed as **Random** and leave the list once they have cleared. Placing events by hand works as before. If an event ever fails, only that event stops and its row shows the error; the traffic carries on |
| Map style | Layers button → *Designed roads*: **Like real roads** (indistinguishable from the map) or **Design colours** |
| Lane markings | Zoom in past about 17 to see UK road markings, true to scale. Real roads get them from their class (the map data has no lane counts): edge lines on main roads, a centre line on two-way roads, and lane lines on motorway (three lanes) and dual A-road (two lanes) carriageways. Designed roads get them from their own lanes: solid edge lines, lane lines (short dashes up to 40 mph, longer above), a centre line on two-way roads that turns into a warning line on the approach to junctions and roundabouts, and edge lines broken across side roads and where slip roads join. Lines stop at give-way and stop lines, follow tapers, run over bridges and leave tunnels out. Service roads have none, and narrow minor roads no centre line. Layers button → **Lane markings** turns them off |
| Shoulders & reserves | At the same zoom, designed roads are drawn the way they are built: hard shoulders and hard strips shaded beside the edge lines (slip roads have their hard shoulder on the nearside), and a dual carriageway's central reserve between the carriageways (grass when 2.5 m or wider, paved when narrower, or as chosen under **Reserve surface** in the road's properties) with a safety barrier on motorways and roads over 40 mph. The reserve opens where a road crosses at a junction and narrows away where a dual becomes single; bridges carry the shoulders and a paved reserve. Layers button → **Shoulders & reserves** turns them off |
| Lane changes | In a road's properties, **Lane changes** → **Add lane change**: a lane **added** or **ends**, on the **nearside** (by the verge) or **offside** (by the centre line or reserve), for one direction (one carriageway of a dual road), starting **at** a distance along the road **over** a taper length. The road widens or narrows smoothly over the taper; the lane that ends or begins is marked off with the wide lane-drop line; shoulders and the reserve follow; and the traffic simulation uses each stretch's lanes. A road that runs into one with fewer lanes (a three-lane motorway into a two-lane dual) ends its nearside lanes one at a time along a longer taper |
| Joining roads | A road that ends on another without a junction (a slip road merging into a carriageway, designed or real) is drawn beneath the road it joins, so it stops at that road's edge instead of reaching into the middle of it. In the traffic simulation any road that runs into a dual carriageway at a shallow angle (an A road joining a motorway, not only a slip road) merges into lane 1 at speed |
| Merge markings | Where a slip road joins or leaves a road, the wedge between them is paved and filled with chevrons pointing the way traffic goes (diag. 1042); a two-way road joining the same way gets diagonal hatching (diag. 1040) |
| Lane arrows | On approaches to a junction with more than one lane: left / ahead / right arrows in each lane, painted for the movements that lane can make (prohibited turns are left out) |
| Ghost islands | Select a priority junction on a single two-way road and tick **Ghost island**: the main road widens with a right-turn lane for each direction that can turn right (hatched where it can't), warning lines round the island and a turn arrow. Traffic turning right waits in the turn lane while traffic going straight on passes |

The current view is kept in the URL (`#zoom/lat/lon`), so locations can be bookmarked.

## Real-world road widths

Every road – OSM or custom – is drawn at its real width in metres and stays
correct at every zoom level (and latitude). When zoomed out, roads keep a
minimum on-screen width so the network stays legible. OSM road widths come
from the road class (`core/osmRoadClasses.ts`); custom road widths come from
`lanes × lane width + shoulders + central reserve`, or a manual width. A dual
carriageway is drawn as two one-way carriageways either side of the central
reserve, as OpenStreetMap maps real ones.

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
