import { describe, expect, it } from 'vitest';
import { exportRoadsGeoJSON } from '../src/core/project/geojsonExport';
import { ProjectFileError, parseProject, serializeProject } from '../src/core/project/projectFile';
import { ProjectStorage, type KeyValueStore } from '../src/core/project/storage';
import { createRoadProperties } from '../src/core/roadPresets';
import type { Project } from '../src/core/types';

function memoryStore(): KeyValueStore {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v), removeItem: (k) => void m.delete(k) };
}

const project: Project = {
  id: 'project_test',
  name: 'M60 junction study',
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-02T10:00:00.000Z',
  view: { center: [-2.24, 53.48], zoom: 15, bearing: 10, pitch: 0 },
  basemap: 'satellite',
  document: {
    roads: [
      { id: 'road_a', controlPoints: [[-2.24, 53.48], [-2.23, 53.481], [-2.22, 53.479]], properties: { ...createRoadProperties('motorway', 'Link A', 'M60'), curved: true }, structures: [{ id: 'span_1', kind: 'bridge', from: 100, to: 160 }] },
      { id: 'road_b', controlPoints: [[-2.241, 53.482], [-2.239, 53.483]], properties: { ...createRoadProperties('country', 'Side street'), curved: false }, structures: [] },
    ],
    junctions: [{
      id: 'junction_1', name: 'Test junction', position: [-2.24, 53.48], control: 'roundabout', cornerRadius: 10,
      cornerRadii: { 'road_a:f|L': 14 }, roundaboutRadius: 20, islandRadius: 10, markings: true,
      osmArms: [{ id: 'osm_1', osmId: 123, bearing: 180, width: 7.5, roadClass: 'secondary', length: 80, name: 'Real Rd' }],
      excludedArms: [],
    }],
    osmEdits: [{
      osmId: 987654, attributes: { class: 'minor', name: 'Old Lane' },
      original: [[[-2.25, 53.48], [-2.249, 53.481]]], remaining: [],
    }],
  },
};

describe('project file', () => {
  it('keeps a chosen central reserve surface (and leaves it unset otherwise)', () => {
    const r0 = project.document.roads[0];
    const withSurface: Project = { ...project, document: { ...project.document, roads: [{ ...r0, properties: { ...r0.properties, reserveSurface: 'paved' } }, project.document.roads[1]] } };
    const back = parseProject(serializeProject(withSurface));
    expect(back.document.roads[0].properties.reserveSurface).toBe('paved');
    expect('reserveSurface' in back.document.roads[1].properties).toBe(false);
  });

  it('keeps overhead roundabouts', () => {
    const j0 = project.document.junctions[0];
    const p2: Project = { ...project, document: { ...project.document, junctions: [{ ...j0, overhead: true }] } };
    expect(parseProject(JSON.parse(JSON.stringify(serializeProject(p2)))).document.junctions[0].overhead).toBe(true);
    expect(parseProject(JSON.parse(JSON.stringify(serializeProject(project)))).document.junctions[0].overhead).toBeUndefined();
  });

  it('keeps which real road a designed road upgraded', () => {
    const upgraded: Project = {
      ...project,
      document: { ...project.document, roads: [{ ...project.document.roads[1], id: 'road_c', upgradedFrom: 987654 }] },
    };
    const back = parseProject(JSON.parse(JSON.stringify(serializeProject(upgraded))));
    expect(back.document.roads[0].upgradedFrom).toBe(987654);
    expect(parseProject(JSON.parse(JSON.stringify(serializeProject(project)))).document.roads[0].upgradedFrom).toBeUndefined();
  });

  it('round-trips through JSON without loss', () => {
    const text = JSON.stringify(serializeProject(project));
    expect(parseProject(text)).toEqual(project);
  });

  it('keeps prohibited turns and traffic-light timings', () => {
    const j = project.document.junctions[0];
    const withRules: Project = { ...project, document: { ...project.document, junctions: [{
      ...j, control: 'signals', bannedTurns: ['road_a:f>road_b:b'],
      signals: { phasing: 'each', green: { 'road_a:f': 30 }, allRed: 3 },
    }] } };
    expect(parseProject(JSON.stringify(serializeProject(withRules)))).toEqual(withRules);
  });

  it('stores roads as a GeoJSON FeatureCollection of control points', () => {
    const file = serializeProject(project);
    expect(file.roads.type).toBe('FeatureCollection');
    expect(file.roads.features[0].geometry.coordinates).toEqual(project.document.roads[0].controlPoints);
  });

  it('rejects files that are not projects', () => {
    expect(() => parseProject('{"type":"FeatureCollection"}')).toThrow(ProjectFileError);
    expect(() => parseProject('not json')).toThrow(ProjectFileError);
    const bad = serializeProject(project);
    (bad.roads.features[0].geometry.coordinates as number[][])[0] = [500, 0];
    expect(() => parseProject(bad)).toThrow(/invalid coordinates/);
  });
});

