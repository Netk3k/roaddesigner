import { ROAD_CLASS_LABELS } from '../../core/roadPresets';
import type { RoadClass } from '../../core/types';
import { restoreRealRoad } from '../../map/designOps';
import { getMapController } from '../../map/mapRegistry';
import { selectJunctions, selectRoads, useAppStore } from '../../state/store';
import { RoadPlate, RoadSwatch, roadKindLabel } from '../roadVisuals';

export function ProjectOverview() {
  const roads = useAppStore(selectRoads);
  const junctions = useAppStore(selectJunctions);
  const edits = useAppStore((s) => s.history.present.osmEdits);
  const selectRoad = useAppStore((s) => s.selectRoad);
  const selectJunction = useAppStore((s) => s.selectJunction);
  return (
    <div className="panel-content">
      <div className="panel-head"><h2>Project</h2></div>
      <div className="group-title first">Designed roads ({roads.length})</div>
      {roads.length === 0 ? (
        <p className="help">No designed roads yet. Pick <strong>Draw</strong> (D) in the left toolbar and click on the map to start.</p>
      ) : (
        <ul className="road-list" data-testid="road-list">
          {roads.map((r) => (
            <li key={r.id}>
              <button onClick={() => { selectRoad(r.id); getMapController()?.fitRoads([r]); }}>
                <RoadSwatch p={r.properties} />
                <span className="road-list-name">
                  <RoadPlate p={r.properties} />
                  {r.properties.name || (r.properties.ref ? '' : 'Unnamed road')}
                </span>
                <span className="road-list-meta">{roadKindLabel(r.properties)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {junctions.length > 0 && (
        <>
          <div className="group-title">Junctions ({junctions.length})</div>
          <ul className="road-list" data-testid="junction-list">
            {junctions.map((j, i) => (
              <li key={j.id}>
                <button onClick={() => { selectJunction(j.id); getMapController()?.flyTo(j.position, 18.5); }}>
                  <span className="road-list-name">{j.name || `Junction ${i + 1}`}</span>
                  <span className="road-list-meta">{j.control.replace('-', ' ')}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}

      {edits.length > 0 && (
        <>
          <div className="group-title">Real-world roads removed ({edits.length})</div>
          <ul className="road-list" data-testid="osm-edit-list">
            {edits.map((e) => {
              const label = e.attributes.name || e.attributes.ref || ROAD_CLASS_LABELS[e.attributes.class as RoadClass] || e.attributes.class;
              const whole = e.remaining.length === 0;
              const firstPoint = e.original[0]?.[Math.floor((e.original[0]?.length ?? 1) / 2)];
              return (
                <li key={e.osmId} className="edit-row">
                  <button onClick={() => firstPoint && getMapController()?.flyTo(firstPoint, 17)}>
                    <span className="road-list-name">{label}</span>
                    <span className="road-list-meta">{whole ? 'removed' : 'part removed'}</span>
                  </button>
                  <button className="btn small" data-testid={`restore-osm-${e.osmId}`} title="Put the real road back" onClick={() => restoreRealRoad(e.osmId)}>Restore</button>
                </li>
              );
            })}
          </ul>
        </>
      )}

      <p className="help subtle">
        Designed roads and edits are stored separately from OpenStreetMap data. Widths are drawn to real-world scale at every zoom level.
      </p>
    </div>
  );
}
