# Phase 4 – Live traffic, traffic overlay and custom events

Phase 4 is built in stages. Each stage is finished, tested on its own
(unit tests + an end-to-end check against live map data) and must leave
every Phase 1–3 feature working before the next stage starts.

## How it fits the existing architecture

```
src/core      document model, geometry, road presets          (unchanged)
src/map       MapLibre adapter: road stack, tools, OSM access  (small hooks only)
src/state     Zustand store                                    (+ traffic & events slices)
src/sim       NEW – traffic simulation, framework-free TypeScript
  network/    road graph builder: OSM tile roads + designed roads → lanes & movements
  engine/     vehicles, car-following, junction control, routing, statistics
  events/     incidents, closures, emergency responses, pursuits, scenarios
  worker.ts   runs network building + engine off the main thread
src/map/traffic NEW – rendering only: vehicle WebGL layer, density overlay layer
src/ui/traffic  NEW – Traffic menu, controls, Events panel
```

Rules that keep the simulation separate from road editing:

* The simulation **reads** the design document and the map's vector tiles; it
  never writes to the document, the undo history or the project's road data.
* It runs in a **Web Worker**. The map talks to it with messages: "here is the
  area and the current design", "set density / speed / pause", "add event".
  The worker answers with packed vehicle positions and per-road statistics.
* Rendering is two MapLibre layers added above the road stack and below the
  labels: a custom WebGL layer for vehicles (one draw call, no DOM elements)
  and a GeoJSON line layer for the density overlay. Neither takes part in
  hit-testing, so drawing/editing tools behave exactly as before.
* When the design changes (a road drawn, edited, removed), the worker rebuilds
  the affected network and carries on; vehicles on roads that disappeared are
  removed, others keep driving.

### The road graph (shared by traffic, overlay and events)

* **Edges**: pieces of road between connection points, from
  - real roads in the z14 vector tiles (class, one-way, ramp, bridge/tunnel,
    layer), minus anything removed in the project (`osmEdits`), and
  - designed roads (centreline, lanes, lane width, one-way, dual, speed limit).
* **Nodes** where edges meet: shared OSM vertices on the same level, road ends
  snapped onto other roads, and designed junctions. Bridges/tunnels only
  connect at their ends, so a road passing over another doesn't join it.
* **Links**: each edge gives one directed link per direction of travel (two
  for a two-way road, one for a one-way road or each carriageway of a dual).
  Links sit on the carriageway actually drawn, keep-left, with **lanes**.
  Real roads have no lane data in the tiles, so lanes/speeds come from class
  defaults; designed roads use their own lanes and speed limit.
* **Movements**: allowed turns at each node (respecting one-way roads), each
  with a smooth connector path, so vehicles never cut across the verge.
  Designed roundabouts become a clockwise ring of links; real roundabouts are
  already one-way rings in OSM.

### Traffic engine

* Intelligent Driver Model car-following (safe gaps, smooth braking).
* Lane choice by upcoming turn, simple overtaking on multi-lane roads.
* Junction control: priority by road class (give way), traffic signals with
  phases, roundabout entry giving way to circulating traffic.
* Shortest-time routing over the graph; vehicles enter at the edge of the
  simulated area and at road ends, and leave at their destination.
* Routing follows measured link times (queues included), drivers on the way
  switch to a clearly quicker route, and fewer trips are made into a jam, so
  traffic settles to a steady state instead of locking up.
* Trips start and end at the buildings on the map (sized by floor area); vans
  and lorries only at shops, industrial and commercial sites; through traffic
  only on motorways, trunk roads and dual carriageways at the edge of the area.
* Vehicle types: car, van, bus, lorry (true-size, class-dependent mix).

### Visualisation levels

| Zoom | Automatic mode shows |
|---|---|
| Out (< 14) | Traffic density lines only |
| Medium (14 – 16) | Density lines + small vehicle markers |
| In (≥ 16) | Animated vehicle sprites |

Manual modes: density overlay only, individual vehicles only, off.

