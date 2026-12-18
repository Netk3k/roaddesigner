import type { Map as MlMap, SymbolLayerSpecification } from 'maplibre-gl';
import { DiffedSource } from '../diffSource';
import { junctionShapesLngLat } from '../../core/network/junctionGeometry';
import type { DesignDocument } from '../../core/types';

/**
 * Traffic-light heads at the stop lines of the player's signal junctions.
 * Drawn as UK three-aspect heads (black housing, white border; red, amber,
 * green). With no traffic running every lamp shows unlit; while live traffic
 * runs the worker reports which lamp each approach is showing and the head
 * lights it.
 */
export const SIGNAL_SOURCE = 'rd-signal-heads';
export const SIGNAL_LAYER = 'rd-signal-heads';
const IMAGE = { off: 'rd-signal-off', red: 'rd-signal-red', amber: 'rd-signal-amber', green: 'rd-signal-green' } as const;
type Lit = keyof typeof IMAGE;

const RATIO = 2;
/** Heads are drawn from this zoom in. */
const SIGNAL_MIN_ZOOM = 15.5;
const W = 14, H = 34;
const LAMPS = [
  { y: 8, on: '#ff2a1a', off: '#4a1310' },
  { y: 17, on: '#ffb000', off: '#4a3308' },
  { y: 26, on: '#21e05a', off: '#0d3a1c' },
];

function drawHead(lit: Lit): ImageData {
  const canvas = document.createElement('canvas');
  canvas.width = W * RATIO;
  canvas.height = H * RATIO;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(RATIO, RATIO);
  // Backing board: white border round a black housing.
  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.roundRect(0.5, 0.5, W - 1, H - 1, 3);
  ctx.fill();
  ctx.fillStyle = '#111111';
  ctx.beginPath();
  ctx.roundRect(2, 2, W - 4, H - 4, 2);
  ctx.fill();
  const on = lit === 'off' ? -1 : ['red', 'amber', 'green'].indexOf(lit);
  LAMPS.forEach((l, i) => {
    if (i === on) {
      ctx.shadowColor = l.on;
      ctx.shadowBlur = 4;
    }
    ctx.fillStyle = i === on ? l.on : l.off;
    ctx.beginPath();
    ctx.arc(W / 2, l.y, 3.4, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;
  });
  return ctx.getImageData(0, 0, W * RATIO, H * RATIO);
}

export function addSignalImages(map: MlMap): void {
  for (const lit of Object.keys(IMAGE) as Lit[]) {
    if (!map.hasImage(IMAGE[lit])) map.addImage(IMAGE[lit], drawHead(lit), { pixelRatio: RATIO });
  }
}

export function signalLayer(): SymbolLayerSpecification {
  return {
    id: SIGNAL_LAYER,
    type: 'symbol',
    source: SIGNAL_SOURCE,
    minzoom: SIGNAL_MIN_ZOOM,
    layout: {
      'icon-image': ['match', ['get', 'lamp'], 0, IMAGE.red, 1, IMAGE.amber, 2, IMAGE.green, IMAGE.off],
      'icon-size': ['interpolate', ['linear'], ['zoom'], 15.5, 0.45, 17, 0.7, 19, 1.1],
      'icon-allow-overlap': true,
      'icon-ignore-placement': true,
    },
    paint: { 'icon-opacity': ['interpolate', ['linear'], ['zoom'], 15.5, 0, 16, 1] },
  };
}

/** One head per approach (two on a dual carriageway: nearside and on the central reserve). */
export function signalHeadFeatures(doc: DesignDocument, lamps: Record<string, number> | null): GeoJSON.FeatureCollection<GeoJSON.Point> {
  const features: GeoJSON.Feature<GeoJSON.Point>[] = [];
  for (const j of doc.junctions) {
    if (j.control !== 'signals') continue;
    const { shapes, toLL } = junctionShapesLngLat(j, doc.roads);
    for (const s of shapes.signals) {
      const head = `${j.id}|${s.arm}`;
      features.push({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: toLL(s.at) },
        properties: { head, junctionId: j.id, arm: s.arm, lamp: lamps?.[head] ?? -1 },
      });
    }
  }
  return { type: 'FeatureCollection', features };
}

/**
 * Keeps the heads in step with the design and with the live lamps. The heads'
 * positions are worked out once per design change; a lamp change then swaps
 * just that head's feature (one prepared feature per head and lamp), so busy
 * signal junctions don't rebuild every head on the map several times a second.
 */
export class SignalHeads {
  private doc: DesignDocument | null = null;
  private lamps: Record<string, number> | null = null;
  private heads: GeoJSON.Feature<GeoJSON.Point>[] = [];
  private variants = new Map<string, GeoJSON.Feature<GeoJSON.Point>>();
  private readonly out: DiffedSource;
  /** Lamps written to the map, by head. */
  private written: Record<string, number> = {};
  /** Lamps changed off screen (or too far out to see) and not yet written. */
  private stale = false;

  constructor(private readonly map: MlMap) {
    addSignalImages(map);
    map.addSource(SIGNAL_SOURCE, { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addLayer(signalLayer());
    this.out = new DiffedSource(map, SIGNAL_SOURCE);
    map.on('moveend', () => { if (this.stale) this.write(); });
  }

  setDoc(doc: DesignDocument): void {
    if (doc === this.doc) return;
    const before = this.doc;
    this.doc = doc;
    // Heads move only when the junctions or the roads into them do.
    if (before && before.junctions === doc.junctions && before.roads === doc.roads) return;
    this.heads = signalHeadFeatures(doc, null).features;
    this.variants.clear();
    this.write();
  }

  /**
   * Live lamps from the traffic worker, or null when traffic stops. Each
   * write redraws the map, so changes nobody can see (heads off screen, or
   * zoomed out past where heads show) wait until the view comes to them.
   */
  setLamps(lamps: Record<string, number> | null): void {
    this.lamps = lamps;
    if (!lamps || this.seenChange()) this.write();
    else this.stale = true;
  }

  /** Whether a head on screen now shows a different lamp. */
  private seenChange(): boolean {
    if (this.map.getZoom() < SIGNAL_MIN_ZOOM) return false;
    const b = this.map.getBounds();
    for (const f of this.heads) {
      const head = f.properties!.head as string;
      if ((this.lamps?.[head] ?? -1) === (this.written[head] ?? -1)) continue;
      const [x, y] = f.geometry.coordinates;
      if (x >= b.getWest() && x <= b.getEast() && y >= b.getSouth() && y <= b.getNorth()) return true;
    }
    return false;
  }

  private write(): void {
    this.stale = false;
    this.written = { ...(this.lamps ?? {}) };
    if (!this.doc) return;
    this.out.write(this.heads.map((f) => {
      const head = f.properties!.head as string;
      const lamp = this.lamps?.[head] ?? -1;
      const key = `${head}#${lamp}`;
      let v = this.variants.get(key);
      if (!v) {
        v = { type: 'Feature', geometry: f.geometry, properties: { ...f.properties, lamp } };
        this.variants.set(key, v);
      }
      return v;
    }));
  }
}
