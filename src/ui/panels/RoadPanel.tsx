import { formatLength } from '../../core/geometry/measure';
import { roadGeometry } from '../../core/network/roadGeometry';
import { isNumberedClass } from '../../core/network/roadNumbers';
import { addStructure, reverseRoadInDocument } from '../../core/network/roadOps';
import { autoReserveSurface } from '../../core/network/roadBands';
import { ROAD_CLASS_LABELS, ROAD_CLASS_ORDER, ROAD_PRESETS, ROAD_TYPE_ORDER, canBeDual } from '../../core/roadPresets';
import type { LaneChange, Road, RoadClass, RoadTypeId, StructureSpan } from '../../core/types';
import { canChangeLanes, defaultLaneChange } from '../../core/network/laneLayout';
import { newId } from '../../core/id';
import { suggestRoadRef } from '../../map/designOps';
import { getMapController } from '../../map/mapRegistry';
import { useAppStore } from '../../state/store';
import { PLATE_DESIGNS, PLATE_ORDER, allowedPlates, autoPlate, type Plate } from '../../core/network/plates';
import type { PlateStyle, RoadProperties } from '../../core/types';
import { Check, Field, NumberInput, Segmented } from '../fields';
import { PlateChip, RoadSwatch } from '../roadVisuals';

export function RoadPanel({ road, title = 'Road properties' }: { road: Road; title?: string }) {
  const update = useAppStore((s) => s.updateRoad);
  const replace = useAppStore((s) => s.replaceRoad);
  const del = useAppStore((s) => s.deleteRoad);
  const p = road.properties;
  const set = (patch: Parameters<typeof update>[1], key?: string) => update(road.id, patch, key);
  const length = roadGeometry(road).length;

  const suggest = () => {
    const ctl = getMapController();
    if (ctl) set({ ref: suggestRoadRef(ctl.map, road.id) });
  };

  return (
    <div className="panel-content" data-testid="road-panel">
      <div className="panel-head">
        <RoadSwatch p={p} />
        <h2>{title}</h2>
      </div>

      <div className="grid2">
        <Field label="Road number" hint={isNumberedClass(p.roadClass) ? 'Shown as a shield' : undefined}>
          <span className="input-with-btn">
            <input data-testid="prop-ref" value={p.ref} placeholder="e.g. A38" onChange={(e) => set({ ref: e.target.value.toUpperCase() }, 'ref')} />
            <button type="button" className="btn small" data-testid="prop-ref-suggest" title="Suggest a number that fits the local numbering" onClick={suggest}>Auto</button>
          </span>
        </Field>
        <Field label="Name" hint="Shown along the road">
          <input data-testid="prop-name" value={p.name} onChange={(e) => set({ name: e.target.value }, 'name')} />
        </Field>
      </div>
      <PlatePicker p={p} onChange={(plate) => set({ plate })} />
      <Field label="Carriageways">
        <Segmented<'single' | 'dual'>
          testId="prop-carriageway"
          value={p.dual ? 'dual' : 'single'}
          options={[
            { value: 'single', label: 'Single', title: 'One two-way carriageway' },
            { value: 'dual', label: 'Dual', title: 'Two parallel one-way carriageways with a central reserve' },
          ]}
          onChange={(v) => canBeDual(p.roadType) && set({ dual: v === 'dual' })}
        />
      </Field>
      <div className="grid2">
        <Field label="Road type">
          <select data-testid="prop-type" value={p.roadType} onChange={(e) => set({ roadType: e.target.value as RoadTypeId })}>
            {ROAD_TYPE_ORDER.map((t) => <option key={t} value={t}>{ROAD_PRESETS[t].label}</option>)}
          </select>
        </Field>
        <Field label="Map class">
          <select data-testid="prop-class" value={p.roadClass} onChange={(e) => set({ roadClass: e.target.value as RoadClass })}>
            {ROAD_CLASS_ORDER.map((c) => <option key={c} value={c}>{ROAD_CLASS_LABELS[c]}</option>)}
          </select>
        </Field>
      </div>
      <div className="grid2">
        <Check checked={p.oneway && !p.dual} disabled={p.dual} onChange={(oneway) => set({ oneway })} testId="prop-oneway">One-way</Check>
        <Check checked={p.ramp} onChange={(ramp) => set({ ramp })} testId="prop-ramp">Slip / link road</Check>
      </div>
      {p.oneway && !p.dual && (
        <button type="button" className="btn small" data-testid="prop-reverse" title="Traffic runs the other way along this road"
          onClick={() => useAppStore.getState().applyDoc((d) => reverseRoadInDocument(d, road.id))}>
          ⇄ Reverse direction
        </button>
      )}

      <div className="group-title">Lane configuration</div>
      <div className="grid2">
        <Field label="Lanes (total)">
          <NumberInput testId="prop-lanes" value={p.lanes} min={1} max={16} step={1} onChange={(v) => set({ lanes: Math.round(v) }, 'lanes')} />
        </Field>
        <Field label="Lane width">
          <NumberInput testId="prop-lane-width" value={p.laneWidth} min={2} max={6} step={0.05} unit="m" onChange={(v) => set({ laneWidth: v }, 'laneWidth')} />
        </Field>
        <Field label="Shoulders / strips">
          <NumberInput value={p.shoulderWidth} min={0} max={20} step={0.1} unit="m" onChange={(v) => set({ shoulderWidth: v }, 'shoulder')} />
        </Field>
        {p.dual && (
          <Field label="Central reserve">
            <NumberInput testId="prop-reserve" value={p.medianWidth} min={0.5} max={60} step={0.1} unit="m" onChange={(v) => set({ medianWidth: v }, 'median')} />
          </Field>
        )}
        {p.dual && (
          <Field label="Reserve surface" hint="Drawn when zoomed right in">
            <select data-testid="prop-reserve-surface" value={p.reserveSurface ?? 'auto'}
              onChange={(e) => set({ reserveSurface: e.target.value === 'auto' ? undefined : (e.target.value as 'grass' | 'paved') })}>
              <option value="auto">Auto ({autoReserveSurface(p)})</option>
              <option value="grass">Grass</option>
              <option value="paved">Paved</option>
            </select>
          </Field>
        )}
      </div>

      <div className="group-title">Width &amp; traffic</div>
      <div className="grid2">
        <Field label="Road width">
          <NumberInput testId="prop-width" value={p.width} min={1} max={120} step={0.1} unit="m" onChange={(v) => set({ width: v }, 'width')} />
        </Field>
        <Field label="Mode">
          <label className="check inline">
            <input type="checkbox" data-testid="prop-width-auto" checked={p.widthMode === 'auto'} onChange={(e) => set({ widthMode: e.target.checked ? 'auto' : 'manual' })} />
            From lanes
          </label>
        </Field>
        <Field label="Speed limit">
          <NumberInput testId="prop-speed" value={p.speedLimit} min={5} max={200} step={5} onChange={(v) => set({ speedLimit: v }, 'speed')} />
        </Field>
        <Field label="Unit">
          <select value={p.speedUnit} onChange={(e) => set({ speedUnit: e.target.value as 'mph' | 'km/h' })}>
            <option value="mph">mph</option>
            <option value="km/h">km/h</option>
          </select>
        </Field>
      </div>

      <div className="group-title">Appearance &amp; geometry</div>
      <div className="grid2">
        <Field label="Design colour">
          <input type="color" data-testid="prop-colour" value={p.colour} onChange={(e) => set({ colour: e.target.value }, 'colour')} />
        </Field>
        <Field label="Alignment">
          <label className="check inline">
            <input type="checkbox" data-testid="prop-curved" checked={p.curved} onChange={(e) => set({ curved: e.target.checked })} />
            Smooth curves
          </label>
        </Field>
      </div>

      <LaneChanges road={road} length={length} onChange={(laneChanges, key) => replace({ ...road, laneChanges }, key)} />

      <Structures road={road} length={length} onChange={(structures, key) => replace({ ...road, structures }, key)} />

      <dl className="readout">
        <dt>Length</dt><dd data-testid="prop-length">{formatLength(length)}</dd>
        <dt>Control points</dt><dd>{road.controlPoints.length}</dd>
        <dt>Start</dt><dd>{fmt(road.controlPoints[0])}</dd>
        <dt>End</dt><dd>{fmt(road.controlPoints[road.controlPoints.length - 1])}</dd>
      </dl>

      <div className="panel-actions">
        <button className="btn" onClick={() => getMapController()?.fitRoads([road])}>Zoom to road</button>
        <button className="btn danger" data-testid="delete-road" onClick={() => del(road.id)}>Delete road</button>
      </div>
    </div>
  );
}