Density colour from simulated statistics per link (vehicles, capacity,
mean speed vs. limit, queue length, open lanes): green free flow · yellow
moderate · orange heavy · red severe · dark red stationary.

### How the events system plugs in

Events are a module *on top of* the engine, not changes to it. The engine
exposes a small set of hooks and every event type is built from them:

| Hook | Used by |
|---|---|
| **Lane blockage** (lane, from–to metres) – acts as a stationary obstacle: vehicles slow, queue and merge out of the lane | breakdowns, collisions, roadworks |
| **Link closure** – routing treats the link as unavailable; vehicles re-route | temporary closures, roadworks (full) |
| **Special vehicles** (police, ambulance, fire engine) with flashing lights and priority at junctions | emergency responses, pursuits |
| **Yield to emergency vehicles** – traffic ahead moves to the nearside lane and slows | emergency responses, pursuits |
| **Dynamic routing** – re-plan a vehicle's route to a moving target every few seconds | pursuits |
| **Scripted vehicles/flows** from A to B along the network | custom scenarios |

Event definitions (category, places, duration, vehicles) live in their own
store slice, separate from the road design data, and are sent to the worker
when started. The worker reports each event's status back for the sidebar.

### Events and the traffic simulation as built (inspected before Stage 7)

What the existing code gives the events system, and where each part of it goes:

- **Where traffic lives.** The simulation runs in a Web Worker (`src/sim/worker.ts`).
  The worker builds a road graph (`src/sim/network/build.ts`: links per carriageway
  with lanes, connector paths through junctions) and runs `TrafficEngine`
  (`src/sim/engine/engine.ts`) in fixed 0.1 s steps. The map only receives vehicle
  poses (one WebGL layer) and density colours. Nothing in the worker can edit the
  design, and events won't either.
- **Rebuilds.** Editing a road or panning makes the worker build a new graph and a
  new engine, carrying the vehicles over by position. Link ids change on every
  build, so an event can't hold on to a link id. **Events are anchored to a map
  position (lon/lat)**. After every build the worker re-finds the carriageway and
  lane under that position and puts the event's effects back. An event whose
  position leaves the simulated area waits (status "outside the traffic area")
  and resumes when it is covered again.
- **Definitions vs. state.** Event definitions (type, position, options, paused)
  are a separate store slice (`events`). They're not part of the design document,
  so they aren't undoable, aren't saved with a project and never touch map data.
  The main thread sends the whole list to the worker whenever it changes. The
  worker owns each event's running state (its clock and phase) in an
  `EventManager` (`src/sim/events/`) and reports a status for each event about
  once a second for the Events panel.
- **Engine hooks**, kept small and generic so that every event type is built
  from them:
  - *Held vehicles.* A vehicle can be held by an event. It stops where it is and
    stays (the stuck-vehicle watchdog never removes it), and it is an ordinary
    vehicle in its lane. So all the existing car-following, queueing and
    junction logic treats it as a real obstruction. Drivers behind it treat a
    held vehicle ahead in their lane as a lane they must leave (a mandatory lane
    change with the existing "let them in" cooperation), and don't move into a
    lane that is blocked ahead.
  - *Speed zones.* Per-link stretches with a lower speed (drivers slowing past
    an incident on the hard shoulder or verge, roadworks).
  - *Queue protection.* Vehicles queued behind an event's obstruction aren't
    taken out by the 90 s gridlock watchdog.
  - Later stages add link closure (routing cost = closed, vehicles re-route)
    and special vehicles (blue lights, priority, traffic yielding and
    corridors).
- **Scene vehicles.** Some event vehicles aren't part of the traffic: a car on
  the hard shoulder, a recovery truck parked on the verge. The event manager
  moves these itself and the worker appends them to each frame, so they're
  drawn by the same single vehicle layer (hazard lights flash, bridges hide
  them as usual).
- **Timelines** run on simulated time, so they speed up with the simulation
  speed and stop when traffic is paused. Each event can also be paused on its
  own: its clock stops and its obstruction stays.
