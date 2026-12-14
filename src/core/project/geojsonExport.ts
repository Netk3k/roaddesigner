import { roadCentreline } from '../geometry/curve';
import { lineLength } from '../geometry/measure';
import type { DesignDocument, RoadProperties } from '../types';

export type ExportedRoadProperties = Omit<RoadProperties, 'curved' | 'widthMode'> & {
  id: string;
  lengthMetres: number;
  curved: boolean;
  source: 'roaddesigner';
};

/** Round to 7 decimal places (~1 cm) to keep exports compact without losing accuracy. */
const r7 = (v: number) => Math.round(v * 1e7) / 1e7;

/**
 * Export custom roads as an RFC 7946 FeatureCollection of rendered centrelines
 * (curves expanded). Only custom roads are included – never OSM data.
 */
export function exportRoadsGeoJSON(doc: DesignDocument): GeoJSON.FeatureCollection<GeoJSON.LineString, ExportedRoadProperties> {
  return {
    type: 'FeatureCollection',
    features: doc.roads.map((road) => {
      const line = roadCentreline(road.controlPoints, road.properties.curved);
      const { widthMode: _widthMode, ...props } = road.properties;
      return {
        type: 'Feature',
        id: road.id,
        geometry: { type: 'LineString', coordinates: line.map(([x, y]) => [r7(x), r7(y)]) },
        properties: {
          ...props,
          id: road.id,
          lengthMetres: Math.round(lineLength(line) * 100) / 100,
          source: 'roaddesigner',
        },
      };
    }),
  };
}
