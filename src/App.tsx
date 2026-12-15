import { useEffect } from 'react';
import { selectIsDirty, useAppStore } from './state/store';
import { LeftToolbar, TOOL_KEYS } from './ui/LeftToolbar';
import { MapView } from './ui/MapView';
import { PropertiesPanel } from './ui/PropertiesPanel';
import { isTextEntry } from './ui/keyboard';
import { saveToBrowser } from './ui/projectActions';
import { StatusBar } from './ui/StatusBar';
import { TopToolbar } from './ui/TopToolbar';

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
      const typing = isTextEntry(e.target);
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
      } else if (!mod && !e.altKey && k === 't') {
        s.setTraffic({ enabled: !s.traffic.enabled });
      } else if (!mod && !e.altKey && k === 'p' && s.traffic.enabled) {
        s.setTraffic({ paused: !s.traffic.paused });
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