- **Placing.** "Add" in the Events panel enters a placing mode. The next click on
  the map places the event and is not passed on to the active design tool. Esc
  cancels. Events show as markers on the map (a separate GeoJSON layer).

## Stages

**Part A – Live traffic**
1. Road graph builder (OSM + designed roads, junctions, roundabouts, edits) + debug view
2. Traffic engine (car-following, junctions, routing, spawning) – headless tests
3. Worker + vehicle WebGL layer (sprites, rotation, lane positions, zoom fade-in)
   - One instanced WebGL draw call for all vehicles; no DOM elements or map features per vehicle
   - Simulated area: visible view + 30 % margin, 1.5–3.5 z14 tiles across; re-centred after panning away
   - Below the sprite zoom the worker sends statistics only and the map does not repaint for traffic
4. Traffic controls (toggle, density, speed, pause) + area management + e2e
   - Live traffic panel (top left of the map): on/off (T), pause (P), speed ½×–8×, density slider
   - Editing roads or panning rebuilds the network and carries the traffic over (same lane, speed, colour)
   - Routing grows shortest-time trees back from destinations (≤ 48 per area, weighted by flow),
     so a dense 5×5-tile city area (21,600 links, ~3,500 vehicles) starts in about 0.5 s
     and steps in about 3.5 ms

**Part B – Traffic density overlay** (before emergency vehicles and events)
5. Per-link statistics + density colours on a line layer following the roads
   - Per link (one direction of one carriageway): speed against free-flow speed (own pace, limit, bends;
     stop-line slowing and pulling away ignored unless queueing), occupancy of length × lanes, queued share;
     smoothed over ~30 simulated seconds (`sim/engine/density.ts`)
   - Lines sent once per build, colours as feature state about once a second (changed links only)
   - Quiet minor roads stay uncoloured; congested ones show
6. Visualisation levels (automatic zoom switching / manual modes) + Traffic Visualisation menu
   - Below z16: Google-style coloured lines only, one per direction
     (green free-flowing, yellow moderate, orange heavy, red severe, dark red stationary)
   - z15.5–16.5: vehicle sprites fade in over the lines; z16+: vehicles (lines optional, faint)
   - Threshold adjustable in the menu; automatic switching can be turned off
   - Done: Traffic visualisation section in the Live traffic panel: density overlay on/off, automatic
     switching + "Vehicles from zoom" (14–18), faint lines under vehicles, or (switching off) Density only /
     Vehicles only / Both; colour quiet minor roads; colour legend. Remembered between visits.
     While only lines show, the simulated area may grow to 5 tiles across (vehicles: 3.5)

**Part C – Custom events** (one event type at a time, each tested)
7. Events framework: Events panel, placing/selecting on the map, lifecycle, sidebar status
   - Done: Events section in the Live traffic panel (type, clear-up time short / realistic / long, "Place … on the map",
     list with phase, time in / time to clear, lanes blocked, pause / resume and remove per event, remove cleared);
     placing mode (next click places, design tools see nothing, Esc cancels); numbered markers coloured by state;
     worker `EventManager` (`src/sim/events/`) re-anchoring events after every rebuild; engine hooks (held vehicles,
     speed zones with steering round, queues behind events spared by the gridlock breaker, drivers leave a blocked lane)
8. Vehicle breakdowns
   - A vehicle stops in its lane (or on the hard shoulder / verge where there is one); traffic merges past
   - Clear-up: recovery arrives ~20–45 min (motorway ~30 min), vehicle towed away ~10 min later
   - Done: the vehicle coming up to the spot breaks down (hazard lights flashing). Motorway: onto the hard shoulder,
     traffic slows to ~50 mph past it. Single carriageway: half onto the verge (traffic slows to 25 mph and moves out),
     or "In the lane": traffic edges past over the centre line at 10 mph. Roads with several lanes: blocks the nearside
     lane, traffic merges into the next lane. A recovery van (or heavy recovery truck for buses and lorries) arrives
     and parks in front with beacons, then both are cleared
