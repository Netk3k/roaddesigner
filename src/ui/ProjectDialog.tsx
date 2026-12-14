import { useRef, useState } from 'react';
import { confirmDiscard, openFromBrowser, openProjectFile, projectStorage } from './projectActions';

export function ProjectDialog({ onClose }: { onClose(): void }) {
  const [list, setList] = useState(() => projectStorage.list());
  const fileRef = useRef<HTMLInputElement>(null);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-label="Load project" data-testid="load-dialog">
        <div className="modal-head">
          <h2>Load project</h2>
          <button className="icon-close" onClick={onClose} aria-label="Close">×</button>
        </div>
        <div className="modal-body">
          <div className="section-title">Saved in this browser</div>
          {list.length === 0 && <div className="empty">No saved projects yet. Use Save to store one.</div>}
          <ul className="project-list">
            {list.map((p) => (
              <li key={p.id}>
                <button
                  className="project-open"
                  data-testid="project-item"
                  onClick={() => {
                    if (!confirmDiscard()) return;
                    openFromBrowser(p.id);
                    onClose();
                  }}
                >
                  <span className="project-name">{p.name}</span>
                  <span className="project-meta">
                    {p.roadCount} road{p.roadCount === 1 ? '' : 's'} · saved {new Date(p.updatedAt).toLocaleString()}
                  </span>
                </button>
                <button
                  className="project-delete"
                  title="Delete from browser storage"
                  onClick={() => {
                    if (!window.confirm(`Delete “${p.name}” from this browser?`)) return;
                    projectStorage.remove(p.id);
                    setList(projectStorage.list());
                  }}
                >
                  Delete
                </button>
              </li>
            ))}
          </ul>
          <div className="section-title">From a file</div>
          <button className="btn" onClick={() => fileRef.current?.click()}>Open project file…</button>
          <input
            ref={fileRef}
            type="file"
            accept=".json,.geojson,application/json"
            hidden
            data-testid="open-file-input"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (!f || !confirmDiscard()) return;
              await openProjectFile(f);
              onClose();
            }}
          />
        </div>
      </div>
    </div>
  );
}
