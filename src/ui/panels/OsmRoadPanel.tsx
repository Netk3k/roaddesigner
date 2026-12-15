import { useEffect, useState } from 'react';
import { ROAD_PRESETS } from '../../core/roadPresets';
import type { OsmRoadAttributes } from '../../core/types';
import { roadTypeForOsm } from '../../core/network/upgradeRoad';
import { removeWholeOsmRoad, upgradeOsmRoad } from '../../map/designOps';
import { getMapController } from '../../map/mapRegistry';
import { osmWayLines } from '../../map/osm';
import { useAppStore, type SelectedOsm } from '../../state/store';

/** A real-world road picked with the select tool: upgrade it to a designed road, or remove it. */
export function OsmRoadPanel({ pick }: { pick: SelectedOsm }) {
  const busy = useAppStore((s) => s.busy);
  // The clicked map feature carries only the class: load the way for its name and number.
  const [full, setFull] = useState<OsmRoadAttributes | null>(null);
  useEffect(() => {
    const map = getMapController()?.map;
    if (!map) return;
    let live = true;
    osmWayLines(map, useAppStore.getState().history.present, pick.osmId, pick.at)
      .then((w) => { if (live && w) setFull(w.attributes); })
      .catch(() => {});
    return () => { live = false; };
  }, [pick.osmId, pick.at]);
  const a = full ?? pick.attributes;
  const type = ROAD_PRESETS[roadTypeForOsm(a)];
  const name = [a.ref, a.name].filter(Boolean).join(' ') || 'Unnamed road';

  const upgrade = () => {
    const map = getMapController()?.map;
    if (map) void upgradeOsmRoad(map, pick.osmId, pick.at);
  };
  const remove = () => {
    const map = getMapController()?.map;
    if (!map) return;
    useAppStore.getState().selectOsm(null);
    void removeWholeOsmRoad(map, { osmId: pick.osmId, attributes: a }, pick.at);
  };

  return (
    <div className="panel-content" data-testid="osm-road-panel">
      <div className="panel-head">
        <h2>Real road</h2>
      </div>
      <p className="help" data-testid="osm-road-name">{name} <span className="dim">· {a.class}{a.oneway ? ' · one-way' : ''}</span></p>
      <p className="help subtle">
        Upgrade turns this stretch into a designed {type.label.toLowerCase()} that replaces the real one, following
        the same course. Then change its class, lanes or make it dual in this panel; side roads stay joined.
      </p>
      <div className="panel-actions wrap">
        <button className="btn primary" data-testid="osm-upgrade" disabled={!!busy} onClick={upgrade}>⬆ Upgrade this road</button>
        <button className="btn danger" data-testid="osm-remove" disabled={!!busy} onClick={remove}>Remove</button>
      </div>
    </div>
  );
}