9. Road traffic collisions
   - One or more lanes blocked; severity (minor / serious) sets lanes and timeline; emergency services dispatched
   - Clear-up: minor ~20–40 min (moved to the side, then cleared); serious ~60–120 min (as the pursuit crash)
   - Done: **Minor** – the vehicle coming up to the spot in the lane under the click stops dead and the one behind
     runs into it (both held, skewed in the lane, hazards on). On roads with several lanes traffic merges past; on
     motorways and trunk roads traffic officers attend (blue lights) after 8–14 min; the vehicles are then moved to
     the hard shoulder / verge (traffic slows past) and recovered. On a single carriageway the road is blocked for
     2–4 min, then traffic edges round over the centre line. 15–45 min in all.
     **Serious** – two or three vehicles across the carriageway and every lane stopped (both directions on a single
     carriageway: the next vehicle in each free lane stops too). Police arrive in 5–10 min and close the road: the
     router stops using it, vehicles heading for it are sent another way (engine `closeLink`), nothing starts on it,
     and traffic already past the last junction is trapped (spared by the gridlock breaker). Ambulance (+3–6 min,
     leaves ~25 min later) and fire engine (+4–8 min) park downstream in the closed lanes with blue lights. After
     ~20–30 min more, trapped traffic is let past the scene at 10 mph in a free lane (on a single carriageway round
     the wreckage); then recovery and clean-up (recovery lorry replaces the fire engine) and the road reopens.
     60–105 min in all at realistic timings. New drawn kinds police / ambulance / fire (`EmergencyKind`) with blue
     lights (`FLAG_BLUE`). Emergency vehicles currently arrive at the scene; driving them there from real stations
     (hospital / fire / police stations on the map, or the area edge) comes with Stage 12, plus an air ambulance
10. Roadworks
   - Lane closures with a taper and a lower speed limit, optional temporary signals on single carriageways
   - Duration set by the user (hours to days of simulated time) or until removed
   - Done: options **Closes** (1 lane / 2 lanes / road closed), **Length** (100 m–1 km, centred on the click and kept
     clear of the junctions at each end), **One-lane working** (temporary lights / give way) and **Lasts** (until removed,
     1 h, 4 h, 12 h, 2 days; the clock stops while paused). Lanes on the side of the click are coned off (taper in, a line
     of cones, taper out) with a works vehicle inside (an impact protection vehicle with an arrow board on fast roads);
     limit 50 mph on 60–70 mph roads, 40 / 30 mph elsewhere. New engine hook `closeLane` (drivers merge out before the
     taper and stay out; with several lanes closed they step across towards the open one). Single carriageway with one
     lane each way: shuttle working past the works in the oncoming lane, 20 mph, under vehicle-actuated portable lights
     (min 8 s / max 30–60 s green, all red until the works are clear) or giving way to oncoming traffic (oncoming drivers
     hold back for a queue that has waited ~40 s). Road closed: barriers, routes avoid it, the odd vehicle that still
     reaches the barriers turns round. Found and fixed on the way (all roads): a driver alongside a vehicle that wants to
     move in no longer stops for it (drives on; the next driver makes the gap), and a vehicle nosing in at a crawl in
     front of one that has stopped to let it in needs less room. (User requests) On dual carriageways main-road drivers
     move out a lane, where safe, for traffic joining from a slip road at about the same time (and don't move back in
     just before the merge); drivers only pull out to overtake a vehicle slower than they want to go, so being
     overtaken and cut in front of no longer makes them pull out
11. Temporary road closures
   - Whole road or one direction closed; traffic reroutes; set duration or until reopened
   - Done: options **Closes** (both ways / one way), **Closed by** (barriers / police) and **Reopens** (when removed, 1 h,
     4 h, 12 h, 2 days; the clock stops while paused). The whole stretch under the click, between its junctions, is
     closed (both ways: the other half of a single carriageway, or the other carriageway of a dual one, designed or
     mapped as two one-way roads): routes avoid it, nothing starts on it, barriers (and a police car across the road
     with blue lights) stand just past the junction it starts at, vehicles already past them drive on out, and the odd
     vehicle that still reaches them turns round. Closed roads (from any event) show as **Closed** (charcoal) on the
     density overlay. Status names the direction ("Road closed eastbound, traffic diverted")
