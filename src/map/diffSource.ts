import type { GeoJSONSource, Map as MlMap } from 'maplibre-gl';

/** Ids handed to feature objects (shared between sources: each id is unique to its feature). */
const featureIds = new WeakMap<GeoJSON.Feature, string>();
let nextId = 1;

function idOf(f: GeoJSON.Feature): string {
  let id = featureIds.get(f);
  if (!id) {
    // A string id: never mistaken for a real road's (numeric) OpenStreetMap id.
    id = `d${nextId++}`;
    featureIds.set(f, id);
    f.id = id;
  }
  return id;
}

/**
 * Writes a GeoJSON source by difference: the features are the same objects
 * from one write to the next for everything that hasn't changed (the design
 * caches them per road and junction), so only the features that changed are
 * sent and only the map tiles they touch are redrawn. With many roads this is
 * what keeps an edit quick; a large change (a new project, an undo of many
 * roads) is simply written whole.
 */
export class DiffedSource {
  private shown = new Map<string, GeoJSON.Feature>();
  private source: GeoJSONSource | undefined;

  constructor(private readonly map: MlMap, private readonly sourceId: string) {}

  write(features: GeoJSON.Feature[]): void {
    const src = this.map.getSource<GeoJSONSource>(this.sourceId);
    if (!src) return;
    const next = new Map<string, GeoJSON.Feature>();
    for (const f of features) next.set(idOf(f), f);
    const add: GeoJSON.Feature[] = [];
    for (const [id, f] of next) if (!this.shown.has(id)) add.push(f);
    const remove: string[] = [];
    for (const id of this.shown.keys()) if (!next.has(id)) remove.push(id);
    // A new source (the style was reloaded) or most of it changed: write it whole.
    if (src !== this.source || add.length + remove.length > next.size / 2 + 20) {
      src.setData({ type: 'FeatureCollection', features: [...next.values()] });
    } else if (add.length || remove.length) {
      void src.updateData({ remove, add }).catch(() => src.setData({ type: 'FeatureCollection', features: [...next.values()] }));
    }
    this.source = src;
    this.shown = next;
  }
}
