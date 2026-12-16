# Phase 5 – Lane-level rendering

Designed roads drawn the way they are marked and built, at true scale, when
zoomed right in. Real (OpenStreetMap) roads stay as the base map draws them:
the tiles carry no lane data. Everything here only changes how roads are
drawn and exported; the design model gains only what Stage 3 needs.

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
2. **Carriageway bands.** *(done)* Hard shoulder, hard strips, central reserve
   (grass or paved with a barrier line) and verges drawn as separate bands from
   zoom 17, so a motorway reads as verge / hard shoulder / running lanes /
   reserve. Built as true-scale polygons from the same cross-section as the
   markings (`core/network/roadBands.ts`, widths in `BAND_SPEC`):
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
   - Verges by class (motorway 3 m … country road 1 m, slip roads at most
     2 m, service roads none), drawn under every road so other roads and
     junctions cover them where they meet.
   - Bridges carry the shoulders and a paved reserve but no verges; tunnels
     have none. Their own toggle in the layers menu.
3. **Per-carriageway lane configuration.** Lanes per carriageway and lane
   changes along a road: lane drops and gains at a distance along it (for
   example a climbing lane, or a lane dropped at a junction), each with a
   taper. Drawn by Stages 1–2 and used by the traffic simulation's lanes.
4. **Junction and merge markings.** Hatched areas and chevrons where slip
   roads join and leave (diag. 1040 / 1042), ghost islands for right turns,
   lane arrows on approaches with more than one lane.
5. **Footprints for export.** A polygon per carriageway, shoulder, reserve
   and verge of every designed road (and the junction areas), added to the
   GeoJSON export for accurate GIS work. Tests, docs and the playtest zip.