12. Emergency responses (ambulance, fire engine, traffic yields)
   - Blue-light vehicles drive from the area edge (or a chosen point) to the incident and leave again
   - (User request) They set off from the nearest hospital (ambulance), fire station (fire engine) or police
     station (police) on the map (OpenMapTiles `poi`); with none within a sensible range they enter from the
     area edge on the best route, as if from further away. Serious collisions can bring an air ambulance
   - Motorways and dual carriageways in a jam: traffic forms an emergency corridor (UK mirror of the
     continental rule: the offside lane moves right, every other lane moves left) and blue-light vehicles
     drive down the gap
   - Single carriageways and free-flowing roads: drivers slow down and pull over to the left gradually,
     never mounting another vehicle; oncoming traffic holds back where the road is narrow
   - Response times from the area edge: ambulance ~8–12 min, fire engine ~10–15 min, police ~5–10 min
   - Done: crews set off from the nearest hospital / fire station / police station on the map (OpenMapTiles
     `poi`: hospitals, not clinics; a campus mapped as several points is one hospital) when it is within about
     8 minutes on blue lights, after a turnout of ½–2 min; otherwise they enter at the area edge on the quickest
     route, timed to arrive in the response times above. On the road they are traffic on blue lights (about 25%
     over the limit, no more than ~20 mph faster than the traffic making way; through red lights and give-way
     lines at a crawl); traffic up to 220 m ahead forms the corridor or pulls over, oncoming traffic slows. At
     the scene they leave the traffic and move into their spot (along the edge of the road past the wreckage;
     in front of the vehicle involved when a short stretch of road leaves no room behind it),
     and when done rejoin it: back to their station, to hospital (on blue lights or not), or out of the area. If
     a crew can't get there it turns up at about the time it should have. Serious collisions now follow the real
     arrivals (the road closes when the police get there; trapped traffic is let past ~20–30 min after the
     ambulance and fire crews arrive) and can bring an air ambulance (Maybe / Yes / No) that lands on the closed
     carriageway beyond the scene; minor collisions on motorways and trunk roads get a traffic-officer car on
     blue lights. New event **999 call**: **Medical** (ambulance, optional air ambulance landing on open ground near the road, clear of the
     buildings and roads in the tiles),
     **Vehicle fire** (a vehicle catches fire and pulls over, drawn alight; fire engine and police, the lane
     beside it closed until the fire is out, then recovery of the burnt-out wreck) and **Police stop** (a patrol
     car comes up behind a vehicle on blue lights and pulls it over; both drive on after 10–20 min). Crews on the
     road are put back where they were after a rebuild; removing an event takes them off at once. Found and fixed
     on the way (all traffic): a vehicle pulling away below the speed of a turn or bend still hundreds of metres
     ahead was held to that speed all the way there; drivers now speed up and brake for it when it comes up