function Structures({ road, length, onChange }: { road: Road; length: number; onChange(s: StructureSpan[], key?: string): void }) {
  const spans = [...road.structures].sort((a, b) => a.from - b.from);
  const patch = (id: string, p: Partial<StructureSpan>) =>
    onChange(road.structures.map((s) => (s.id === id ? { ...s, ...p } : s)), `${road.id}:span:${id}`);
  const addMiddle = () => {
    const mid = length / 2;
    onChange(addStructure(road, 'bridge', mid - 15, mid + 15).structures);
  };
  return (
    <>
      <div className="group-title">Bridges &amp; tunnels</div>
      {spans.length === 0 && <p className="help subtle">None. Use the Bridge tool (B) on a crossing, or add one here.</p>}
      {spans.map((s) => (
        <div className="span-row" key={s.id} data-testid="structure-row">
          <select value={s.kind} onChange={(e) => patch(s.id, { kind: e.target.value as StructureSpan['kind'] })}>
            <option value="bridge">Bridge</option>
            <option value="tunnel">Tunnel</option>
          </select>
          <NumberInput value={round(s.from)} min={0} max={Math.max(0, s.to - 1)} step={1} unit="m" onChange={(from) => patch(s.id, { from })} />
          <NumberInput value={round(s.to)} min={s.from + 1} max={round(length)} step={1} unit="m" onChange={(to) => patch(s.id, { to })} />
          <button className="btn small danger" title="Remove (road returns to ground level)" onClick={() => onChange(road.structures.filter((x) => x.id !== s.id))}>×</button>
        </div>
      ))}
      <button className="btn small" onClick={addMiddle}>Add bridge mid-road</button>
    </>
  );
}

