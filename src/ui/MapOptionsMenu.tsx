import { useEffect, useRef, useState } from 'react';
import { SATELLITE_PROVIDER } from '../config/mapProviders';
import { useAppStore } from '../state/store';
import { IconLayers } from './icons';

export function MapOptionsMenu() {
  const [open, setOpen] = useState(false);
  const opts = useAppStore((s) => s.mapOptions);
  const set = useAppStore((s) => s.setMapOptions);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  return (
    <div className="menu" ref={ref}>
      <div className="segmented" role="radiogroup" aria-label="Basemap">
        {(['streets', 'satellite'] as const).map((b) => (
          <button
            key={b}
            role="radio"
            aria-checked={opts.basemap === b}
            className={opts.basemap === b ? 'active' : ''}
            data-testid={`basemap-${b}`}
            onClick={() => set({ basemap: b })}
          >
            {b === 'streets' ? 'Map' : 'Satellite'}
          </button>
        ))}
      </div>
      <button className="tb-btn" title="Map display options" data-testid="map-options" onClick={() => setOpen(!open)}>
        <IconLayers />
      </button>
      {open && (
        <div className="menu-panel" data-testid="map-options-panel">
          <div className="menu-title">Map display</div>
          <label className="check">
            <input type="checkbox" checked={opts.showOsmRoads} data-testid="toggle-osm-roads" onChange={(e) => set({ showOsmRoads: e.target.checked })} />
            Existing OSM roads (true width)
          </label>
          <label className="check">
            <input type="checkbox" checked={opts.showLabels} onChange={(e) => set({ showLabels: e.target.checked })} />
            Labels &amp; place names
          </label>
          <div className="menu-sub">Designed roads</div>
          <div className="segmented wide" role="radiogroup">
            {([['map', 'Like real roads'], ['design', 'Design colours']] as const).map(([v, label]) => (
              <button key={v} role="radio" aria-checked={opts.customRoadStyle === v} className={opts.customRoadStyle === v ? 'active' : ''}
                data-testid={`road-style-${v}`} onClick={() => set({ customRoadStyle: v })}>{label}</button>
            ))}
          </div>
          <label className="check" title="UK edge, lane and centre lines on designed roads, from zoom 17">
            <input type="checkbox" checked={opts.laneMarkings !== false} data-testid="toggle-lane-markings" onChange={(e) => set({ laneMarkings: e.target.checked })} />
            Lane markings (zoom in)
          </label>
          <label className="check" title="Grass verges, hard shoulders and strips, and central reserves with their barrier on designed roads, from zoom 17">
            <input type="checkbox" checked={opts.roadBands !== false} data-testid="toggle-road-bands" onChange={(e) => set({ roadBands: e.target.checked })} />
            Verges, shoulders &amp; reserves (zoom in)
          </label>
          <label className="slider" aria-disabled={opts.basemap !== 'satellite'}>
            <span>OSM road overlay on satellite</span>
            <input
              type="range" min={0} max={1} step={0.05}
              value={opts.osmRoadOpacity}
              disabled={opts.basemap !== 'satellite'}
              onChange={(e) => set({ osmRoadOpacity: Number(e.target.value) })}
            />
          </label>
          <div className="menu-note">
            Street data: OpenStreetMap via OpenFreeMap.<br />Imagery: {SATELLITE_PROVIDER.label}.
          </div>
        </div>
      )}
    </div>
  );
}