13. Police pursuits (any road, including motorways)
   - The suspect drives fast and weaves through traffic (overtaking and undertaking, cutting between
     lanes) but only into gaps that are really there: it never touches another vehicle
   - Police cars chase with blue lights; traffic ahead moves over to let them through
   - Each risky manoeuvre carries a chance of the suspect losing control (setting: never / low / medium /
     high); the crash is single-vehicle (barrier / central reserve)
   - A crash shuts the carriageway: traffic stops and queues behind it, and vehicles that can leave at an
     earlier junction reroute
   - Emergency services are dispatched and drive to the scene through the queue (traffic makes way):
     ambulance, fire engine, more police, then a recovery truck
   - Default timeline (simulated time; adjustable short / realistic / long; ×8 sim speed makes 90 min ≈ 11 min):
     0 min crash, full closure · ~8–12 min ambulance · ~15 min fire engine · ~60 min investigation ·
     ~75 min recovery truck clears the vehicle · ~90 min lanes reopen one at a time
   - Shown in the Events panel with its current phase; can be paused or cleared early
   - (User request) Fast, heated pursuits can bring a police helicopter tracking the suspect
   - (User request) The suspect also overtakes on single carriageways, and every pursuit ends in one of three
     ways: a crash, an escape or the suspect caught
   - Done: new event **Police pursuit** with options **Ends** (any / crash / suspect caught / suspect escapes),
     **Risk** of losing control (never / low / medium / high) and **Helicopter** (maybe / yes / no). The car coming
     up to the spot (any lane) flees and a patrol car joins on blue lights 30 m behind it; a second car joins
     from the nearest police station road (or the area edge) after ½–1½ min, and the suspect's route is extended
     junction by junction so the chase keeps going. The fleeing driver aims at about 1.45 × the limit + 11 mph
     (capped at 125 mph), takes bends 25% faster, cuts between lanes and undertakes only into real gaps (both
     neighbours must be able to stop), runs red lights and give-way lines at a crawl, and on single
     carriageways overtakes up to 3 vehicles (up to 10 in a slow queue) when the oncoming lane is clear for the
     whole pass plus a margin, checking oncoming traffic, side roads and slips; it aborts and tucks back in
     when it isn't, and oncoming drivers move over. Patrol cars chase at up to 110 mph, keeping to about 45 mph
     over traffic that is pulling over. Each tight cut, undertake, overtake, abort or red light is a risky
     manoeuvre that can lose control (2 / 5 / 10% at low / medium / high). After 2½–5 min the pursuit ends:
     **crash** – the car slides into the barrier or the central reserve and stops skewed; the road closes when
     the patrol cars park behind it, an ambulance and fire engine (and a further police car) come through the
     queue, trapped traffic is let past after 20–30 min, the investigation runs ~50–70 min, a recovery truck
     clears the car and the lanes reopen one at a time (furthest from the wreck first) under a lower limit;
     **caught** – a stinger is deployed, the car loses speed and is boxed in on the hard shoulder, the verge or in
     its lane (lane closed), the suspect is arrested and taken away, and the car waits for recovery;
     **escape** (45%, 25% with a helicopter overhead) – police lose sight, the pursuit is called off and the
     suspect drives on as traffic. The police helicopter (kind 11, police livery) flies in from 3.5 km away and
     orbits the suspect at about 180 m, leaving when the pursuit ends. The event marker follows the chase.
     Rebuilding the network keeps the suspect and its chasers; removing the event takes the police off and the
     suspect back into ordinary traffic. The event code was split into `crew.ts` (responders, helicopters, shared
     helpers), `collision.ts` (the collision run, also used for the pursuit crash) and `pursuit.ts`
   - Playtest fixes: the suspect overtakes on single carriageways over straight side-road and priority
     junctions (it previously gave up at every junction, e.g. stuck behind a lorry); a stinger is deployed only
     with a patrol car right behind, a stop at a junction is never taken for capture, and the arrest waits for
     police on scene; an error in one event stops only that event (shown in its row) instead of flashing the
     whole traffic status; oncoming drivers stop for a stranded overtaker, the driver behind lets it in, and it
     no longer creeps on into them; zooming out keeps live events inside the simulated area.
     Also: removing a real road removes only the stretch clicked (the map data merges separate roads of one kind
     into one feature, so all of them used to go); traffic on a designed dual carriageway that tapers into a
     single road follows the drawn taper onto the single road's lanes instead of driving onto the verge; and
     roundabouts no longer draw entry/exit flares.
