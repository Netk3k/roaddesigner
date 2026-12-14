import { roadCentreline } from '../core/geometry/curve';
import { formatLength, lineLength } from '../core/geometry/measure';
import { ROAD_PRESETS, ROAD_TYPE_ORDER, createRoadProperties } from '../core/roadPresets';
import type { Road, RoadTypeId } from '../core/types';
import { getMapController } from '../map/mapRegistry';
import { selectRoads, selectSelectedRoad, useAppStore } from '../state/store';
import { Field, NumberInput } from './fields';

export function PropertiesPanel() {
  const road = useAppStore(selectSelectedRoad);
  const tool = useAppStore((s) => s.tool);
  return (
    <aside className="panel" data-testid="properties-panel">
      {tool === 'draw' ? (
        <>
          <DrawPresets />
          {road && <RoadProperties road={road} title="Last drawn road" />}
        </>
      ) : road ? (
        <RoadProperties road={road} />
      ) : (
        <ProjectOverview />
      )}
    </aside>
  );
}

function RoadProperties({ road, title = 'Road properties' }: { road: Road; title?: string }) {
  const update = useAppStore((s) => s.updateRoad);
  const del = useAppStore((s) => s.deleteRoad);
  const p = road.properties;
  const set = (patch: Parameters<typeof update>[1], key?: string) => update(road.id, patch, key);
  const length = lineLength(roadCentreline(road.controlPoints, p.curved));

  return (
    <div className="panel-content">
      <div className="panel-head">
        <span className="swatch" style={{ background: p.colour }} />
        <h2>{title}</h2>
      </div>

      <Field label="Name">
        <input data-testid="prop-name" value={p.name} onChange={(e) => set({ name: e.target.value }, 'name')} />
      </Field>
      <Field label="Road type">
        <select data-testid="prop-type" value={p.roadType} onChange={(e) => set({ roadType: e.target.value as RoadTypeId })}>
          {ROAD_TYPE_ORDER.map((t) => <option key={t} value={t}>{ROAD_PRESETS[t].label}</option>)}
        </select>
      </Field>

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
        <Field label="Central reserve">
          <NumberInput value={p.medianWidth} min={0} max={30} step={0.1} unit="m" onChange={(v) => set({ medianWidth: v }, 'median')} />
        </Field>
      </div>

      <div className="group-title">Width</div>
      <div className="grid2">
        <Field label="Road width">
          <NumberInput testId="prop-width" value={p.width} min={1} max={120} step={0.1} unit="m" onChange={(v) => set({ width: v }, 'width')} />
        </Field>
        <Field label="Mode">
          <label className="check inline">
            <input
              type="checkbox"
              data-testid="prop-width-auto"
              checked={p.widthMode === 'auto'}
              onChange={(e) => set({ widthMode: e.target.checked ? 'auto' : 'manual' })}
            />
            From lanes
          </label>
        </Field>
      </div>

      <div className="group-title">Traffic</div>
      <div className="grid2">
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
        <Field label="Colour">
          <input type="color" data-testid="prop-colour" value={p.colour} onChange={(e) => set({ colour: e.target.value }, 'colour')} />
        </Field>
        <Field label="Alignment">
          <label className="check inline">
            <input type="checkbox" data-testid="prop-curved" checked={p.curved} onChange={(e) => set({ curved: e.target.checked })} />
            Curved
          </label>
        </Field>
      </div>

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

function DrawPresets() {
  const drawType = useAppStore((s) => s.drawType);
  const setDrawType = useAppStore((s) => s.setDrawType);
  const draft = useAppStore((s) => s.draft);
  return (
    <div className="panel-content">
      <div className="panel-head"><h2>Draw road</h2></div>
      <p className="help">
        Click on the map to place control points. <kbd>Double-click</kbd> or <kbd>Enter</kbd> to finish,{' '}
        <kbd>Backspace</kbd> removes the last point, <kbd>Esc</kbd> cancels.
      </p>
      {draft && (
        <div className="draft-info" data-testid="draft-info">
          {draft.pointCount} point{draft.pointCount === 1 ? '' : 's'} · {formatLength(draft.lengthMetres)}
          <button className="btn small" onClick={() => getMapController()?.finishDrawing()}>Finish</button>
        </div>
      )}
      <div className="group-title">Road type</div>
      <div className="preset-list">
        {ROAD_TYPE_ORDER.map((t) => {
          const pr = createRoadProperties(t);
          return (
            <button
              key={t}
              className={`preset ${drawType === t ? 'active' : ''}`}
              data-testid={`preset-${t}`}
              onClick={() => setDrawType(t)}
            >
              <span className="preset-bar" style={{ background: pr.colour, height: Math.max(4, pr.width / 2.2) }} />
              <span className="preset-text">
                <span className="preset-label">{ROAD_PRESETS[t].label}</span>
                <span className="preset-meta">
                  {pr.lanes} lane{pr.lanes > 1 ? 's' : ''} · {pr.width} m · {pr.speedLimit} {pr.speedUnit}
                </span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

function ProjectOverview() {
  const roads = useAppStore(selectRoads);
  const select = useAppStore((s) => s.selectRoad);
  return (
    <div className="panel-content">
      <div className="panel-head"><h2>Project roads</h2></div>
      {roads.length === 0 ? (
        <p className="help">
          No custom roads yet. Pick <strong>Draw road</strong> (D) in the left toolbar and click on the map to start.
        </p>
      ) : (
        <ul className="road-list" data-testid="road-list">
          {roads.map((r) => (
            <li key={r.id}>
              <button
                onClick={() => {
                  select(r.id);
                  getMapController()?.fitRoads([r]);
                }}
              >
                <span className="swatch" style={{ background: r.properties.colour }} />
                <span className="road-list-name">{r.properties.name || 'Unnamed road'}</span>
                <span className="road-list-meta">{ROAD_PRESETS[r.properties.roadType].label}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <p className="help subtle">
        Custom roads are stored separately from OpenStreetMap data. Widths are drawn to real-world scale at every zoom level.
      </p>
    </div>
  );
}

function fmt(p: [number, number] | undefined): string {
  return p ? `${p[1].toFixed(6)}, ${p[0].toFixed(6)}` : '–';
}
