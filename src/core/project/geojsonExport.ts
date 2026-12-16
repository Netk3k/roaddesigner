import polygonClipping, { type MultiPolygon as ClipMulti, type Polygon as ClipPolygon } from 'polygon-clipping';
import { roadCentreline } from '../geometry/curve';
import { lineLength } from '../geometry/measure';
import { junctionShapesLngLat } from '../network/junctionGeometry';
import { markingZones } from '../network/laneMarkings';
import { roadFootprints, ringArea } from '../network/roadBands';
import { roadTapers } from '../network/roadBlend';
import { roadGeometry } from '../network/roadGeometry';
import type { DesignDocument } from '../types';

const r7 = (v: number) => Math.round(v * 1e7) / 1e7;
const pos = (p: number[]) => [r7(p[0]), r7(p[1])];

/**
 * Export the design as an RFC 7946 FeatureCollection. Every feature carries a
 * `featureType`:
 *   road           – rendered centreline of a designed road (curves expanded)
 *   junction       – junction point with its control type and geometry settings
 *   junction-area  – paved area of a junction (kerb returns, roundabout)
 *   road-footprint – the ground a designed road takes up, one polygon per
 *                    part: `carriageway` (running lanes; a dual road's two
 *                    carriageways separately, with `direction`), `shoulder`,
 *                    `strip`, `reserve` (grass or paved), `gore` (the paved
 *                    wedge where a road joins or leaves another) and `merge`
 *                    (where a road runs onto another one without a junction,
 *                    the part outside that road). They do not overlap each
 *                    other; they stop where the road enters a junction, whose
 *                    junction-area covers the rest
 *   removed-osm    – the part of a real-world OSM road the design removes
 * OSM data itself is never exported, only the design's changes to it.
 */
export function exportRoadsGeoJSON(doc: DesignDocument): GeoJSON.FeatureCollection {
  const features: GeoJSON.Feature[] = [];
  for (const road of doc.roads) {
    const line = roadCentreline(road.controlPoints, road.properties.curved);
    const { widthMode: _w, colour: _c, ...props } = road.properties;
    features.push({
      type: 'Feature',
      id: road.id,
      geometry: { type: 'LineString', coordinates: line.map(pos) },
      properties: {
        featureType: 'road',
        id: road.id,
        ...props,
        structures: road.structures.map(({ kind, from, to }) => ({ kind, from, to })),
        ...(road.laneChanges?.length ? { laneChanges: road.laneChanges.map(({ id: _id, ...c }) => c) } : {}),
        lengthMetres: Math.round(lineLength(line) * 100) / 100,
        source: 'roaddesigner',
      },
    });
  }
  // Footprints, from the same cross-sections the map draws.
  const geoms = new Map(doc.roads.map((r) => { const g = roadGeometry(r); return [r.id, { line: g.line, length: g.length }] as const; }));
  const tapers = roadTapers(doc, geoms);
  const zones = markingZones(doc);
  const prints = doc.roads.map((road) => {
    const g = roadGeometry(road);
    return roadFootprints(road, tapers.get(road.id), zones.get(road.id)).map((f) => {
      // (RFC 7946: exterior rings anticlockwise.)
      const ring = ringArea(f.ring) < 0 ? f.ring.slice().reverse() : f.ring;
      return { road, f, ll: ring.map(g.proj.toLngLat) as [number, number][], areaXY: Math.abs(ringArea(f.ring)) };
    });
  });
  // A merge piece loses the part over any other road's footprint, a gore any part
  // over a carriageway, shoulder or strip (its edges follow the roads' edges).
  const solid = prints.flat().filter((x) => x.f.part !== 'merge' && x.f.part !== 'gore');
  for (const list of prints) {
    list.forEach(({ road, f, ll, areaXY }, i) => {
      let geometry: GeoJSON.Polygon | GeoJSON.MultiPolygon = { type: 'Polygon', coordinates: [ll.map(pos)] };
      let area = areaXY;
      if (f.part === 'merge' || f.part === 'gore') {
        const box = bbox(ll);
        const others = solid.filter((o) => (o.road !== road || f.part === 'gore') && o.f.structure === f.structure && overlaps(box, bbox(o.ll))).map((o) => [o.ll] as ClipPolygon);
        const left: ClipMulti = others.length ? polygonClipping.difference([ll] as ClipPolygon, ...others) : [[ll]];
        const kept = left.filter((poly) => sphericalArea(poly[0]) > 0.5);
        if (!kept.length) return;
        area = kept.reduce((s, poly) => s + sphericalArea(poly[0]) - poly.slice(1).reduce((h, r) => h + sphericalArea(r), 0), 0);
        const coords = kept.map((poly) => poly.map((r) => r.map(pos)));
        geometry = coords.length === 1 ? { type: 'Polygon', coordinates: coords[0] } : { type: 'MultiPolygon', coordinates: coords };
      }
      features.push({
        type: 'Feature',
        geometry,
        properties: {
          featureType: 'road-footprint', roadId: road.id, part: f.part, piece: i, surface: f.surface,
          level: f.structure ?? 'ground', ...(f.dir ? { direction: f.dir } : {}),
          roadClass: road.properties.roadClass, areaSqMetres: Math.round(area * 10) / 10, source: 'roaddesigner',
        },
      });
    });
  }
  for (const j of doc.junctions) {
    const { shapes, toLL } = junctionShapesLngLat(j, doc.roads);
    features.push({
      type: 'Feature',
      id: j.id,
      geometry: { type: 'Point', coordinates: pos(j.position) },
      properties: {
        featureType: 'junction', id: j.id, name: j.name, control: j.control, cornerRadius: j.cornerRadius,
        roundaboutRadius: j.roundaboutRadius, islandRadius: j.islandRadius, arms: shapes.arms.length, source: 'roaddesigner',
      },
    });
    shapes.fills.forEach((f, i) =>
      features.push({
        type: 'Feature',
        geometry: { type: 'Polygon', coordinates: f.hole ? [f.ring.map((p) => pos(toLL(p))), f.hole.map((p) => pos(toLL(p)))] : [f.ring.map((p) => pos(toLL(p)))] },
        properties: { featureType: 'junction-area', junctionId: j.id, part: i, roadClass: f.roadClass, source: 'roaddesigner' },
      }));
  }
  for (const e of doc.osmEdits) {
    features.push({
      type: 'Feature',
      geometry: { type: 'MultiLineString', coordinates: e.original.map((l) => l.map(pos)) },
      properties: {
        featureType: 'removed-osm', osmWayId: e.osmId, ...e.attributes,
        fullyRemoved: e.remaining.length === 0, source: 'openstreetmap',
      },
    });
  }
  return { type: 'FeatureCollection', features };
}

type Box = [number, number, number, number];
const bbox = (pts: [number, number][]): Box => {
  const b: Box = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of pts) { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y); }
  return b;
};
const overlaps = (a: Box, b: Box) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

/** Area (m²) of a small lon/lat ring, on a local flat projection. */
function sphericalArea(ring: [number, number][]): number {
  const [x0, y0] = ring[0];
  const kx = 111320 * Math.cos((y0 * Math.PI) / 180), ky = 110540;
  const xy = ring.map(([x, y]) => [(x - x0) * kx, (y - y0) * ky]);
  let a = 0;
  for (let i = 1; i < xy.length; i++) a += xy[i - 1][0] * xy[i][1] - xy[i][0] * xy[i - 1][1];
  return Math.abs(a / 2);
}
