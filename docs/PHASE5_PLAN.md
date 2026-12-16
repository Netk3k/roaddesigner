# Phase 5 – Lane-level rendering

Designed roads drawn the way they are marked and built, at true scale, when
zoomed right in. Real (OpenStreetMap) roads get lane markings too, from their
class (the tiles carry no lane data, so each class has the typical UK layout,
the same one the traffic simulation assumes). Everything here only changes how
roads are drawn and exported; the design model gains only what Stage 3 needs.

UK practice throughout (Traffic Signs Manual Chapter 5, TSRGD 2016 diagram
numbers). Mark and gap lengths sit in one table (`core/network/laneMarkings.ts`)
so they can be checked and adjusted in one place.

## Stages

1. **Lane markings.** *(done)* Edge lines (solid, diag. 1012.1), lane lines (1005,
   1 m / 5 m up to 40 mph, 2 m / 7 m above), centre lines on two-way roads
   (1008) turning into warning lines (1004, 4 m / 2 m or 6 m / 3 m) on the
   approach to junctions. Edge lines are broken (1010) across the mouths of
   side roads; markings stop at give-way and stop lines and at roundabouts.
   Built as metric geometry (offset from the centreline, dashes cut in metres)
   so they are true to scale at every zoom, follow tapers, and sit on bridges.
   No markings on service roads; minor roads get a centre line only when wide
   enough. Shown from zoom 17 in both display modes, with a toggle in the
   layers menu. Also: a road that ends on another without a junction (a slip
   road merging) stops its lines where it runs onto the other road, whose
   edge line is broken along the stretch they share. Lines are grey on roads
   drawn white (minor roads), so they still show.

   The mark / gap lengths could not be checked against the published manual
   from here (its host is outside this environment's network); they follow
   common UK practice and live in `MARKING_SPEC`.
2. **Carriageway bands.** *(done)* Hard shoulder, hard strips and central
   reserve (grass or paved with a barrier line) drawn as separate bands from
   zoom 17, so a motorway reads as hard shoulder / running lanes / reserve.
   Built as true-scale polygons from the same cross-section as the markings (`core/network/roadBands.ts`, widths in `BAND_SPEC`):
   - Shoulders and strips are a light tint over the road surface, beside the
     edge lines. A strip 2.5 m or wider counts as a hard shoulder. Dual
     carriageways and one-way roads (slip roads) have the wider strip on the
     nearside and a 0.7 m strip on the offside (this also moved a slip road's
     edge lines to match).
   - The central reserve is grass when 2.5 m or wider, paved when narrower;
     a new optional road property, **Reserve surface** (Auto / Grass /
     Paved), overrides it. Motorways and roads over 40 mph get a barrier down
     the middle. The reserve opens where a road crosses at a junction and
     narrows away where a dual becomes single.
   - Grass verges outside the carriageway were drawn at first and taken out
     after the playtest: they read as a green outline round every road.
   - Bridges carry the shoulders and a paved reserve; tunnels have none.
     Their own toggle in the layers menu.
3. **Per-carriageway lane configuration.** *(done)* Lane changes along a road
   (`Road.laneChanges`, edited under **Lane changes** in the road panel):
   a lane added or ending at a distance along it, for one direction (one
   carriageway of a dual road), on the nearside or offside, over a taper. The
   carriageway widens or narrows outwards over the taper (a smooth S-curve)
   and keeps its inner edge; lane lines run on beside the change and the lane
   that ends (or has just begun) is marked off by the wide, short-dashed lane
   drop line (diag. 1005.1) over the taper and a lead-in (40 m slow, 100 m
   fast); shoulders, strips and the reserve move with it. The traffic
   simulation cuts the road at each change, with that stretch's lanes each
   way, and joins the lanes across it (the other lanes run straight on; a
   gained lane opens from the one beside it). Kept through save, reverse and
   cutting a road.
   Also in this stage:
   - **Smoother tapers into a road with fewer lanes.** A road that tapers into
     one with fewer lanes (a three-lane motorway into a two-lane dual) now
     ends its nearside lanes one after another along the taper, drawn and
     driven like a lane drop, and the taper is longer: at least 110 m per lane
     on fast roads, 55 m on slow ones (at most 45 % of the road).
   - **Joining roads stop at the other road's edge.** Where a road ends on
     another without a junction (a slip road merging), the stretch that runs
     onto the other road is drawn beneath it, so it no longer ends with a
     round cap in the middle of the other road. For a real road the snapped
     road's line is kept with the designed road (`Road.joins`).
   - **Lane markings on real roads**: edge lines on motorways, trunk, A and B
     roads; a centre line on two-way ones; lane lines on one-way carriageways
     (three lanes on a motorway, two on a trunk or primary road). Same toggle
     as the designed roads' markings.
   - **Roundabout tool**: choose the ring's road class (or follow the roads
     joining it), and for an overhead roundabout whether it has a grass
     island or an open middle that shows the road beneath. Both also in the
     junction panel.
   - **Traffic fixes from playtesting.** A roundabout placed over a real
     junction swallows the junction nodes inside its ring (their roads become
     arms; the bits between them go). Before, those nodes made extra arms out
     of order round the ring, whose links ran almost all the way round over
     the others: vehicles on them couldn't see each other (a car drawn
     through a lorry) and the ring locked up. Joining traffic also now gives
     way to a vehicle queued on the ring a few metres short of the entry (a
     long lorry stopped there was cut up by every joining car for good). Any
     road drawn into a dual carriageway at a shallow angle, not just a slip
     road, now joins like a slip: steered beside lane 1 and merging at
     speed, instead of cutting across every lane and waiting for the whole
     carriageway to be empty.
