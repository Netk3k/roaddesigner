import { exportRoadsGeoJSON } from '../core/project/geojsonExport';
import { parseProject, serializeProject } from '../core/project/projectFile';
import { ProjectStorage } from '../core/project/storage';
import type { DesignDocument, Project } from '../core/types';
import { getMapController } from '../map/mapRegistry';
import { selectIsDirty, useAppStore } from '../state/store';

export const projectStorage = new ProjectStorage();

/** Snapshot of the current working state as a Project. */
export function currentProject(): Project {
  const s = useAppStore.getState();
  return {
    id: s.project.id,
    name: s.project.name.trim() || 'Untitled project',
    createdAt: s.project.createdAt,
    updatedAt: new Date().toISOString(),
    view: getMapController()?.getView() ?? s.view ?? undefined,
    basemap: s.mapOptions.basemap,
    document: s.history.present,
  };
}

export function saveToBrowser(): void {
  const s = useAppStore.getState();
  try {
    const p = currentProject();
    projectStorage.save(p);
    s.markSaved(p.updatedAt);
    s.notify(`Saved “${p.name}” – ${summary(p.document)}`);
  } catch (e) {
    s.notify((e as Error).message, 'error');
  }
}

/** Ask before throwing away unsaved edits. */
export function confirmDiscard(): boolean {
  return !selectIsDirty(useAppStore.getState()) || window.confirm('Discard unsaved changes to the current project?');
}

export function openProject(p: Project): void {
  const s = useAppStore.getState();
  s.loadProject(p);
  const ctl = getMapController();
  if (ctl) {
    if (p.view) ctl.jumpTo(p.view);
    else ctl.fitRoads(p.document.roads, p.document);
  }
  s.notify(`Opened “${p.name}” – ${summary(p.document)}`);
}

export function openFromBrowser(id: string): void {
  try {
    openProject(projectStorage.load(id));
  } catch (e) {
    useAppStore.getState().notify((e as Error).message, 'error');
  }
}

export async function openProjectFile(file: File): Promise<void> {
  try {
    openProject(parseProject(await file.text()));
  } catch (e) {
    useAppStore.getState().notify(`Could not open ${file.name}: ${(e as Error).message}`, 'error');
  }
}

export function downloadProjectFile(): void {
  const p = currentProject();
  download(`${slug(p.name)}.roaddesigner.json`, JSON.stringify(serializeProject(p), null, 2), 'application/json');
}

export function exportGeoJSONFile(): void {
  const s = useAppStore.getState();
  const fc = exportRoadsGeoJSON(s.history.present);
  download(`${slug(s.project.name)}-roads.geojson`, JSON.stringify(fc, null, 2), 'application/geo+json');
  s.notify(`Exported ${fc.features.length} feature(s) as GeoJSON`);
}

function download(filename: string, text: string, type: string): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function slug(name: string): string {
  return name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
}

function summary(d: DesignDocument): string {
  const parts = [`${d.roads.length} road(s)`, `${d.junctions.length} junction(s)`];
  if (d.osmEdits.length) parts.push(`${d.osmEdits.length} real-road edit(s)`);
  return parts.join(', ');
}
