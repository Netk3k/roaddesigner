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
      { id: 'road_a', controlPoints: [[-2.24, 53.48], [-2.23, 53.481], [-2.22, 53.479]], properties: { ...createRoadProperties('motorway', 'Link A'), curved: true } },
      { id: 'road_b', controlPoints: [[-2.241, 53.482], [-2.239, 53.483]], properties: createRoadProperties('urban', 'Side street') },
    ],
  },
};

describe('project file', () => {
  it('round-trips through JSON without loss', () => {
    const text = JSON.stringify(serializeProject(project));
    expect(parseProject(text)).toEqual(project);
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
  it('exports only custom roads with rendered (curved) geometry and properties', () => {
    const fc = exportRoadsGeoJSON(project.document);
    expect(fc.type).toBe('FeatureCollection');
    expect(fc.features).toHaveLength(2);
    const a = fc.features[0];
    expect(a.geometry.coordinates.length).toBeGreaterThan(3); // curve expanded
    expect(a.properties).toMatchObject({ id: 'road_a', name: 'Link A', roadType: 'motorway', lanes: 6, source: 'roaddesigner' });
    expect(a.properties.lengthMetres).toBeGreaterThan(1000);
    expect(fc.features[1].geometry.coordinates).toEqual(project.document.roads[1].controlPoints);
  });
});
