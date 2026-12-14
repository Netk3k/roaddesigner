import type { ComponentType, SVGProps } from 'react';
import { useAppStore, type ToolId } from '../state/store';
import { IconDelete, IconDraw, IconEdit, IconJunction, IconSelect } from './icons';

interface ToolDef {
  id: ToolId;
  label: string;
  key?: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
  disabledReason?: string;
}

export const TOOLS: ToolDef[] = [
  { id: 'select', label: 'Select', key: 'V', Icon: IconSelect },
  { id: 'draw', label: 'Draw road', key: 'D', Icon: IconDraw },
  { id: 'edit', label: 'Edit road', Icon: IconEdit, disabledReason: 'Coming in phase 2 (drag control points)' },
  { id: 'delete', label: 'Delete', key: 'X', Icon: IconDelete },
  { id: 'junction', label: 'Create junction', Icon: IconJunction, disabledReason: 'Coming in phase 4' },
];

export function LeftToolbar() {
  const tool = useAppStore((s) => s.tool);
  const setTool = useAppStore((s) => s.setTool);
  return (
    <nav className="leftbar" aria-label="Tools">
      {TOOLS.map(({ id, label, key, Icon, disabledReason }) => (
        <button
          key={id}
          className={`tool-btn ${tool === id ? 'active' : ''}`}
          data-testid={`tool-${id}`}
          aria-pressed={tool === id}
          disabled={!!disabledReason}
          title={disabledReason ? `${label} – ${disabledReason}` : `${label}${key ? ` (${key})` : ''}`}
          onClick={() => setTool(id)}
        >
          <Icon />
          <span className="tool-label">{label.split(' ')[0]}</span>
        </button>
      ))}
    </nav>
  );
}