/**
 * Lanes gained and dropped along the road: where (from the road's first
 * point), which way's traffic, on which side and over how long a taper.
 */
function LaneChanges({ road, length, onChange }: { road: Road; length: number; onChange(c: LaneChange[], key?: string): void }) {
  const p = road.properties;
  if (!canChangeLanes(p)) return null;
  const changes = road.laneChanges ?? [];
  const oneWay = p.oneway && !p.dual;
  const patch = (id: string, q: Partial<LaneChange>) =>
    onChange(changes.map((c) => (c.id === id ? { ...c, ...q } : c)), `${road.id}:lanes:${id}`);
  const add = () => onChange([...changes, defaultLaneChange(road, length, newId('lane'))]);
  return (
    <>
      <div className="group-title">Lane changes</div>
      {changes.length === 0 && <p className="help subtle">None. Add a climbing lane, or end a lane before a junction.</p>}
      {changes.map((c) => (
        <div className="lane-row" key={c.id} data-testid="lane-change-row">
          <select data-testid="lane-change-delta" value={c.delta} onChange={(e) => patch(c.id, { delta: Number(e.target.value) as 1 | -1 })}>
            <option value={1}>Lane added</option>
            <option value={-1}>Lane ends</option>
          </select>
          <select data-testid="lane-change-side" value={c.side} title="Nearside: beside the verge; offside: beside the centre line or reserve" onChange={(e) => patch(c.id, { side: e.target.value as LaneChange['side'] })}>
            <option value="nearside">Nearside</option>
            <option value="offside">Offside</option>
          </select>
          {!oneWay && (
            <select data-testid="lane-change-dir" value={c.dir} title="Which way's traffic" onChange={(e) => patch(c.id, { dir: e.target.value as LaneChange['dir'] })}>
              <option value="forward">{p.dual ? 'Left carriageway' : 'Drawn direction'} →</option>
              <option value="backward">← {p.dual ? 'Right carriageway' : 'Other direction'}</option>
            </select>
          )}
          <label className="lane-num" title="Where the taper starts, as that traffic meets it (metres from the road's first point)">
            at <NumberInput testId="lane-change-at" value={round(c.at)} min={0} max={round(length)} step={5} unit="m" onChange={(at) => patch(c.id, { at })} />
          </label>
          <label className="lane-num" title="Length of the taper">
            over <NumberInput testId="lane-change-taper" value={round(c.taper)} min={5} max={500} step={5} unit="m" onChange={(taper) => patch(c.id, { taper })} />
          </label>
          <button className="btn small danger" title="Remove" onClick={() => onChange(changes.filter((x) => x.id !== c.id))}>×</button>
        </div>
      ))}
      <button className="btn small" data-testid="lane-change-add" onClick={add}>Add lane change</button>
    </>
  );
}

const round = (n: number) => Math.round(n * 10) / 10;

function fmt(p: [number, number] | undefined): string {
  return p ? `${p[1].toFixed(6)}, ${p[0].toFixed(6)}` : '–';
}

/**
 * Number plate choice, previewed in UK sign colours. Options the sign rules
 * don't allow for this number (e.g. a green plate on a B road) are disabled.
 */
function PlatePicker({ p, onChange }: { p: RoadProperties; onChange(plate: PlateStyle): void }) {
  const ref = p.ref.trim();
  const allowed = allowedPlates(ref);
  const sample = (plate: Plate) => ref || (plate === 'motorway' ? 'M00' : plate === 'primary' ? 'A00' : 'B000');
  const options: { value: PlateStyle; plate: Plate; label: string }[] = [
    { value: 'auto', plate: autoPlate(ref, p.roadClass), label: 'Auto' },
    ...PLATE_ORDER.map((plate) => ({ value: plate as PlateStyle, plate, label: PLATE_DESIGNS[plate].label })),
  ];
  return (
    <Field label="Number plate" hint={ref ? 'UK sign colours' : 'Add a road number to show a plate'}>
      <div className="plate-picker" role="radiogroup">
        {options.map((o) => {
          const ok = o.value === 'auto' || allowed.includes(o.plate);
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={p.plate === o.value}
              className={p.plate === o.value ? 'active' : ''}
              disabled={!ok}
              title={ok ? PLATE_DESIGNS[o.plate].label : `Not allowed for ${ref} under UK sign rules`}
              data-testid={`plate-${o.value}`}
              onClick={() => onChange(o.value)}
            >
              <PlateChip text={sample(o.plate)} plate={o.plate} />
              <span>{o.label}</span>
            </button>
          );
        })}
      </div>
    </Field>
  );
}
