import { useEffect } from 'react';
import { selectIsDirty, useAppStore, type ToolId } from './state/store';
import { LeftToolbar } from './ui/LeftToolbar';
import { MapView } from './ui/MapView';
import { PropertiesPanel } from './ui/PropertiesPanel';
import { saveToBrowser } from './ui/projectActions';
import { StatusBar } from './ui/StatusBar';
import { TopToolbar } from './ui/TopToolbar';

const TOOL_KEYS: Record<string, ToolId> = { v: 'select', d: 'draw', x: 'delete' };

export function App() {
  useGlobalShortcuts();
  useUnsavedChangesGuard();
  return (
    <div className="app">
      <TopToolbar />
      <LeftToolbar />
      <MapView />
      <PropertiesPanel />
      <StatusBar />
    </div>
  );
}

function useGlobalShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      const typing = !!t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
      const s = useAppStore.getState();
      const mod = e.ctrlKey || e.metaKey;
      const k = e.key.toLowerCase();
      if (mod && k === 's') {
        e.preventDefault();
        saveToBrowser();
        return;
      }
      if (typing) return;
      if (mod && k === 'z') {
        e.preventDefault();
        if (e.shiftKey) s.redo();
        else s.undo();
      } else if (mod && k === 'y') {
        e.preventDefault();
        s.redo();
      } else if (!mod && !e.altKey && TOOL_KEYS[k]) {
        s.setTool(TOOL_KEYS[k]);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

function useUnsavedChangesGuard() {
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (selectIsDirty(useAppStore.getState())) e.preventDefault();
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);
}
