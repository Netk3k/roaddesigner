import { roadCentreline } from '../geometry/curve';
import { lineLength } from '../geometry/measure';
import { junctionShapesLngLat } from '../network/junctionGeometry';
import type { DesignDocument } from '../types';

const r7 = (v: number) => Math.round(v * 1e7) / 1e7;
const pos = (p: number[]) => [r7(p[0]), r7(p[1])];

/**
 * Export the design as an RFC 7946 FeatureCollection. Every feature carries a
 * `featureType`:
 *   road           – rendered centreline of a designed road (curves expanded)
 *   junction       – junction point with its control type and geometry settings
 *   junction-area  – paved area of a junction (kerb returns, roundabout)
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
