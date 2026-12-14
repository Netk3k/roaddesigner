import { useEffect, useState } from 'react';
import { pixelsPerMetre } from '../core/geometry/projection';
import { selectIsDirty, selectRoads, useAppStore } from '../state/store';

const TOOL_HINTS: Record<string, string> = {
  select: 'Click a custom road to select it · Delete removes it',
  draw: 'Click to add points · Double-click or Enter to finish · Esc to cancel',
  delete: 'Click a custom road to delete it',
};

export function StatusBar() {
  const cursor = useAppStore((s) => s.cursor);
  const view = useAppStore((s) => s.view);
  const tool = useAppStore((s) => s.tool);
  const roadCount = useAppStore((s) => selectRoads(s).length);
  const dirty = useAppStore(selectIsDirty);
  const savedAt = useAppStore((s) => s.project.savedAt);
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
      {visibleNotice && (
        <span className={`sb-item notice ${visibleNotice.kind}`} data-testid="notice">{visibleNotice.text}</span>
      )}
      <span className="sb-item" data-testid="road-count">{roadCount} road{roadCount === 1 ? '' : 's'}</span>
      <span className="sb-item">{dirty ? 'Unsaved changes' : savedAt ? 'Saved' : 'New project'}</span>
    </footer>
  );
}
