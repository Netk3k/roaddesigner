import { useState } from 'react';
import { selectIsDirty, useAppStore } from '../state/store';
import { MapOptionsMenu } from './MapOptionsMenu';
import { ProjectDialog } from './ProjectDialog';
import { IconDownload, IconNew, IconOpen, IconRedo, IconSave, IconUndo } from './icons';
import { confirmDiscard, downloadProjectFile, exportGeoJSONFile, saveToBrowser } from './projectActions';
import { SearchBox } from './SearchBox';

export function TopToolbar() {
  const name = useAppStore((s) => s.project.name);
  const setName = useAppStore((s) => s.setProjectName);
  const dirty = useAppStore(selectIsDirty);
  const canUndo = useAppStore((s) => s.history.past.length > 0);
  const canRedo = useAppStore((s) => s.history.future.length > 0);
  const undo = useAppStore((s) => s.undo);
  const redo = useAppStore((s) => s.redo);
  const newProject = useAppStore((s) => s.newProject);
  const [loadOpen, setLoadOpen] = useState(false);

  return (
    <header className="topbar">
      <div className="brand">
        <span className="brand-mark">RD</span>
        <span className="brand-name">RoadDesigner</span>
      </div>
      <div className="project-name-wrap" title={dirty ? 'Unsaved changes' : 'All changes saved'}>
        <input
          className="project-name-input"
          data-testid="project-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          aria-label="Project name"
        />
        <span className={`dirty-dot ${dirty ? 'on' : ''}`} />
      </div>

      <SearchBox />

      <div className="tb-group">
        <button className="tb-btn" title="New project" onClick={() => confirmDiscard() && newProject()}>
          <IconNew />
        </button>
        <button className="tb-btn labelled" title="Save project to this browser (Ctrl+S)" data-testid="save" onClick={saveToBrowser}>
          <IconSave /> Save
        </button>
        <button className="tb-btn labelled" title="Load a saved project or project file" data-testid="load" onClick={() => setLoadOpen(true)}>
          <IconOpen /> Load
        </button>
        <button className="tb-btn" title="Download project file" data-testid="download-project" onClick={downloadProjectFile}>
          <IconDownload />
        </button>
        <button className="tb-btn labelled" title="Export custom roads as GeoJSON" data-testid="export-geojson" onClick={exportGeoJSONFile}>
          GeoJSON
        </button>
      </div>

      <div className="tb-group">
        <button className="tb-btn" title="Undo (Ctrl+Z)" disabled={!canUndo} data-testid="undo" onClick={undo}>
          <IconUndo />
        </button>
        <button className="tb-btn" title="Redo (Ctrl+Shift+Z / Ctrl+Y)" disabled={!canRedo} data-testid="redo" onClick={redo}>
          <IconRedo />
        </button>
      </div>

      <MapOptionsMenu />
      {loadOpen && <ProjectDialog onClose={() => setLoadOpen(false)} />}
    </header>
  );
}
