import type { ComponentType, SVGProps } from 'react';
import { useAppStore, type ToolId } from '../state/store';
import { IconBridge, IconDraw, IconEdit, IconJunction, IconRemove, IconRoundabout, IconSelect } from './icons';

interface ToolDef {
  id: ToolId;
  label: string;
  short: string;
  key: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
}

export const TOOLS: ToolDef[] = [
  { id: 'select', label: 'Select', short: 'Select', key: 'V', Icon: IconSelect },
  { id: 'draw', label: 'Draw road', short: 'Draw', key: 'D', Icon: IconDraw },
  { id: 'edit', label: 'Edit road (move / insert / delete points)', short: 'Edit', key: 'E', Icon: IconEdit },
  { id: 'remove', label: 'Remove roads (whole / section / brush)', short: 'Remove', key: 'X', Icon: IconRemove },
  { id: 'junction', label: 'Create junction', short: 'Junction', key: 'J', Icon: IconJunction },
  { id: 'roundabout', label: 'Place a roundabout (ground or overhead)', short: 'R’bout', key: 'O', Icon: IconRoundabout },
  { id: 'bridge', label: 'Bridge / tunnel', short: 'Bridge', key: 'B', Icon: IconBridge },
];

export const TOOL_KEYS: Record<string, ToolId> = Object.fromEntries(TOOLS.map((t) => [t.key.toLowerCase(), t.id]));

export function LeftToolbar() {
  const tool = useAppStore((s) => s.tool);
  const setTool = useAppStore((s) => s.setTool);
  return (
    <nav className="leftbar" aria-label="Tools">
      {TOOLS.map(({ id, label, short, key, Icon }) => (
        <button
          key={id}
          className={`tool-btn ${tool === id ? 'active' : ''}`}
          data-testid={`tool-${id}`}
          aria-pressed={tool === id}
          title={`${label} (${key})`}
          onClick={() => setTool(id)}
        >
          <Icon />
          <span className="tool-label">{short}</span>
        </button>
      ))}
    </nav>
  );
}