14. Custom traffic scenarios
   - Choose a start (A) and a destination (B) on the map, which vehicles take part and how many, and send them
     from A to B along the quickest route; measure journey times against free-flow.
   - Done (14a): new event **Scenario** with options **Vehicles** (mixed / cars / vans / lorries / buses),
     **How many** (10 / 25 / 50 / 100 / non-stop) and **A minute** (2 / 6 / 12 / 30). "Pick start and destination
     on the map" takes two clicks (A, then B; Esc cancels). Each vehicle starts on the road under A (either
     direction or carriageway, whichever gives the quicker journey) and drives the quickest route to the road
     under B, then leaves the traffic there. The route is drawn as a dashed violet line from the numbered start
     marker to a "B" marker, and the scenario's vehicles carry a violet outline. The row shows how many have
     been sent, arrived, are on the way and were lost (stuck and removed), with the average, best and worst
     journey time and the free-flow time for the route (and how much longer the real journeys took). A fixed
     number finishes when the last one arrives ("All journeys finished"); non-stop runs until removed. If there
     is no road at A or B, B is outside the traffic area or there is no way by road (one-way roads, closures),
     the row says so. Rebuilding the network keeps the vehicles on their journeys; removing the scenario sends
     those still driving on as ordinary traffic. Journey times use the simulation clock, so pausing or
     speeding up doesn't change them.
   - Done (14b), random incidents: **Random incidents** Off / On at the top of the Events section; when on,
     **How often** (rarely: about one every 40 min of simulated time, at most 2 at once; sometimes: every 15 min,
     at most 4; often: every 5 min, at most 7) and which kinds (breakdowns, collisions, roadworks, 999 calls,
     pursuits; all by default). The worker times them on the simulation clock (exponential gaps around the
     chosen mean, the first within half of it), so they pause and speed up with the traffic, picks the kind by
     how common it is (breakdowns most, pursuits least) and a spot in proportion to how much traffic each road
     carries: inside the middle 60 % of the simulated area (the part on screen), at ground level, off
     roundabouts and slip roads, 250 m or more from any other event, roadworks and pursuits on main roads only.
     Each gets realistic options of its own (mostly minor collisions, short roadworks under temporary lights,
     a mix of 999 calls). The map adds it to the Events list like a placed event, marked **Random**, using the
     panel's clear-up time; it can be paused or removed like any other, leaves the list 20 s after it has
     cleared (at once if it couldn't be placed), and switching random incidents off lets those happening run
     their course. Events are still placed by hand as before.
   - Speed with large designs (from playtesting: the app lagged with many roads, worst in the Junction tool): the
     design is redrawn from per-road and per-junction caches and written to the map by difference, selecting a road
     no longer redraws the network, and crossing searches only look at nearby roads. With 120 roads: adding a road
     32 ms → 1 ms, an edit ~55 ms → ~15 ms of script, a mouse move in the Junction tool ~8.5 s → ~15 ms. See
     ARCHITECTURE.md, "Redrawing large designs".
   - Junction controls (requested during Stage 14): **Turns** in the Junction panel (priority and signal
     junctions) prohibits individual movements, left / ahead / right per road, and the traffic re-routes round
     them; **Traffic lights** sets the stages (opposite approaches together, or one road at a time), each road's
     green time and the all-red between stages, with the cycle length shown. Player-placed signals show UK signal
     heads at every stop line, lit red / amber / green from the simulation while live traffic runs. Turns and
     timings are saved with the project; junctions without them behave exactly as before.
   - Performance pass ("optimise everything as efficiently as possible while not affecting any of the work"):
     the engine's per-vehicle hot path no longer allocates or chases pointers (flat typed tables for link and
     movement constants, allocation-free leader / merge / junction checks, a per-lane count of drivers wanting
     to change lanes, a bisection pose over flat geometry), and the worker reuses its per-vehicle frame
     records. Checked with a fixed-seed fingerprint of the entire simulation state on real Birmingham tiles
     (plain traffic at two densities and every event type at once): identical to the last bit before and
     after. 10 simulated minutes: 14.4 → 10.6 s at normal density (3,000 vehicles), 29.3 → 19.4 s at rush
     hour (5,700), 57.4 → 42.4 s with all events running; a frame 1.2 → 0.78 ms (normal) and 2.4 → 1.4 ms
     (rush hour). Junction tool, drawing and selecting were sped up earlier (see "Speed with large designs").
