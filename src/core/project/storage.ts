import type { Project } from '../types';
import { parseProject, serializeProject } from './projectFile';

/**
 * Browser storage for projects (localStorage). Each project is stored as its
 * project-file JSON, so the same parser validates files and stored projects.
 */
const INDEX_KEY = 'roaddesigner:index';
const PROJECT_KEY = (id: string) => `roaddesigner:project:${id}`;

export interface StoredProjectSummary {
  id: string;
  name: string;
  updatedAt: string;
  roadCount: number;
}

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export class ProjectStorage {
  constructor(private store: KeyValueStore = window.localStorage) {}

  list(): StoredProjectSummary[] {
    try {
      const raw = this.store.getItem(INDEX_KEY);
      const list = raw ? (JSON.parse(raw) as StoredProjectSummary[]) : [];
      return Array.isArray(list) ? list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) : [];
    } catch {
      return [];
    }
  }

  save(project: Project): void {
    const json = JSON.stringify(serializeProject(project));
    try {
      this.store.setItem(PROJECT_KEY(project.id), json);
    } catch (e) {
      throw new Error(`Could not save to browser storage (${(e as Error).message}). Use “Download project file” instead.`);
    }
    const summary: StoredProjectSummary = {
      id: project.id,
      name: project.name,
      updatedAt: project.updatedAt,
      roadCount: project.document.roads.length,
    };
    const list = this.list().filter((p) => p.id !== project.id);
    this.store.setItem(INDEX_KEY, JSON.stringify([summary, ...list]));
  }

  load(id: string): Project {
    const raw = this.store.getItem(PROJECT_KEY(id));
    if (!raw) throw new Error('Project not found in browser storage.');
    return parseProject(raw);
  }

  remove(id: string): void {
    this.store.removeItem(PROJECT_KEY(id));
    this.store.setItem(INDEX_KEY, JSON.stringify(this.list().filter((p) => p.id !== id)));
  }
}
