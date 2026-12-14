import { setWorkerUrl } from 'maplibre-gl';
// MapLibre resolves its web worker relative to its own module, which breaks once
// bundled. Ship the (self-contained) worker as an asset and point MapLibre at it.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';

setWorkerUrl(workerUrl);
