import { useState } from 'react';
import { SWITCH_ZOOM_RANGE, type TrafficShow, zoomHint } from '../map/traffic/visibility';
import { CONGESTION_COLOURS } from '../sim/engine/density';
import { useAppStore, type TrafficStatus } from '../state/store';
import { EventsSection } from './EventsSection';
import { IconCar, IconChevron, IconPause, IconPlay } from './icons';

export const TRAFFIC_SPEEDS = [0.5, 1, 2, 4, 8] as const;

const LEGEND = ['Free-flowing', 'Moderate', 'Heavy', 'Severe', 'Stationary', 'Closed'];
const SHOW_OPTIONS: [TrafficShow, string][] = [['density', 'Density only'], ['vehicles', 'Vehicles only'], ['both', 'Both']];

/** Words for the density slider. */
export function densityLabel(d: number): string {
  if (d < 0.45) return 'Very light';
  if (d < 0.75) return 'Light';
  if (d < 1.15) return 'Normal';
  if (d < 1.5) return 'Busy';
  return 'Rush hour';
}

function clock(seconds: number): string {
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function statusText(st: TrafficStatus, paused: boolean): string {
  switch (st.state) {
    case 'loading': return 'Loading roads…';
    case 'building': return 'Building the road network…';
    case 'error': return st.message ?? 'Live traffic stopped.';
    case 'running': return `${st.vehicles.toLocaleString()} vehicles · ${clock(st.time)}${paused ? ' · paused' : ''}`;
    default: return 'Starting…';
  }
}

/**
 * Live traffic controls, floating over the map: on/off, pause, simulation
 * speed and traffic density. Traffic is an overlay only; nothing here edits
 * the design.
 */
export function TrafficPanel() {
  const traffic = useAppStore((s) => s.traffic);
  const status = useAppStore((s) => s.trafficStatus);
  const zoom = useAppStore((s) => s.view?.zoom ?? 0);
  const set = useAppStore((s) => s.setTraffic);
  const view = useAppStore((s) => s.trafficView);
  const setView = useAppStore((s) => s.setTrafficView);
  const [collapsed, setCollapsed] = useState(false);
  const [visOpen, setVisOpen] = useState(false);
  const hint = zoomHint(view, zoom);
  const busy = status.state === 'loading' || status.state === 'building';

  if (!traffic.enabled) {
    return (
      <div className="traffic-panel compact">
        <button className="traffic-toggle" data-testid="traffic-toggle" title="Live traffic (T)" aria-pressed={false} onClick={() => set({ enabled: true })}>
          <IconCar /> Live traffic
        </button>
      </div>
    );
  }

  return (
    <div className={`traffic-panel ${collapsed ? 'compact' : ''}`} data-testid="traffic-panel">
      <div className="traffic-head">
        <button className="traffic-toggle on" data-testid="traffic-toggle" title="Turn live traffic off (T)" aria-pressed onClick={() => set({ enabled: false })}>
          <IconCar /> Live traffic <span className="switch on" aria-hidden />
        </button>
        <button className="tb-btn icon-sm" title={traffic.paused ? 'Resume (P)' : 'Pause (P)'} data-testid="traffic-pause"
          aria-label={traffic.paused ? 'Resume traffic' : 'Pause traffic'} onClick={() => set({ paused: !traffic.paused })}>
          {traffic.paused ? <IconPlay /> : <IconPause />}
        </button>
        <button className={`tb-btn icon-sm chevron ${collapsed ? 'up' : ''}`} title={collapsed ? 'Show traffic controls' : 'Hide traffic controls'}
          aria-label={collapsed ? 'Show traffic controls' : 'Hide traffic controls'} onClick={() => setCollapsed(!collapsed)}>
          <IconChevron />
        </button>
      </div>
      <div className={`traffic-status ${status.state}`} data-testid="traffic-status" role="status">
        {busy && <span className="spinner" />}
        {statusText(status, traffic.paused)}
      </div>
      {!collapsed && (
        <>
          <div className="traffic-row">
            <span className="field-label">Speed</span>
            <div className="segmented" role="radiogroup" aria-label="Simulation speed">
              {TRAFFIC_SPEEDS.map((v) => (
                <button key={v} role="radio" aria-checked={traffic.speed === v} className={traffic.speed === v ? 'active' : ''}
                  data-testid={`traffic-speed-${v}`} onClick={() => set({ speed: v })}>
                  {v === 0.5 ? '½' : v}×
                </button>
              ))}
            </div>
          </div>
          <label className="slider">
            <span className="traffic-row">
              <span className="field-label">Traffic density</span>
              <span className="traffic-density-value">{densityLabel(traffic.density)}</span>
            </span>
            <input type="range" min={0.2} max={2} step={0.1} value={traffic.density} data-testid="traffic-density"
              aria-label="Traffic density" onChange={(e) => set({ density: Number(e.target.value) })} />
          </label>
          {view.overlay && (
            <div className="traffic-legend" aria-label="Traffic density colours">
              {LEGEND.map((label, i) => (
                <span key={label} title={label}><i style={{ background: CONGESTION_COLOURS[i] }} />{label}</span>
              ))}
            </div>
          )}
          <button className="traffic-section" aria-expanded={visOpen} data-testid="traffic-vis-toggle" onClick={() => setVisOpen(!visOpen)}>
            Traffic visualisation <IconChevron className={visOpen ? 'up' : ''} />
          </button>
          {visOpen && (
            <div className="traffic-vis" data-testid="traffic-vis">
              <label className="check">
                <input type="checkbox" checked={view.overlay} data-testid="traffic-overlay" onChange={(e) => setView({ overlay: e.target.checked })} />
                Density overlay (coloured lines)
              </label>
              <label className="check">
                <input type="checkbox" checked={view.autoSwitch} data-testid="traffic-auto" onChange={(e) => setView({ autoSwitch: e.target.checked })} />
                Switch automatically with zoom
              </label>
              {view.autoSwitch ? (
                <>
                  <label className="slider">
                    <span className="traffic-row">
                      <span className="field-label">Vehicles from zoom</span>
                      <span className="traffic-density-value" data-testid="traffic-switch-value">{view.switchZoom.toFixed(1)}</span>
                    </span>
                    <input type="range" min={SWITCH_ZOOM_RANGE[0]} max={SWITCH_ZOOM_RANGE[1]} step={0.5} value={view.switchZoom}
                      data-testid="traffic-switch-zoom" aria-label="Zoom where lines change to vehicles"
                      onChange={(e) => setView({ switchZoom: Number(e.target.value) })} />
                  </label>
                  <label className="check" aria-disabled={!view.overlay}>
                    <input type="checkbox" checked={view.linesUnderVehicles} disabled={!view.overlay} data-testid="traffic-lines-under"
                      onChange={(e) => setView({ linesUnderVehicles: e.target.checked })} />
                    Keep faint lines under vehicles
                  </label>
                </>
              ) : (
                <div className="segmented wide" role="radiogroup" aria-label="Show">
                  {SHOW_OPTIONS.map(([v, label]) => (
                    <button key={v} role="radio" aria-checked={view.show === v} className={view.show === v ? 'active' : ''}
                      data-testid={`traffic-show-${v}`} onClick={() => setView({ show: v })}>{label}</button>
                  ))}
                </div>
              )}
              <label className="check" aria-disabled={!view.overlay}>
                <input type="checkbox" checked={view.minorRoads} disabled={!view.overlay} data-testid="traffic-minor"
                  onChange={(e) => setView({ minorRoads: e.target.checked })} />
                Colour quiet minor roads too
              </label>
            </div>
          )}
          {hint && <div className="field-hint" data-testid="traffic-zoom-hint">{hint}</div>}
          <EventsSection />
        </>
      )}
    </div>
  );
}
