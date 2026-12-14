import { useRef, useState } from 'react';
import { getMapController } from '../map/mapRegistry';
import { searchPlaces, type GeocodeResult } from '../services/geocoding';
import { IconSearch } from './icons';

export function SearchBox() {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<GeocodeResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const submit = async () => {
    const q = query.trim();
    if (!q) return;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setBusy(true);
    setError(null);
    try {
      const r = await searchPlaces(q, ac.signal);
      setResults(r);
      if (r.length === 1) go(r[0]);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const go = (r: GeocodeResult) => {
    const ctl = getMapController();
    if (!ctl) return;
    if (r.bounds) ctl.fitBounds(r.bounds, 17);
    else ctl.flyTo(r.center, 17);
    setResults(null);
  };

  return (
    <div className="search">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <IconSearch className="search-icon" width={16} height={16} />
        <input
          data-testid="search-input"
          value={query}
          placeholder="Search a place, address or “lat, lon”"
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => e.key === 'Escape' && setResults(null)}
        />
        {busy && <span className="spinner" aria-label="Searching" />}
      </form>
      {(results || error) && (
        <div className="search-results" data-testid="search-results">
          {error && <div className="search-empty error">{error}</div>}
          {results?.length === 0 && <div className="search-empty">No places found.</div>}
          {results?.map((r) => (
            <button key={r.id} className="search-result" onClick={() => go(r)}>
              <span className="search-result-label">{r.label}</span>
              <span className="search-result-detail">{r.detail}</span>
            </button>
          ))}
          {results && results.length > 0 && <div className="search-attrib">Search © OpenStreetMap Nominatim</div>}
        </div>
      )}
    </div>
  );
}
