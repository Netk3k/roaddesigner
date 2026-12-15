import { useEffect, useRef, useState } from 'react';
import { MapController } from '../map/MapController';
import { setMapController } from '../map/mapRegistry';
import { useAppStore } from '../state/store';
import { TrafficPanel } from './TrafficPanel';

export function MapView() {
  const containerRef = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const ctl = new MapController();
    let alive = true;
    ctl
      .init(containerRef.current!)
      .then(() => {
        if (!alive) return;
        setMapController(ctl);
        setReady(true);
        // Exposed for end-to-end tests and debugging from the console.
        (window as unknown as { __roadDesigner?: unknown }).__roadDesigner = { controller: ctl, store: useAppStore };
      })
      .catch((e: Error) => alive && setError(e.message));
    return () => {
      alive = false;
      setMapController(null);
      ctl.destroy();
    };
  }, []);

  return (
    <div className="map-wrap">
      <div ref={containerRef} className="map" data-testid="map" data-ready={ready ? 'true' : 'false'} />
      {ready && <TrafficPanel />}
      {!ready && !error && <div className="map-overlay">Loading map data…</div>}
      {error && (
        <div className="map-overlay error" role="alert">
          <strong>The map could not be loaded.</strong>
          <span>{error}</span>
          <span>Check your internet connection – RoadDesigner needs live OpenStreetMap tiles.</span>
        </div>
      )}
    </div>
  );
}
