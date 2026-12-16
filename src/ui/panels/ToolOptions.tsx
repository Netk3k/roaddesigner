import { formatLength } from '../../core/geometry/measure';
import type { Plate } from '../../core/network/plates';
import { ROAD_CLASS_LABELS, ROAD_CLASS_ORDER, ROAD_PRESETS, ROAD_TYPE_ORDER, canBeDual, createRoadProperties, reserveWidth } from '../../core/roadPresets';
import type { RoadClass, RoadProperties, RoadTypeId } from '../../core/types';
import { getMapController } from '../../map/mapRegistry';
import { useAppStore, type CrossingMode, type DrawMode, type RemoveMode } from '../../state/store';
import { Check, Field, NumberInput, Segmented } from '../fields';
import { PlateChip, useRoadColour } from '../roadVisuals';

export function DrawOptions() {
  const o = useAppStore((s) => s.toolOptions);
  const set = useAppStore((s) => s.setToolOptions);
  const draft = useAppStore((s) => s.draft);
  const drawType = useAppStore((s) => s.drawType);
  return (
    <div className="panel-content">
      <div className="panel-head"><h2>Draw road</h2></div>
      <Segmented<DrawMode>
        testId="draw-mode"
        value={o.drawMode}
        onChange={(drawMode) => set({ drawMode })}
        options={[
          { value: 'dot', label: 'Dot to dot', title: 'Click points; corners are smoothed into curves' },
          { value: 'freehand', label: 'Free draw', title: 'Drag to sketch the road; it is simplified and smoothed' },
        ]}
      />
      <p className="help">
        {o.drawMode === 'dot' ? (
          <>Click to place points. <kbd>Double-click</kbd> or <kbd>Enter</kbd> finishes, <kbd>Right-click</kbd> or <kbd>Backspace</kbd> removes the last point, <kbd>Esc</kbd> cancels.</>
        ) : (
          <>Press and drag to sketch the road; release to finish. The line is simplified and smoothed into a flowing alignment.</>
        )}
      </p>
      {draft && (
        <div className="draft-info" data-testid="draft-info">
          {draft.pointCount} point{draft.pointCount === 1 ? '' : 's'} · {formatLength(draft.lengthMetres)}
          <button className="btn small" onClick={() => getMapController()?.finishDrawing()}>Finish</button>
        </div>
      )}
      <Check testId="opt-smooth" checked={o.smooth || o.drawMode === 'freehand'} disabled={o.drawMode === 'freehand'} onChange={(smooth) => set({ smooth })}>
        Smooth corners into curves
      </Check>
      <Check testId="opt-snap" checked={o.snap} onChange={(snap) => set({ snap })}>
        Snap ends to roads &amp; make junctions
      </Check>
      <Check testId="opt-autonumber" checked={o.autoNumber} onChange={(autoNumber) => set({ autoNumber })}>
        Auto road number (matches local numbering)
      </Check>
      {!ROAD_PRESETS[drawType].defaults.ramp && o.snap && (
        <p className="field-hint" data-testid="dual-join-hint">
          Ending on a dual carriageway: end <b>between</b> the carriageways to join both (a junction, or where a dual
          road becomes single); end <b>on one carriageway</b> to join only that one, left in / left out (link roads,
          trumpet interchanges).
        </p>
      )}
      <Field label="Where the new road crosses other roads">
        <select data-testid="opt-crossing" value={o.crossingMode} onChange={(e) => set({ crossingMode: e.target.value as CrossingMode })}>
          <option value="bridge">Bridge over them</option>
          <option value="tunnel">Tunnel / underpass beneath them</option>
          <option value="junction">Make junctions</option>
          <option value="none">Do nothing (decide later)</option>
        </select>
      </Field>
      <RoadTypePicker />
    </div>
  );
}

/** Preset preview in the map colour of its class, drawn to relative width; duals as two carriageways. */
function PresetBar({ p }: { p: RoadProperties }) {
  const colour = useRoadColour(p);
  const h = Math.max(4, p.width / 2.2);
  if (!p.dual) return <span className="preset-bar" style={{ background: colour, height: h }} />;
  const gap = Math.max(2, (reserveWidth(p) / p.width) * h);
  return (
    <span className="preset-bar dual" style={{ height: h }}>
      <span style={{ background: colour }} /><span style={{ height: gap }} /><span style={{ background: colour }} />
    </span>
  );
}

/** Sample number plate for the types that carry road numbers. */
const TYPE_PLATES: Partial<Record<RoadTypeId, { text: string; plate: Plate }>> = {
  motorway: { text: 'M', plate: 'motorway' },
  'a-primary': { text: 'A', plate: 'primary' },
  'a-road': { text: 'A', plate: 'non-primary' },
  'b-road': { text: 'B', plate: 'non-primary' },
};

