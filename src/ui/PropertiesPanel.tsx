import { selectSelectedJunction, selectSelectedRoad, useAppStore } from '../state/store';
import { JunctionPanel } from './panels/JunctionPanel';
import { OsmRoadPanel } from './panels/OsmRoadPanel';
import { ProjectOverview } from './panels/Overview';
import { RoadPanel } from './panels/RoadPanel';
import { DrawOptions, RemoveOptions, RoundaboutOptions, ToolHelp } from './panels/ToolOptions';

/** Right-hand panel: options for the active tool, then the current selection. */
export function PropertiesPanel() {
  const road = useAppStore(selectSelectedRoad);
  const junction = useAppStore(selectSelectedJunction);
  const tool = useAppStore((s) => s.tool);
  const osm = useAppStore((s) => s.selectedOsm);

  const selection = junction ? <JunctionPanel junction={junction} /> : road ? <RoadPanel road={road} title={tool === 'draw' ? 'Last drawn road' : undefined} />
    : osm && tool === 'select' ? <OsmRoadPanel key={`${osm.osmId}:${osm.at.join(',')}`} pick={osm} /> : null;

  return (
    <aside className="panel" data-testid="properties-panel">
      {tool === 'draw' && <DrawOptions />}
      {tool === 'remove' && <RemoveOptions />}
      {tool === 'roundabout' && <RoundaboutOptions />}
      {tool === 'edit' && !selection && (
        <ToolHelp title="Edit road">
          Click a designed road to edit it. Drag white handles to move points, drag blue midpoints to add a point,
          double-click or right-click a point to delete it, and drag the road itself to move it. Drag a junction handle to move the junction.
        </ToolHelp>
      )}
      {tool === 'junction' && !selection && (
        <ToolHelp title="Create junction">
          Click where roads cross or meet – designed or real-world – to join them in a junction. Then choose priority,
          signals or roundabout and shape each corner in this panel.
        </ToolHelp>
      )}
      {tool === 'bridge' && (
        <ToolHelp title="Bridge / tunnel">
          Click a designed road where it crosses another road to carry it over on a bridge (hold <kbd>Shift</kbd> for a tunnel).
          The crossing stops being a junction. Spans can be fine-tuned in the road's properties.
        </ToolHelp>
      )}
      {selection ?? (tool === 'select' || tool === 'remove' ? <ProjectOverview /> : null)}
    </aside>
  );
}
