import { PLATE_DESIGNS, plateFor, type Plate } from '../core/network/plates';
import { mapColour } from '../core/osmRoadClasses';
import { ROAD_PRESETS } from '../core/roadPresets';
import type { RoadProperties } from '../core/types';
import { useAppStore } from '../state/store';

/** The colour a road is drawn in on the map right now (class colour, or its design colour). */
export function useRoadColour(p: Pick<RoadProperties, 'roadClass' | 'colour'>): string {
  const style = useAppStore((s) => s.mapOptions.customRoadStyle);
  return style === 'design' ? p.colour : mapColour(p.roadClass);
}

/** Small swatch in the road's map colour; a dual carriageway shows two carriageways. */
export function RoadSwatch({ p }: { p: Pick<RoadProperties, 'roadClass' | 'colour' | 'dual'> }) {
  const colour = useRoadColour(p);
  return p.dual
    ? <span className="swatch dual" style={{ background: `linear-gradient(${colour} 0 40%, transparent 40% 60%, ${colour} 60%)` }} />
    : <span className="swatch" style={{ background: colour }} />;
}

/** A road number drawn as its UK sign plate. */
export function PlateChip({ text, plate }: { text: string; plate: Plate }) {
  const d = PLATE_DESIGNS[plate];
  return (
    <span className="ref-chip" data-plate={plate} style={{ background: d.background, color: d.text, boxShadow: `inset 0 0 0 1px ${d.border}` }}>
      {text}
    </span>
  );
}

export function RoadPlate({ p }: { p: Pick<RoadProperties, 'ref' | 'plate' | 'roadClass'> }) {
  if (!p.ref.trim()) return null;
  return <PlateChip text={p.ref.trim()} plate={plateFor(p)} />;
}

/** "A road – primary route · dual", "Slip road", … (the names used when placing roads). */
export function roadKindLabel(p: Pick<RoadProperties, 'roadType' | 'dual' | 'ramp'>): string {
  const type = ROAD_PRESETS[p.roadType].label;
  return p.ramp ? type : `${type} · ${p.dual ? 'dual' : 'single'}`;
}