function RoadTypePicker() {
  const drawType = useAppStore((s) => s.drawType);
  const setDrawType = useAppStore((s) => s.setDrawType);
  const dual = useAppStore((s) => s.toolOptions.dual);
  const set = useAppStore((s) => s.setToolOptions);
  const dualOk = canBeDual(drawType);
  return (
    <>
      <div className="group-title">Road type</div>
      <Segmented<'single' | 'dual'>
        testId="draw-carriageway"
        value={dual && dualOk ? 'dual' : 'single'}
        onChange={(v) => dualOk && set({ dual: v === 'dual' })}
        options={[
          { value: 'single', label: 'Single carriageway', title: 'One two-way carriageway' },
          { value: 'dual', label: 'Dual carriageway', title: dualOk ? 'Two parallel one-way carriageways' : 'This road type is single only' },
        ]}
      />
      <div className="preset-list">
        {ROAD_TYPE_ORDER.map((t) => {
          const pr = createRoadProperties(t, '', '', t === drawType ? dual : undefined);
          const sample = TYPE_PLATES[t];
          return (
            <button key={t} className={`preset ${drawType === t ? 'active' : ''}`} data-testid={`preset-${t}`} onClick={() => setDrawType(t)}>
              <PresetBar p={pr} />
              <span className="preset-text">
                <span className="preset-label">{ROAD_PRESETS[t].label}</span>
                <span className="preset-meta">
                  {pr.dual ? 'Dual' : 'Single'} · {pr.lanes} lane{pr.lanes > 1 ? 's' : ''} · {pr.width} m · {pr.speedLimit} {pr.speedUnit}
                </span>
              </span>
              {sample && <PlateChip text={sample.text} plate={sample.plate} />}
            </button>
          );
        })}
      </div>
    </>
  );
}

export function RemoveOptions() {
  const o = useAppStore((s) => s.toolOptions);
  const set = useAppStore((s) => s.setToolOptions);
  return (
    <div className="panel-content">
      <div className="panel-head"><h2>Remove roads</h2></div>
      <Segmented<RemoveMode>
        testId="remove-mode"
        value={o.removeMode}
        onChange={(removeMode) => set({ removeMode })}
        options={[
          { value: 'whole', label: 'Whole road' },
          { value: 'section', label: 'Section' },
          { value: 'brush', label: 'Brush' },
        ]}
      />
      <p className="help">
        {o.removeMode === 'whole' && 'Click any road – designed or real-world – to remove its whole length.'}
        {o.removeMode === 'section' && 'Click a road at the start of the section, then at the end. Only the part between is removed.'}
        {o.removeMode === 'brush' && <>Drag across roads to rub them out. <kbd>[</kbd> and <kbd>]</kbd> change the brush size. Map dragging is paused while brushing – zoom with the wheel or switch tool to pan.</>}
      </p>
      {o.removeMode === 'brush' && (
        <div className="grid2">
          <Field label="Brush radius">
            <NumberInput testId="opt-brush" value={o.brushRadius} min={2} max={250} step={1} unit="m" onChange={(brushRadius) => set({ brushRadius })} />
          </Field>
          <Field label="&nbsp;">
            <input type="range" min={2} max={250} step={1} value={o.brushRadius} onChange={(e) => set({ brushRadius: Number(e.target.value) })} />
          </Field>
        </div>
      )}
      <p className="help subtle">
        Real-world roads are never changed at source: removals are stored in your project and can be restored from the project overview (Select tool, nothing selected).
      </p>
    </div>
  );
}

export function RoundaboutOptions() {
  const o = useAppStore((s) => s.toolOptions);
  const set = useAppStore((s) => s.setToolOptions);
  return (
    <div className="panel-content" data-testid="roundabout-options">
      <div className="panel-head"><h2>Place roundabout</h2></div>
      <p className="help">
        Click anywhere to place a roundabout with no roads attached, then draw roads onto its ring to join them.
      </p>
      <div className="grid2">
        <Field label="Outer radius">
          <NumberInput testId="rb-opt-radius" value={o.roundaboutRadius} min={6} max={150} step={0.5} unit="m"
            onChange={(v) => set({ roundaboutRadius: v, roundaboutIsland: Math.min(o.roundaboutIsland, v - 3) })} />
        </Field>
        <Field label="Island radius">
          <NumberInput testId="rb-opt-island" value={o.roundaboutIsland} min={0.5} max={Math.max(1, o.roundaboutRadius - 3)} step={0.5} unit="m"
            onChange={(v) => set({ roundaboutIsland: v })} />
        </Field>
      </div>
      <Field label="Level">
        <Segmented<'ground' | 'overhead'>
          testId="rb-opt-level"
          value={o.roundaboutOverhead ? 'overhead' : 'ground'}
          onChange={(v) => set({ roundaboutOverhead: v === 'overhead' })}
          options={[
            { value: 'ground', label: 'Ground', title: 'At grade: every road across the circle joins it' },
            { value: 'overhead', label: 'Overhead', title: 'On a bridge over the road beneath (grade-separated interchange)' },
          ]}
        />
      </Field>
      <p className="help subtle">
        {o.roundaboutOverhead
          ? 'Overhead: the ring sits on a bridge over the road beneath, which carries on underneath. Draw slip roads onto the ring to make an interchange.'
          : 'Ground: roads that run across the circle are cut at the ring and join it as arms.'}
      </p>
      <Field label="Road class of the ring">
        <select data-testid="rb-opt-class" value={o.roundaboutClass} onChange={(e) => set({ roundaboutClass: e.target.value as RoadClass | 'auto' })}>
          <option value="auto">Same as the roads joining it</option>
          {ROAD_CLASS_ORDER.map((c) => <option key={c} value={c}>{ROAD_CLASS_LABELS[c]}</option>)}
        </select>
      </Field>
      {o.roundaboutOverhead && (
        <Check testId="rb-opt-grass" checked={!o.roundaboutOpen} onChange={(v) => set({ roundaboutOpen: !v })}>
          Grass island in the middle (off: open, the road beneath shows through)
        </Check>
      )}
    </div>
  );
}

export function ToolHelp({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="panel-content tool-help">
      <div className="panel-head"><h2>{title}</h2></div>
      <p className="help">{children}</p>
    </div>
  );
}