4. **Junction and merge markings.** *(done)*
   - **Gores** where a road joins or leaves another without a junction (a
     slip road merging into or diverging from a motorway). The wedge between
     the two roads, from the tip where they touch to where they are 5 m
     apart (the nose), is paved in the main road's colour, edged with solid
     lines and a kerb-coloured nose (layers `rd-gore-fill`, `rd-gore-nose`).
     It is filled with chevrons (diag. 1042) when the joining road is one-way
     (a slip road): the chevrons point the way traffic goes, towards the tip
     on a merge and away from it on a diverge. A two-way road gets diagonal
     hatching (diag. 1040) instead. Spacing and widths in `MARKING_SPEC.gore`
     (4 m / 0.4 m slow, 8 m / 0.6 m fast).
   - **Lane arrows** (diag. 1038) on every approach to a junction with more
     than one lane: the nearside lane gets left (with ahead where the road
     carries on), the offside lane right (with ahead), the lanes between
     ahead only. Only movements that exist and are not prohibited are
     painted, the same lane rule the traffic simulation drives by. Drawn as
     filled true-scale shapes just before the stop or give-way line and
     repeated further back (4 m arrows at 18 m slow, 6 m at 40 m fast); left
     out where lanes are changing.
   - **Ghost islands** (diag. 1040 hatching with diag. 1036 warning lines): a
     new junction option, **Ghost island**, for priority junctions on a
     single two-way road. The main road widens by one lane in the middle over
     a taper on each side (30 m slow / 55 m fast) and opens a right-turn lane
     (25 m / 45 m) for each direction that can turn right; a direction with
     no right turn gets hatching there instead. A right-turn arrow is painted
     in each turn lane and there is no centre line across the island. The
     traffic simulation drives it: the main road is cut at each taper and
     where each turn lane opens, right-turners move into the turn lane and
     wait there, and traffic going straight on keeps to its own lane past
     them. Saved with the project; the option tells you when no road
     qualifies (dual or one-way roads, or a T where the main road isn't the
     through road).
5. **Footprints for export.** *(done)* The GeoJSON export gains a
   `road-footprint` polygon for every part of every designed road, built from
   the same cross-sections the map draws (`roadFootprints` in
   `core/network/roadBands.ts`), so they follow lane changes, tapers into
   other roads and ghost islands:
   - `carriageway`: the running lanes (a dual road's two carriageways
     separately, with `direction`; a two-way road's both ways together,
     ghost island included);
   - `shoulder` and `strip`: hard shoulders and hard strips;
   - `reserve`: the central reserve, `surface` grass or paved;
   - `gore`: the paved wedge where a road joins or leaves another;
   - `merge`: where a road runs onto another without a junction (a slip
     road's merge), the part of it outside the other road.
   Each has `roadId`, `roadClass`, `level` (ground / bridge / tunnel) and
   `areaSqMetres`. They tile the road without overlapping each other or the
   junction areas: a road's footprint stops where it enters a junction (the
   `junction-area` polygons cover the rest), and merge and gore pieces are cut
   back where they would cover another footprint (with the small
   `polygon-clipping` library, at export only). Rings are closed and
   anticlockwise (RFC 7946). Checked by tests that the parts add up to the
   road's width × length and that no two polygons overlap.
