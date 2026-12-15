import { useEffect, useState } from 'react';
import { pixelsPerMetre } from '../core/geometry/projection';
import { selectIsDirty, selectRoads, useAppStore } from '../state/store';

const TOOL_HINTS: Record<string, string> = {
  select: 'Click a road or junction to select it · Delete removes it',
  draw: 'Dot to dot: click points, double-click/Enter to finish, right-click undoes a point · Free draw: drag · Esc cancels',
  edit: 'Drag points · drag midpoints to insert · right-click a point to delete · drag the road to move it',
  remove: 'Whole: click a road · Section: click start and end · Brush: drag, [ ] resize',
  junction: 'Click where roads cross or meet to join them',
  bridge: 'Click a designed road at a crossing to bridge it · Shift-click for a tunnel',
};

export function StatusBar() {
  const cursor = useAppStore((s) => s.cursor);
  const view = useAppStore((s) => s.view);
  const tool = useAppStore((s) => s.tool);
  const roadCount = useAppStore((s) => selectRoads(s).length);
  const dirty = useAppStore(selectIsDirty);
  const savedAt = useAppStore((s) => s.project.savedAt);
  const junctionCount = useAppStore((s) => s.history.present.junctions.length);
  const busy = useAppStore((s) => s.busy);
  const notice = useAppStore((s) => s.notice);
  const [visibleNotice, setVisibleNotice] = useState(notice);

  useEffect(() => {
    setVisibleNotice(notice);
    if (!notice) return;
    const t = setTimeout(() => setVisibleNotice(null), notice.kind === 'error' ? 8000 : 4000);
    return () => clearTimeout(t);
  }, [notice]);

  const mpp = view ? 1 / pixelsPerMetre(view.zoom, view.center[1]) : null;

  return (
    <footer className="statusbar">
      <span className="sb-item mono" data-testid="cursor-coords">
        {cursor ? `${cursor[1].toFixed(6)}, ${cursor[0].toFixed(6)}` : '—'}
      </span>
      <span className="sb-item mono" data-testid="zoom">{view ? `z ${view.zoom.toFixed(2)}` : ''}</span>
      <span className="sb-item mono">{mpp ? `${mpp < 1 ? mpp.toFixed(3) : mpp.toFixed(1)} m/px` : ''}</span>
      <span className="sb-item hint">{TOOL_HINTS[tool] ?? ''}</span>
      <span className="sb-spacer" />
      {busy && <span className="sb-item busy" data-testid="busy"><span className="spinner" />{busy}</span>}
      {visibleNotice && (
        <span className={`sb-item notice ${visibleNotice.kind}`} data-testid="notice">{visibleNotice.text}</span>
      )}
      <span className="sb-item" data-testid="road-count">{roadCount} road{roadCount === 1 ? '' : 's'}</span>
      <span className="sb-item" data-testid="junction-count">{junctionCount} junction{junctionCount === 1 ? '' : 's'}</span>
      <span className="sb-item">{dirty ? 'Unsaved changes' : savedAt ? 'Saved' : 'New project'}</span>
    </footer>
  );
}