describe('browser storage', () => {
  it('saves, lists, loads and removes projects', () => {
    const s = new ProjectStorage(memoryStore());
    s.save(project);
    s.save({ ...project, id: 'project_2', name: 'Other', updatedAt: '2026-12-03T00:00:00.000Z' });
    expect(s.list().map((p) => p.name)).toEqual(['Other', 'M60 junction study']);
    expect(s.list()[1].roadCount).toBe(2);
    expect(s.load('project_test')).toEqual(project);
    s.remove('project_2');
    expect(s.list().length).toBe(1);
  });
});

describe('GeoJSON export', () => {
  it('exports roads with rendered (curved) geometry, junctions, junction areas and OSM removals', () => {
    const fc = exportRoadsGeoJSON(project.document);
    expect(fc.type).toBe('FeatureCollection');
    const roads = fc.features.filter((f) => f.properties!.featureType === 'road');
    expect(roads).toHaveLength(2);
    const a = roads[0] as GeoJSON.Feature<GeoJSON.LineString>;
    expect(a.geometry.coordinates.length).toBeGreaterThan(3); // curve expanded
    expect(a.properties).toMatchObject({ id: 'road_a', name: 'Link A', ref: 'M60', roadType: 'motorway', lanes: 6, source: 'roaddesigner' });
    expect(a.properties!.lengthMetres).toBeGreaterThan(1000);
    expect(a.properties!.structures).toEqual([{ kind: 'bridge', from: 100, to: 160 }]);
    expect((roads[1] as GeoJSON.Feature<GeoJSON.LineString>).geometry.coordinates).toEqual(project.document.roads[1].controlPoints);
    expect(fc.features.some((f) => f.properties!.featureType === 'junction')).toBe(true);
    expect(fc.features.filter((f) => f.properties!.featureType === 'junction-area').length).toBeGreaterThanOrEqual(1);
    expect(fc.features.find((f) => f.properties!.featureType === 'removed-osm')!.properties).toMatchObject({ osmWayId: 987654, fullyRemoved: true });
  });
});

describe('v1 project migration', () => {
  it('opens phase 1 files, adding defaults for new fields', () => {
    const v1 = {
      format: 'roaddesigner.project', version: 1, id: 'p1', name: 'Old', createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      roads: { type: 'FeatureCollection', features: [{ type: 'Feature', geometry: { type: 'LineString', coordinates: [[0, 51], [0.001, 51.001]] },
        properties: { id: 'r1', name: 'Legacy', roadType: 'motorway', lanes: 6, laneWidth: 3.65, shoulderWidth: 6.6, medianWidth: 3, width: 31.5,
          widthMode: 'auto', speedLimit: 70, speedUnit: 'mph', colour: '#3f72d6', curved: false } }] },
    };
    const p = parseProject(v1);
    expect(p.document.junctions).toEqual([]);
    expect(p.document.osmEdits).toEqual([]);
    expect(p.document.roads[0].structures).toEqual([]);
    expect(p.document.roads[0].properties).toMatchObject({ ref: '', roadClass: 'motorway', curved: false, name: 'Legacy' });
  });
});
