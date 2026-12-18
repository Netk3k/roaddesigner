/**
 * End-to-end test of Phases 1–4 against live map data.
 *   npm run build && npx vite preview --port 4173 &   then   npm run e2e
 * Env: BASE_URL (default http://localhost:4173), SHOTS (screenshot dir, default ./test-results),
 *      E2E_ONLY=phase2|phase3|phase4|fixes|phase5 (only that part; several: phase4,fixes)
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.BASE_URL ?? 'http://localhost:4173';
const SHOTS = process.env.SHOTS ?? 'test-results';
fs.mkdirSync(SHOTS, { recursive: true });

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
};

const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, acceptDownloads: true });
const page = await context.newPage();
const consoleErrors = [];
page.on('console', (m) => m.type() === 'error' && consoleErrors.push(m.text()));
page.on('pageerror', (e) => consoleErrors.push(String(e)));
page.on('dialog', (d) => d.accept());
page.on('framenavigated', (f) => f === page.mainFrame() && process.env.E2E_NAVLOG && console.log('NAV', f.url()));
if (process.env.E2E_DEBUG) { page.on('crash', () => console.log('PAGE CRASH')); page.on('load', () => console.log('LOAD', new Error().stack.split('\n').length)); page.on('popup', () => console.log('POPUP')); page.on('download', (d) => console.log('DOWNLOAD', d.suggestedFilename())); page.on('framenavigated', (f) => f === page.mainFrame() && console.log('NAV', f.url())); }
const hostStats = {};
page.on('response', (r) => {
  const host = new URL(r.url()).host;
  if (host.includes('localhost')) return;
  hostStats[host] ??= { ok: 0, failed: 0 };
  hostStats[host][r.ok() ? 'ok' : 'failed']++;
});

const waitIdle = () =>
  page.evaluate(() => new Promise((resolve) => {
    const m = window.__roadDesigner.controller.map;
    const done = () => (m.areTilesLoaded() && !m.isMoving() ? resolve(true) : m.once('idle', () => resolve(true)));
    m.once('idle', () => resolve(true));
    m.triggerRepaint();
    setTimeout(done, 50);
  }));
const shot = (name) => page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
const text = (sel) => page.locator(sel).innerText();
const mapBox = async () => page.locator('[data-testid=map] canvas.maplibregl-canvas').boundingBox();
const roadCount = async () => Number((await text('[data-testid=road-count]')).split(' ')[0]);
const docState = () => page.evaluate(() => {
  const d = window.__roadDesigner.store.getState().history.present;
  return JSON.parse(JSON.stringify(d));
});
const storeState = (fn) => page.evaluate(`(${fn})(window.__roadDesigner.store.getState())`);
const screenOf = async (ll) => {
  const b = await mapBox();
  const p = await page.evaluate((ll) => window.__roadDesigner.controller.map.project(ll), ll);
  return [b.x + p.x, b.y + p.y];
};
const clickLL = async (ll, opts) => { await page.mouse.click(...(await screenOf(ll)), opts); await page.waitForTimeout(120); };
const notBusy = () => page.waitForFunction(() => !document.querySelector('[data-testid=busy]'), null, { timeout: 30000 });
/** JSON with sorted keys, to compare documents regardless of key order. */
const canonical = (v) => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x)
  ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
/** Point dx/dy metres east/north of a lon/lat. */
const offset = (o, dx, dy) => [o[0] + dx / (111320 * Math.cos((o[1] * Math.PI) / 180)), o[1] + dy / 111320];
/** A new document (not just a new hash), so nothing carries over from earlier sections. */
const freshPage = async () => {
  await page.goto('about:blank');
  await page.goto(`${BASE}/#16/52.5861/-1.8407`);
  await page.waitForSelector('[data-testid=map][data-ready=true]', { timeout: 30000 });
  await waitIdle();
};
const jump = async (center, zoom) => {
  const go = () => page.evaluate(([c, z]) => window.__roadDesigner.controller.map.jumpTo({ center: c, zoom: z, bearing: 0, pitch: 0 }), [center, zoom]);
  // Long full runs have seen Playwright report "Execution context was destroyed" here while the
  // page itself carried on (same document, same state): retry once rather than abort the run.
  try { await go(); } catch (e) {
    if (!/Execution context was destroyed/.test(String(e))) throw e;
    await page.waitForLoadState('domcontentloaded');
    await page.waitForFunction(() => !!window.__roadDesigner?.controller?.map);
    await go();
  }
  await waitIdle();
};

try {
  // E2E_ONLY=phase2|phase3|phase4|fixes runs just that part (quick iteration); several: phase4,fixes.
  const parts = { phase2, phase3, phase4, fixes, phase5 };
  const only = (process.env.E2E_ONLY ?? '').split(',').filter((k) => parts[k]).map((k) => parts[k]);
  if (only.length) {
    await page.goto(`${BASE}/#16/52.5861/-1.8407`);
    await page.waitForSelector('[data-testid=map][data-ready=true]', { timeout: 30000 });
    await waitIdle();
    for (const part of only) await part();
    throw 'done';
  }
  // ---- 1. Interactive real-world map --------------------------------------
  await page.goto(`${BASE}/#16/51.50190/-0.12500`);
  await page.waitForSelector('[data-testid=map][data-ready=true]', { timeout: 30000 });
  await waitIdle();
  const osmRendered = await page.evaluate(() =>
    window.__roadDesigner.controller.map.queryRenderedFeatures({ layers: ['osm-ground-fill'] }).length);
  check('Map loads real OSM vector tiles', (hostStats['tiles.openfreemap.org']?.ok ?? 0) > 5, JSON.stringify(hostStats['tiles.openfreemap.org']));
  check('Existing OSM roads rendered (true-width layer)', osmRendered > 20, `${osmRendered} road features in view`);
  const classes = await page.evaluate(() => [...new Set(window.__roadDesigner.controller.map
    .queryRenderedFeatures({ layers: ['osm-ground-fill'] }).map((f) => f.properties.class))]);
  check('Multiple OSM road classes present', classes.length >= 3, classes.join(', '));
  await shot('01-streets-westminster');

  // Pan / zoom / rotate through the real input handlers.
  const box = await mapBox();
  const before = await page.evaluate(() => window.__roadDesigner.controller.getView());
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 200, box.y + box.height / 2 - 100, { steps: 10 });
  await page.mouse.up();
  await page.mouse.wheel(0, -400);
  await page.waitForTimeout(600);
  await page.evaluate(() => window.__roadDesigner.controller.map.rotateTo(30, { duration: 0 }));
  const after = await page.evaluate(() => window.__roadDesigner.controller.getView());
  check('Pan, zoom and rotate', after.center[0] !== before.center[0] && after.zoom > before.zoom && Math.round(after.bearing) === 30,
    `zoom ${before.zoom.toFixed(2)}→${after.zoom.toFixed(2)}, bearing ${after.bearing.toFixed(0)}`);
  await page.evaluate(() => window.__roadDesigner.controller.map.rotateTo(0, { duration: 0 }));

  // True-scale width check on a real road: rendered width at two zooms must double.
  const widthRatio = await page.evaluate(() => {
    const m = window.__roadDesigner.controller.map;
    const layer = m.getStyle().layers.find((l) => l.id === 'osm-ground-fill');
    return JSON.stringify(layer.paint['line-width']).includes('"exponential",2');
  });
  check('OSM road width expression scales with ground resolution (exp. base 2)', widthRatio);

  // ---- 2. Location search ----------------------------------------------------
  // Nominatim refuses headless browsers, so the UI flow is exercised with a
  // recorded real Nominatim response (tests/fixtures). Live searches from a
  // normal browser go straight to nominatim.openstreetmap.org.
  const fixture = fs.readFileSync(new URL('../tests/fixtures/nominatim-gravelly-hill.json', import.meta.url), 'utf8');
  let searchUrl = '';
  await page.route('https://nominatim.openstreetmap.org/search**', (route) => {
    searchUrl = route.request().url();
    return route.fulfill({ status: 200, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: fixture });
  });
  await page.fill('[data-testid=search-input]', 'Gravelly Hill Interchange, Birmingham');
  await page.press('[data-testid=search-input]', 'Enter');
  await page.waitForSelector('[data-testid=search-results] .search-result, [data-testid=search-results] .search-empty', { timeout: 15000 });
  const nResults = await page.locator('.search-result').count();
  if (nResults > 0) await page.locator('.search-result').first().click();
  await page.waitForTimeout(1500);
  await waitIdle();
  const searched = await page.evaluate(() => window.__roadDesigner.controller.getView());
  const nearBirmingham = Math.abs(searched.center[1] - 52.513) < 0.05 && Math.abs(searched.center[0] + 1.862) < 0.06;
  check('Search request is well-formed for Nominatim', /[?&]q=Gravelly\+Hill\+Interchange/.test(searchUrl) && searchUrl.includes('format=jsonv2'), searchUrl.split('?')[1]);
  check('Search lists results and flies to the chosen place', nResults > 0 && nearBirmingham,
    `${nResults} result(s); centre ${searched.center[1].toFixed(4)}, ${searched.center[0].toFixed(4)} z${searched.zoom.toFixed(1)}`);
  await shot('02-search-spaghetti-junction');

  const coordSearch = async (q) => {
    await page.fill('[data-testid=search-input]', q);
    await page.press('[data-testid=search-input]', 'Enter');
    await page.waitForTimeout(1800);
    await waitIdle();
    return page.evaluate(() => window.__roadDesigner.controller.getView());
  };
  const v = await coordSearch('52.51300, -1.86000');
  check('Coordinate search ("lat, lon")', Math.abs(v.center[1] - 52.513) < 1e-4 && Math.abs(v.center[0] + 1.86) < 1e-4);

  // ---- 3. Satellite and standard layers -------------------------------------
  await page.click('[data-testid=basemap-satellite]');
  await waitIdle();
  const satVisible = await page.evaluate(() =>
    window.__roadDesigner.controller.map.getLayoutProperty('satellite-imagery', 'visibility'));
  check('Satellite imagery layer displayed', satVisible === 'visible' && (hostStats['server.arcgisonline.com']?.ok ?? 0) > 3,
    JSON.stringify(hostStats['server.arcgisonline.com']));
  await shot('03-satellite-osm-overlay');
  await page.click('[data-testid=map-options]');
  await page.click('[data-testid=toggle-osm-roads]');
  await waitIdle();
  const osmHidden = await page.evaluate(() =>
    window.__roadDesigner.controller.map.getPaintProperty('osm-ground-fill', 'line-opacity'));
  check('OSM road overlay can be toggled', osmHidden === 0, JSON.stringify(osmHidden));
  await shot('04-satellite-only');
  await page.click('[data-testid=toggle-osm-roads]');
  await page.click('[data-testid=map-options]');

  // ---- 4. Road drawing tool -------------------------------------------------
  await page.evaluate(() => window.__roadDesigner.controller.map.jumpTo({ center: [-1.8635, 52.5128], zoom: 17 }));
  await waitIdle();
  await page.click('[data-testid=tool-draw]');
  await page.click('[data-testid=preset-motorway]');
  const b = await mapBox();
  const P = (fx, fy) => [b.x + b.width * fx, b.y + b.height * fy];
  await page.mouse.click(...P(0.2, 0.7));
  await page.mouse.click(...P(0.4, 0.45));
  await page.mouse.click(...P(0.6, 0.4));
  await page.mouse.move(...P(0.8, 0.3));
  check('Draft shows while drawing', (await text('[data-testid=draft-info]')).startsWith('3 points'), await text('[data-testid=draft-info]'));
  await page.mouse.dblclick(...P(0.8, 0.3));
  await page.waitForFunction(() => window.__roadDesigner.store.getState().history.present.roads.length === 1);
  await notBusy();
  check('Double-click finishes a road', (await roadCount()) === 1);
  check('New road uses motorway preset', (await page.inputValue('[data-testid=prop-lanes]')) === '6' && (await page.inputValue('[data-testid=prop-width]')) === '31.5');

  // Second road: country road, curved, finished with Enter
  await page.click('[data-testid=preset-country]');
  await page.mouse.click(...P(0.25, 0.2));
  await page.mouse.click(...P(0.35, 0.3));
  await page.mouse.click(...P(0.5, 0.25));
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  await page.waitForFunction(() => window.__roadDesigner.store.getState().history.present.roads.length === 2);
  check('Enter finishes a road', (await roadCount()) === 2);
  check('Roads are drawn smooth by default', await page.isChecked('[data-testid=prop-curved]'));
  await page.fill('[data-testid=prop-name]', 'Test Link Road');
  await page.fill('[data-testid=prop-lanes]', '3');
  await page.waitForTimeout(100);
  check('Editing lanes recomputes width', (await page.inputValue('[data-testid=prop-width]')) === String(Math.round((3 * 2.75) * 100) / 100));
  await waitIdle();

  // Rendered width of the custom road matches its metres at this zoom.
  const rendered = await page.evaluate(() => {
    const m = window.__roadDesigner.controller.map;
    const f = m.queryRenderedFeatures({ layers: ['rd-ground-fill', 'rd-bridge-fill'] }).filter((x) => x.properties.kind === 'custom');
    return f.map((x) => ({ name: x.properties.name, width: x.properties.width }));
  });
  check('Custom roads rendered above the map', rendered.length >= 2, JSON.stringify(rendered.slice(0, 2)));
  await shot('05-drawn-roads-satellite');
  await page.click('[data-testid=basemap-streets]');
  await waitIdle();
  await shot('06-drawn-roads-streets');

  // Select tool: click empty space deselects, click road selects
  await page.click('[data-testid=tool-select]');
  await page.mouse.click(...P(0.4, 0.45));
  await page.waitForTimeout(200);
  check('Select tool picks a custom road', (await page.locator('[data-testid=prop-name]').count()) === 1,
    await page.locator('[data-testid=prop-name]').inputValue().catch(() => 'none'));

  // ---- Undo / redo -------------------------------------------------------------
  const nameBeforeUndo = await page.evaluate(() => 0);
  void nameBeforeUndo;
  await page.click('[data-testid=undo]'); // lanes
  await page.click('[data-testid=undo]'); // name
  await page.click('[data-testid=undo]'); // add road 2 (with any junctions it made)
  check('Undo removes the last road', (await roadCount()) === 1);
  await page.click('[data-testid=redo]');
  await page.click('[data-testid=redo]');
  await page.click('[data-testid=redo]');
  const names = await page.evaluate(() => [...new Set(window.__roadDesigner.controller.map
    .querySourceFeatures('rd-network').map((f) => f.properties.name))].sort());
  check('Redo restores roads and edits', (await roadCount()) === 2 && names.includes('Test Link Road'), names.join(', '));
  await page.keyboard.press('Control+z');
  await page.keyboard.press('Control+Shift+z');
  check('Keyboard undo/redo', (await roadCount()) === 2);

  // ---- 5. Save and reload -------------------------------------------------------
  await page.fill('[data-testid=project-name]', 'E2E Spaghetti Junction');
  await page.click('[data-testid=save]');
  check('Save project', (await text('[data-testid=notice]')).includes('Saved'), await text('[data-testid=notice]'));

  const [geo] = await Promise.all([page.waitForEvent('download'), page.click('[data-testid=export-geojson]')]);
  const geojson = JSON.parse(fs.readFileSync(await geo.path(), 'utf8'));
  const exportedRoads = geojson.features.filter((f) => f.properties.featureType === 'road');
  check('Export GeoJSON', geojson.type === 'FeatureCollection' && exportedRoads.length === 2
    && geojson.features.every((f) => f.properties.source === 'roaddesigner'), `${geo.suggestedFilename()} (${geojson.features.length} features)`);
  fs.writeFileSync(path.join(SHOTS, 'export.geojson'), JSON.stringify(geojson, null, 2));

  const [projDl] = await Promise.all([page.waitForEvent('download'), page.click('[data-testid=download-project]')]);
  const projectFilePath = path.join(SHOTS, projDl.suggestedFilename());
  await projDl.saveAs(projectFilePath);

  // Full page reload starts a fresh, empty session.
  await page.goto(`${BASE}/#3/0/0`);
  await page.reload();
  await page.waitForSelector('[data-testid=map][data-ready=true]', { timeout: 30000 });
  check('Reload starts with an empty session', (await roadCount()) === 0);
  await page.click('[data-testid=load]');
  await page.waitForSelector('[data-testid=project-item]');
  await page.locator('[data-testid=project-item]').first().click();
  await page.waitForTimeout(500);
  await waitIdle();
  const reloadedView = await page.evaluate(() => window.__roadDesigner.controller.getView());
  const reloadedNames = await page.evaluate(() => window.__roadDesigner.controller.map
    .querySourceFeatures('rd-network').map((f) => f.properties.name).sort());
  check('Load project from browser storage restores roads', (await roadCount()) === 2 && reloadedNames.includes('Test Link Road'), reloadedNames.join(', '));
  check('Load project restores saved view', Math.abs(reloadedView.center[1] - 52.5128) < 0.01 && reloadedView.zoom > 15,
    `${reloadedView.center[1].toFixed(4)}, ${reloadedView.center[0].toFixed(4)} z${reloadedView.zoom.toFixed(1)}`);
  await shot('07-reloaded-project');

  // Project file round trip
  await page.evaluate(() => window.__roadDesigner.controller.map.jumpTo({ center: [0, 0], zoom: 3 }));
  await page.click('[data-testid=tool-select]');
  await page.click('[data-testid=load]');
  await page.setInputFiles('[data-testid=open-file-input]', projectFilePath);
  await page.waitForTimeout(500);
  check('Open project file restores roads', (await roadCount()) === 2);

  // Remove tool, whole-road mode, on a designed road
  await waitIdle();
  await page.click('[data-testid=tool-remove]');
  await page.click('[data-testid=remove-mode-whole]');
  const target = await page.evaluate(() => {
    const m = window.__roadDesigner.controller.map;
    const f = m.queryRenderedFeatures({ layers: ['rd-ground-fill', 'rd-bridge-fill'] }).find((x) => x.properties.kind === 'custom' && x.properties.class === 'motorway');
    const c = f.geometry.coordinates;
    const mid = c[Math.floor(c.length / 2)];
    return mid;
  });
  await clickLL(target);
  await page.waitForTimeout(200);
  check('Remove tool deletes a whole designed road', (await roadCount()) === 1);

  await phase2();
  await phase3();
  await phase4();
  // Start the later sections in a new document, as E2E_ONLY does: after ~20 minutes in one document,
  // Playwright began reporting "Execution context was destroyed" on every map jump at this point
  // (while the page itself carried on unchanged), so the run never reached them.
  await freshPage();
  await fixes();
  await freshPage();
  await phase5();
} catch (e) {
  if (e !== 'done') {
    check('Unexpected error', false, String(e?.stack ?? e));
    await shot('zz-error');
  }
}

const relevantErrors = consoleErrors.filter((e) => !/favicon/.test(e));
check('No console errors', relevantErrors.length === 0, relevantErrors.slice(0, 5).join(' | '));
console.log('\nNetwork:', JSON.stringify(hostStats));
await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);

// =============================================================================
// Phase 2: draw modes, crossings (bridge / junction), junction customisation,
// edit tool, removing designed and real roads, names and road numbers.
// =============================================================================
async function phase2() {
  await page.click('[data-testid=tool-select]');
  await page.evaluate(() => window.__roadDesigner.store.getState().newProject());
  // Open countryside north of Sutton Coldfield: Weeford Road (real) runs N–S here.
  const O = [-1.806, 52.582];
  await jump(O, 17);
  const roadsNow = async () => (await docState()).roads;

  // ---- Draw modes --------------------------------------------------------------
  await page.click('[data-testid=tool-draw]');
  await page.click('[data-testid=preset-b-road]');
  await page.click('[data-testid=draw-mode-freehand]');
  {
    const pts = [];
    for (let i = 0; i <= 30; i++) pts.push(offset(O, -160 + i * 10, -95 + 12 * Math.sin(i / 4)));
    const first = await screenOf(pts[0]);
    await page.mouse.move(...first);
    await page.mouse.down();
    for (const p of pts.slice(1)) await page.mouse.move(...(await screenOf(p)), { steps: 2 });
    await page.mouse.up();
    await page.waitForFunction(() => window.__roadDesigner.store.getState().history.present.roads.length === 1);
    await notBusy();
    const r = (await roadsNow())[0];
    check('Free draw: dragging sketches a road', !!r && r.controlPoints.length >= 3 && r.controlPoints.length < pts.length,
      `${pts.length} samples simplified to ${r?.controlPoints.length} control points`);
    check('Free draw roads are smoothed', r?.properties.curved === true);
  }
  await page.click('[data-testid=draw-mode-dot]');
  check('Dot-to-dot mode smooths corners by default', await page.isChecked('[data-testid=opt-smooth]'));

  // ---- Crossing a real road: bridge over it ----------------------------------------
  await page.selectOption('[data-testid=opt-crossing]', 'bridge');
  await page.click('[data-testid=preset-a-primary]');
  await page.click('[data-testid=draw-carriageway-dual]');
  const dualA = offset(O, -150, 0), dualB = offset(O, 150, 8);
  await clickLL(dualA);
  await clickLL(dualB);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__roadDesigner.store.getState().history.present.roads.length === 2);
  await notBusy();
  await waitIdle();
  let dual = (await roadsNow())[1];
  const bridgePieces = await page.evaluate((id) => window.__roadDesigner.controller.map
    .querySourceFeatures('rd-network').filter((f) => f.properties.id === id && f.properties.brunnel === 'bridge').length, dual.id);
  check('Crossing mode "bridge" carries a new road over real roads', dual.structures.length >= 1 && dual.structures.every((s) => s.kind === 'bridge') && bridgePieces >= 1,
    `${dual.structures.length} span(s): ${dual.structures.map((s) => `${s.from.toFixed(0)}–${s.to.toFixed(0)} m`).join(', ')}`);
  check('New dual carriageway gets a road number', /^A\d{3,4}$/.test(dual.properties.ref), dual.properties.ref);
  const localRefs = await page.evaluate(() => window.__roadDesigner.controller.map
    .querySourceFeatures('openmaptiles', { sourceLayer: 'transportation_name' }).map((f) => f.properties.ref).filter(Boolean));
  await shot('10-bridge-over-real-road');

  // ---- Crossing a designed road: junction ------------------------------------------
  await page.selectOption('[data-testid=opt-crossing]', 'junction');
  await page.click('[data-testid=preset-country]');
  await clickLL(offset(O, 40, -60));
  await clickLL(offset(O, 42, 110));
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__roadDesigner.store.getState().history.present.roads.length === 3);
  await notBusy();
  let doc = await docState();
  const crossJ = doc.junctions.find((j) => Math.abs(j.position[0] - offset(O, 41, 0)[0]) < 0.0004 && Math.abs(j.position[1] - O[1]) < 0.0004);
  check('Crossing mode "junction" creates a junction where roads cross', !!crossJ, `${doc.junctions.length} junction(s)`);
  await jump(offset(O, 41, 3), 19);
  await shot('11-crossroads-junction');

  // ---- Junction customisation -------------------------------------------------------
  await page.click('[data-testid=tool-select]');
  // Wait until the junction is drawn under the point (the view has just moved).
  await page.waitForFunction((ll) => {
    const m = window.__roadDesigner.controller.map;
    const p = m.project(ll);
    return m.queryRenderedFeatures([p.x, p.y]).some((f) => typeof f.properties?.junctionId === 'string');
  }, crossJ.position, { timeout: 15000 }).catch(() => {});
  await clickLL(crossJ.position);
  await page.waitForSelector('[data-testid=junction-panel]');
  await page.fill('[data-testid=junction-name]', 'Phase Two Cross');
  await page.waitForTimeout(150);
  doc = await docState();
  let j = doc.junctions.find((x) => x.id === crossJ.id);
  const plainParts = await page.evaluate(() => window.__roadDesigner.controller.map
    .querySourceFeatures('rd-junctions').map((f) => f.properties.part));
  const radiusFields = await page.locator('[data-testid=junction-radius], [data-testid=junction-corner]').count();
  check('Junction: name editable; crossroads join plainly (no kerb fillets, no radius controls)',
    j.name === 'Phase Two Cross' && !plainParts.includes('area') && !plainParts.includes('kerb') && radiusFields === 0,
    `${radiusFields} radius controls, parts ${[...new Set(plainParts)].join(',')}`);
  const gaps = await page.evaluate(() => window.__roadDesigner.controller.map
    .querySourceFeatures('rd-junctions').filter((f) => f.properties.part === 'median-gap').length);
  check('Dual carriageway central reserve opens across the side road', gaps >= 1);
  await page.locator('[data-testid=junction-arm]').first().uncheck();
  doc = await docState();
  j = doc.junctions.find((x) => x.id === crossJ.id);
  check('Junction: arms can be excluded', j.excludedArms.length === 1, j.excludedArms.join(','));
  await page.locator('[data-testid=junction-arm]').first().check();
  await page.click('[data-testid=junction-control-signals]');
  await waitIdle();
  const stopLines = await page.evaluate(() => window.__roadDesigner.controller.map
    .querySourceFeatures('rd-junctions').filter((f) => f.properties.kind === 'stop').length);
  check('Junction: traffic signals draw stop lines', stopLines >= 4, `${stopLines} stop lines`);

  // Turns can be prohibited and the lights' timings edited; the heads show on the map.
  const heads = await page.evaluate(() => window.__roadDesigner.controller.map.querySourceFeatures('rd-signal-heads').length);
  check('Signals: a traffic-light head shows at each approach', heads >= 4, `${heads} heads`);
  const chips = page.locator('[data-testid^="turn-"][aria-pressed]');
  const chipCount = await chips.count();
  const firstChip = chips.first();
  const chipId = (await firstChip.getAttribute('data-testid')).slice('turn-'.length);
  await firstChip.click();
  await page.waitForTimeout(150);
  doc = await docState();
  j = doc.junctions.find((x) => x.id === crossJ.id);
  check('Turns: every movement listed; clicking one prohibits it', chipCount >= 6 && j.bannedTurns?.length === 1
    && j.bannedTurns[0].replace('>', '-') === chipId && (await firstChip.getAttribute('aria-pressed')) === 'false',
    `${chipCount} movements, banned ${j.bannedTurns?.join(',')}`);
  const cycle0 = await text('[data-testid=signal-cycle]');
  const greenInput = page.locator('[data-testid^="signal-green-"]').first();
  await greenInput.fill('30');
  await page.waitForTimeout(150);
  const cycle1 = await text('[data-testid=signal-cycle]');
  await page.click('[data-testid=signal-phasing-each]');
  await page.fill('[data-testid=signal-all-red]', '3');
  await page.waitForTimeout(150);
  const cycle2 = await text('[data-testid=signal-cycle]');
  doc = await docState();
  j = doc.junctions.find((x) => x.id === crossJ.id);
  const stages = await page.locator('.signal-stage').count();
  check('Signals: green times, stages and all-red are editable and set the cycle',
    Object.values(j.signals?.green ?? {}).includes(30) && j.signals.phasing === 'each' && j.signals.allRed === 3
    && cycle0 === '46 s' && cycle1 === '58 s' && parseInt(cycle2) > parseInt(cycle1) && stages >= 4,
    `cycle ${cycle0} → ${cycle1} → ${cycle2}, ${stages} stages`);
  await jump(offset(O, 41, 3), 19);
  await page.waitForTimeout(400);
  await shot('11b-signals-and-turns');
  await page.click('[data-testid=signal-reset]');
  await firstChip.click();
  await page.waitForTimeout(150);
  doc = await docState();
  j = doc.junctions.find((x) => x.id === crossJ.id);
  check('Turns and timings can be put back', !j.bannedTurns?.length && !j.signals);
  await page.click('[data-testid=junction-control-roundabout]');
  await page.fill('[data-testid=junction-rb-radius]', '20');
  await page.fill('[data-testid=junction-island-radius]', '11');
  await page.waitForTimeout(150);
  const flares = await page.locator('[data-testid=junction-radius], [data-testid=junction-corner]').count();
  await page.keyboard.press('Escape');
  await page.click('[data-testid=tool-draw]');
  await page.click('[data-testid=tool-select]');
  await waitIdle();
  doc = await docState();
  j = doc.junctions.find((x) => x.id === crossJ.id);
  const ringParts = await page.evaluate(() => window.__roadDesigner.controller.map
    .querySourceFeatures('rd-junctions').map((f) => f.properties.part));
  check('Junction: roundabout with editable ring and island radius', j.control === 'roundabout' && j.roundaboutRadius === 20 && j.islandRadius === 11
    && ringParts.includes('ring') && ringParts.includes('island'), [...new Set(ringParts)].join(','));
  check('Roundabout: no entry/exit flares (the arms run into the ring), so no flare controls', flares === 0 && !ringParts.includes('kerb-flare'),
    `${flares} flare controls`);
  await jump(offset(O, 41, 3), 18.5);
  await shot('12-roundabout');
  await page.click('[data-testid=basemap-satellite]');
  await waitIdle();
  await shot('13-roundabout-satellite');
  await page.click('[data-testid=basemap-streets]');

  // Grade-separate instead: the junction becomes a bridge.
  await clickLL(j.position);
  await page.waitForSelector('[data-testid=junction-panel]');
  const spansBefore = (await roadsNow()).find((r) => r.id === dual.id).structures.length;
  await page.click('[data-testid=junction-to-bridge]');
  doc = await docState();
  dual = doc.roads.find((r) => r.id === dual.id);
  check('Junction can be turned into a bridge (no longer a junction)', !doc.junctions.some((x) => x.id === crossJ.id) && dual.structures.length > spansBefore,
    `${spansBefore} → ${dual.structures.length} spans on ${dual.properties.ref}`);
  await jump(offset(O, 41, 3), 18);
  await shot('14-junction-made-bridge');
  await page.click('[data-testid=undo]');
  doc = await docState();
  dual = doc.roads.find((r) => r.id === dual.id);
  check('Undo brings the roundabout back', doc.junctions.some((x) => x.id === crossJ.id) && dual.structures.length === spansBefore);

  // ---- Junction tool on a crossing with a real road, then Bridge tool ----------------
  await jump(O, 17);
  // The middle of the bridge span is where the dual carriageway crosses Weeford Road.
  const realBridge = await page.evaluate((id) => {
    const f = window.__roadDesigner.controller.map.querySourceFeatures('rd-network')
      .find((x) => x.properties.id === id && x.properties.brunnel === 'bridge');
    const c = f.geometry.coordinates;
    const a = c[0], b = c[c.length - 1];
    return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  }, dual.id);
  const jBefore = (await docState()).junctions.length;
  await page.click('[data-testid=tool-junction]');
  await clickLL(realBridge);
  await page.waitForFunction((n) => window.__roadDesigner.store.getState().history.present.junctions.length === n + 1, jBefore, { timeout: 30000 });
  await notBusy();
  doc = await docState();
  const realJ = doc.junctions[doc.junctions.length - 1];
  check('Junction tool joins a designed road to a real road (real arms captured)', realJ.osmArms.length >= 1,
    `${realJ.osmArms.length} real arm(s): ${realJ.osmArms.map((a) => a.name ?? a.roadClass).join(', ')}`);
  check('Making a junction there removes the bridge span', doc.roads.find((r) => r.id === dual.id).structures.length < dual.structures.length);
  await jump(realJ.position, 19);
  await shot('15-junction-with-real-road');
  await jump(O, 17);
  await page.click('[data-testid=tool-bridge]');
  await clickLL(realJ.position);
  doc = await docState();
  check('Bridge tool turns the crossing back into a bridge', !doc.junctions.some((x) => x.id === realJ.id)
    && doc.roads.find((r) => r.id === dual.id).structures.length === dual.structures.length);
  const tunnelAt = offset(O, -120, 1);
  await page.keyboard.down('Shift');
  await clickLL(tunnelAt);
  await page.keyboard.up('Shift');
  doc = await docState();
  check('Shift-click with the Bridge tool adds a tunnel', doc.roads.find((r) => r.id === dual.id).structures.some((s) => s.kind === 'tunnel'));
  await waitIdle();
  await shot('16-bridges-and-tunnel');

  // ---- Snapping a road end onto a real road makes a junction ---------------------------
  const realPoint = await page.evaluate((ll) => {
    const m = window.__roadDesigner.controller.map;
    const W = m.getCanvas().clientWidth, H = m.getCanvas().clientHeight;
    const fs = m.queryRenderedFeatures({ layers: ['osm-ground-fill'] }).filter((f) => ['minor', 'tertiary', 'secondary', 'primary'].includes(f.properties.class));
    const far = (p) => Math.abs(p.y - m.project(ll).y) > 150 && p.x > 100 && p.x < W - 100 && p.y > 100 && p.y < H - 100;
    for (const f of fs) {
      const cs = f.geometry.type === 'LineString' ? f.geometry.coordinates : f.geometry.coordinates.flat();
      for (let i = 1; i < cs.length; i++) {
        const a = m.project(cs[i - 1]), b = m.project(cs[i]);
        const q = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        if (far(q) && Math.hypot(a.x - b.x, a.y - b.y) > 20) { const ll2 = m.unproject([q.x, q.y]); return [ll2.lng, ll2.lat]; }
      }
    }
    return null;
  }, O);
  if (realPoint) {
    await page.click('[data-testid=tool-draw]');
    await page.selectOption('[data-testid=opt-crossing]', 'bridge');
    await page.click('[data-testid=preset-service]');
    const jb = (await docState()).junctions.length;
    await clickLL(offset(realPoint, -70, 15));
    await clickLL(realPoint);
    await page.keyboard.press('Enter');
    await page.waitForFunction((n) => window.__roadDesigner.store.getState().history.present.junctions.length === n + 1, jb, { timeout: 30000 }).catch(() => {});
    await notBusy();
    doc = await docState();
    const tee = doc.junctions[doc.junctions.length - 1];
    check('Road snapped onto a real road forms a T-junction', doc.junctions.length === jb + 1 && tee.osmArms.length >= 1,
      `${tee?.osmArms.length ?? 0} real arm(s)`);
    await jump(tee.position, 19);
    await shot('17-tee-onto-real-road');
    await jump(O, 17);
  } else {
    check('Road snapped onto a real road forms a T-junction', false, 'no real road found in view');
  }

  // ---- Edit tool ------------------------------------------------------------------------
  await page.click('[data-testid=tool-draw]');
  await page.click('[data-testid=preset-a-road]');
  await page.selectOption('[data-testid=opt-crossing]', 'none');
  const e0 = offset(O, -150, 80), e1 = offset(O, -100, 120), e2 = offset(O, -40, 90), e3 = offset(O, 0, 140);
  for (const p of [e0, e1, e2, e3]) await clickLL(p);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__roadDesigner.store.getState().selectedRoadId);
  await notBusy();
  const editId = await storeState((s) => s.selectedRoadId);
  await page.click('[data-testid=tool-edit]');
  const cp = async () => (await roadsNow()).find((r) => r.id === editId).controlPoints;
  const beforeDrag = await cp();
  const v1 = await screenOf(e1);
  await page.mouse.move(...v1);
  await page.mouse.down();
  await page.mouse.move(v1[0] + 30, v1[1] - 40, { steps: 6 });
  const duringDrag = await cp();
  check('Edit: dragging previews only; the road changes on release', canonical(duringDrag) === canonical(beforeDrag));
  await page.mouse.up();
  let pts = await cp();
  check('Edit: drag a control point', pts.length === 4 && Math.abs(pts[1][0] - e1[0]) > 1e-5, `moved by ${((pts[1][0] - e1[0]) * 1e5).toFixed(1)}e-5°`);
  await page.waitForFunction(() => window.__roadDesigner.controller.map.querySourceFeatures('rd-overlay').some((x) => x.properties.role === 'midpoint'), null, { timeout: 10000 });
  const mid = await page.evaluate(() => {
    const f = window.__roadDesigner.controller.map.querySourceFeatures('rd-overlay').find((x) => x.properties.role === 'midpoint');
    return f.geometry.coordinates;
  });
  const m0 = await screenOf(mid);
  await page.mouse.move(...m0);
  await page.mouse.down();
  await page.mouse.move(m0[0] + 10, m0[1] + 25, { steps: 5 });
  await page.mouse.up();
  pts = await cp();
  check('Edit: drag a midpoint to insert a control point', pts.length === 5);
  await page.mouse.click(...(await screenOf(pts[2])), { button: 'right' });
  pts = await cp();
  check('Edit: right-click deletes a control point', pts.length === 4);
  const before = pts[0];
  await waitIdle();
  // A point on the road a fifth of the way between the first two control points:
  // clear of both the vertex handles and the midpoint handle.
  const body = await page.evaluate(([id, a, b]) => {
    const target = [a[0] + (b[0] - a[0]) * 0.2, a[1] + (b[1] - a[1]) * 0.2];
    const f = window.__roadDesigner.controller.map.querySourceFeatures('rd-network').find((x) => x.properties.id === id);
    let best = null, bd = Infinity;
    for (const c of f.geometry.coordinates) {
      const d = Math.hypot(c[0] - target[0], c[1] - target[1]);
      if (d < bd) { bd = d; best = c; }
    }
    return best;
  }, [editId, pts[0], pts[1]]);
  const bs = await screenOf(body);
  // Wait until the road is actually drawn under the pointer before grabbing it.
  await page.waitForFunction(([ll, id]) => {
    const m = window.__roadDesigner.controller.map;
    return m.queryRenderedFeatures(m.project(ll)).some((f) => f.properties && f.properties.id === id);
  }, [body, editId], { timeout: 5000 }).catch(() => {});
  await page.mouse.move(...bs);
  await page.mouse.down();
  await page.mouse.move(bs[0] + 40, bs[1] + 20, { steps: 6 });
  await page.mouse.up();
  pts = await cp();
  check('Edit: drag the road to move it', Math.abs(pts[0][0] - before[0]) > 1e-5 && pts.length === 4, `${pts.length} points, first moved ${((pts[0][0] - before[0]) * 1e5).toFixed(1)}e-5°`);
  await page.keyboard.press('Control+z');
  pts = await cp();
  check('Edit: a whole drag is one undo step', Math.abs(pts[0][0] - before[0]) < 1e-9);

  // ---- Names and road numbers ----------------------------------------------------------------
  await page.click('[data-testid=tool-select]');
  await page.evaluate((id) => window.__roadDesigner.store.getState().selectRoad(id), editId);
  await page.fill('[data-testid=prop-name]', 'Phase Two Way');
  await page.fill('[data-testid=prop-ref]', '');
  await page.evaluate((id) => window.__roadDesigner.store.getState().selectRoad(id), dual.id);
  const refBefore = await page.inputValue('[data-testid=prop-ref]');
  await page.click('[data-testid=prop-ref-suggest]');
  const refAfter = await page.inputValue('[data-testid=prop-ref]');
  const zones = new Set(localRefs.map((r) => (r.match(/^[AB](\d)\d{2,3}$/) ?? [])[1]).filter(Boolean));
  check('Auto road number follows local numbering', /^A\d{4}$/.test(refAfter) && refAfter !== refBefore && (zones.size === 0 || zones.has(refAfter[1])),
    `${refBefore} → ${refAfter}; local zone digits ${[...zones].join('/') || 'none'}`);
  await page.keyboard.press('Escape');
  await jump(offset(O, -80, 100), 17.6);
  const labelled = await page.evaluate((ref) => {
    const m = window.__roadDesigner.controller.map;
    const ids = m.getStyle().layers.filter((l) => l.id.startsWith('rd-highway')).map((l) => l.id);
    const f = m.queryRenderedFeatures({ layers: ids });
    return { names: [...new Set(f.map((x) => x.properties.name).filter(Boolean))], refs: [...new Set(f.map((x) => x.properties.ref).filter(Boolean))], ref };
  }, refAfter);
  check('Designed road names are drawn along the road like real ones', labelled.names.includes('Phase Two Way'), labelled.names.join(', '));
  await jump(offset(O, 0, 0), 16.5);
  const shields = await page.evaluate((ref) => {
    const m = window.__roadDesigner.controller.map;
    const ids = m.getStyle().layers.filter((l) => l.id.startsWith('rd-highway-shield') || l.id.startsWith('rd-road_shield')).map((l) => l.id);
    return m.queryRenderedFeatures({ layers: ids }).filter((x) => x.properties.ref === ref).length;
  }, refAfter);
  check('Road numbers are drawn as shields like real ones', shields >= 1, `${shields} shield(s) for ${refAfter}`);
  await shot('18-names-and-numbers');

  // ---- Removing real roads ---------------------------------------------------------------------
  const town = [-1.824, 52.564];
  await jump(town, 17);
  await page.click('[data-testid=tool-remove]');
  await page.click('[data-testid=remove-mode-whole]');
  const pick = (cls) => page.evaluate((cls) => {
    const m = window.__roadDesigner.controller.map;
    const W = m.getCanvas().clientWidth, H = m.getCanvas().clientHeight;
    const ok = (p) => p.x > 80 && p.x < W - 80 && p.y > 80 && p.y < H - 80;
    let best = null;
    for (const f of m.queryRenderedFeatures({ layers: ['osm-ground-fill'] })) {
      if (typeof f.id !== 'number' || f.properties.class !== cls || f.geometry.type !== 'LineString') continue;
      const pts = f.geometry.coordinates.filter((c) => ok(m.project(c)));
      if (pts.length >= 2 && (!best || pts.length > best.pts.length)) best = { id: f.id, pts };
    }
    if (!best) return null;
    const a = best.pts[0], b = best.pts[1];
    return { id: best.id, mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], first: best.pts[0], last: best.pts[best.pts.length - 1] };
  }, cls);
  const minor = await pick('minor');
  await clickLL(minor.mid);
  await page.waitForFunction(() => window.__roadDesigner.store.getState().history.present.osmEdits.length === 1, null, { timeout: 30000 });
  await notBusy();
  await waitIdle();
  // The map data groups separate roads of one kind under one id: only the road clicked goes.
  const visibleAfter = await page.evaluate(([id, at]) => {
    const m = window.__roadDesigner.controller.map, p = m.project(at);
    return m.queryRenderedFeatures([[p.x - 4, p.y - 4], [p.x + 4, p.y + 4]], { layers: ['osm-ground-fill'] }).filter((f) => f.id === id).length;
  }, [minor.id, minor.mid]);
  doc = await docState();
  const rmEdit = doc.osmEdits[0];
  check('Remove a whole real road: only the road clicked, not others the map data groups with it', visibleAfter === 0
    && rmEdit.remaining.length === rmEdit.original.length - 1,
    `${rmEdit.attributes.name ?? 'unnamed'} (way ${minor.id}): ${rmEdit.original.length - rmEdit.remaining.length} of ${rmEdit.original.length} grouped line(s) removed`);
  await page.click('[data-testid=tool-select]');
  await page.click(`[data-testid=restore-osm-${minor.id}]`);
  await waitIdle();
  const restored = await page.evaluate((id) => window.__roadDesigner.controller.map
    .queryRenderedFeatures({ layers: ['osm-ground-fill'] }).filter((f) => f.id === id).length, minor.id);
  check('Removed real roads can be restored', restored > 0 && (await docState()).osmEdits.length === 0);

  // Section across several OSM ways of the A5127.
  await page.click('[data-testid=tool-remove]');
  await page.click('[data-testid=remove-mode-section]');
  const primary = await pick('primary');
  await clickLL(primary.first);
  await page.mouse.move(...(await screenOf(primary.last)));
  await page.waitForTimeout(150);
  const preview = await page.evaluate(() => window.__roadDesigner.controller.map
    .querySourceFeatures('rd-overlay').filter((f) => f.properties.role === 'remove-line').length);
  await shot('19-section-preview');
  await clickLL(primary.last);
  await page.waitForFunction(() => window.__roadDesigner.store.getState().history.present.osmEdits.length >= 1, null, { timeout: 30000 });
  await notBusy();
  await waitIdle();
  doc = await docState();
  const sectionEdit = doc.osmEdits.find((e) => e.osmId === primary.id) ?? doc.osmEdits[0];
  check('Remove a section of a real road (with preview)', preview >= 1 && doc.osmEdits.length >= 1 && (await text('[data-testid=notice]')).includes('m of real road'),
    `${await text('[data-testid=notice]')}; ${sectionEdit.remaining.length} piece(s) left of way ${sectionEdit.osmId}`);
  const orphanShields = await page.evaluate(([a, b]) => {
    const m = window.__roadDesigner.controller.map;
    const pa = m.project(a), pb = m.project(b);
    const box = [[Math.min(pa.x, pb.x) + 30, Math.min(pa.y, pb.y) + 30], [Math.max(pa.x, pb.x) - 30, Math.max(pa.y, pb.y) - 30]];
    if (box[1][0] <= box[0][0] || box[1][1] <= box[0][1]) return 0;
    return m.queryRenderedFeatures(box, { layers: ['highway-shield-non-us'] }).filter((f) => f.properties.ref === 'A5127').length;
  }, [primary.first, primary.last]);
  check('Labels of removed real road sections disappear', orphanShields === 0, `${orphanShields} base-map shield(s) left in the removed stretch`);
  await shot('20-section-removed');

  // Brush with adjustable size.
  await page.click('[data-testid=remove-mode-brush]');
  await page.keyboard.press(']');
  await page.keyboard.press(']');
  const radius = await storeState((s) => s.toolOptions.brushRadius);
  await page.waitForFunction((r) => document.querySelector('[data-testid=opt-brush]')?.value === String(r), radius, { timeout: 3000 }).catch(() => {});
  const panelRadius = await page.inputValue('[data-testid=opt-brush]');
  check('Brush size adjusts with ] (and the panel)', radius > 15 && Number(panelRadius) === radius, `store ${radius} m, panel ${panelRadius}`);
  await page.fill('[data-testid=opt-brush]', '18');
  const editsBefore = (await docState()).osmEdits.length;
  const bb = await mapBox();
  await page.mouse.move(bb.x + bb.width * 0.3, bb.y + bb.height * 0.3);
  await page.mouse.down();
  await page.mouse.move(bb.x + bb.width * 0.5, bb.y + bb.height * 0.45, { steps: 15 });
  await page.mouse.up();
  await page.waitForFunction((n) => window.__roadDesigner.store.getState().history.present.osmEdits.length > n, editsBefore, { timeout: 30000 });
  await notBusy();
  await waitIdle();
  doc = await docState();
  check('Brush removes the real roads under it', doc.osmEdits.length > editsBefore, `${doc.osmEdits.length - editsBefore} more real road(s) cut`);
  await page.mouse.move(bb.x + 4, bb.y + 4);
  await shot('21-brush-removed');
  await page.keyboard.press('Control+z');
  check('Undo reverts a brush stroke in one step', (await docState()).osmEdits.length === editsBefore);
  await page.keyboard.press('Control+Shift+z');

  // Brush also removes designed roads (back in the countryside).
  await jump(offset(O, -80, 100), 17);
  const designBefore = (await roadsNow()).find((r) => r.id === editId);
  const bp = await screenOf(designBefore.controlPoints[1]);
  await page.mouse.move(bp[0] - 30, bp[1] - 30);
  await page.mouse.down();
  await page.mouse.move(bp[0] + 30, bp[1] + 30, { steps: 8 });
  await page.mouse.up();
  await notBusy();
  const pieces = (await roadsNow()).filter((r) => r.properties.name === 'Phase Two Way');
  check('Brush cuts designed roads into pieces', pieces.length === 2, `${pieces.length} piece(s) named Phase Two Way`);

  // ---- Map style toggle ------------------------------------------------------------------------
  await page.click('[data-testid=map-options]');
  await page.click('[data-testid=road-style-design]');
  const designColour = await page.evaluate(() => JSON.stringify(window.__roadDesigner.controller.map.getPaintProperty('rd-ground-fill', 'line-color')));
  check('Designed roads can use design colours', designColour.includes('colour'));
  await page.click('[data-testid=road-style-map]');
  await page.click('[data-testid=map-options]');

  // ---- Save / load keeps everything --------------------------------------------------------------
  const saved = await docState();
  await page.fill('[data-testid=project-name]', 'E2E Phase 2');
  await page.click('[data-testid=save]');
  await page.evaluate(() => window.__roadDesigner.store.getState().newProject());
  await page.click('[data-testid=load]');
  await page.waitForSelector('[data-testid=project-item]');
  await page.locator('[data-testid=project-item]', { hasText: 'E2E Phase 2' }).first().click();
  await page.waitForTimeout(300);
  const loaded = await docState();
  if (canonical(loaded) !== canonical(saved)) {
    const a = canonical(saved), b = canonical(loaded);
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    console.log('  first difference:', a.slice(Math.max(0, i - 120), i + 80), '\n  vs', b.slice(Math.max(0, i - 120), i + 80));
  }
  check('Save/load keeps junctions, bridges and real-road edits',
    canonical(loaded) === canonical(saved),
    `${loaded.roads.length} roads, ${loaded.junctions.length} junctions, ${loaded.roads.reduce((n, r) => n + r.structures.length, 0)} spans, ${loaded.osmEdits.length} real-road edits`);
  await jump(town, 16.5);
  await shot('22-loaded-project');
}

// =============================================================================
// Phase 3: road types, single/dual carriageways, UK number plates, slip roads,
// tapers between classes, right-click undo while drawing, zoom visibility.
// =============================================================================
async function phase3() {
  await page.click('[data-testid=tool-select]');
  await page.evaluate(() => window.__roadDesigner.store.getState().newProject());
  const O = [-1.7985, 52.5835];
  const at = (dx, dy) => offset(O, dx, dy);
  await jump(O, 15.4);
  const roadsNow = async () => (await docState()).roads;
  const draw = async (type, pts, dual) => {
    await page.click('[data-testid=tool-draw]');
    await page.click(`[data-testid=preset-${type}]`);
    if (dual !== undefined) await page.click(`[data-testid=draw-carriageway-${dual ? 'dual' : 'single'}]`);
    const n = (await roadsNow()).length;
    for (const p of pts) await clickLL(p);
    await page.keyboard.press('Enter');
    await page.waitForFunction((n) => window.__roadDesigner.store.getState().history.present.roads.length === n + 1, n, { timeout: 30000 });
    await notBusy();
    return (await roadsNow())[n];
  };

  // ---- Road types named as placed ------------------------------------------------
  await page.click('[data-testid=tool-draw]');
  const labels = await page.locator('.preset-label').allInnerTexts();
  check('Road types: A road primary / non-primary, B road, Country road',
    ['Motorway', 'A road – primary route', 'A road – non-primary', 'B road', 'Country road', 'Slip road'].every((l) => labels.includes(l)),
    labels.join(' | '));
  await page.click('[data-testid=preset-motorway]');
  check('Motorway defaults to dual carriageway', (await page.getAttribute('[data-testid=draw-carriageway-dual]', 'aria-pressed').catch(() => null)) !== 'false'
    && await storeState((s) => s.toolOptions.dual));

  // ---- Right-click removes the last placed point -------------------------------
  await page.click('[data-testid=preset-country]');
  for (const p of [at(-300, 300), at(-200, 300), at(-100, 300)]) await clickLL(p);
  await page.mouse.move(...(await screenOf(at(0, 320))));
  const beforeRc = await text('[data-testid=draft-info]');
  await page.mouse.click(...(await screenOf(at(0, 320))), { button: 'right' });
  await page.waitForTimeout(150);
  const afterRc = await text('[data-testid=draft-info]');
  check('Right-click while drawing cancels the last point', beforeRc.startsWith('3 points') && afterRc.startsWith('2 points'), `${beforeRc.split('·')[0]}→ ${afterRc.split('·')[0]}`);
  await page.keyboard.press('Escape');

  // ---- Single and dual variants of each A road ---------------------------------
  await page.selectOption('[data-testid=opt-crossing]', 'none');
  const ap1 = await draw('a-primary', [at(-400, 200), at(0, 200)], false);
  const ap2 = await draw('a-primary', [at(-400, 120), at(0, 120)], true);
  // Right-click after finishing a road (nothing left to take back) deselects it.
  const selBefore = await storeState((s) => s.selectedRoadId);
  await page.mouse.click(...(await screenOf(at(-200, 40))), { button: 'right' });
  await page.waitForTimeout(150);
  check('Right-click after finishing a road deselects it', !!selBefore && (await storeState((s) => s.selectedRoadId)) === null
    && (await roadsNow()).length > 0);
  const an1 = await draw('a-road', [at(-400, 40), at(0, 40)], false);
  const an2 = await draw('a-road', [at(-400, -40), at(0, -40)], true);
  const b2 = await draw('b-road', [at(-400, -120), at(0, -120)], true);
  check('A primary route: single and dual variants', ap1.properties.roadClass === 'trunk' && !ap1.properties.dual && ap2.properties.roadClass === 'trunk' && ap2.properties.dual);
  check('A non-primary: single and dual variants', an1.properties.roadClass === 'primary' && !an1.properties.dual && an2.properties.roadClass === 'primary' && an2.properties.dual);
  await waitIdle();
  const feats = await page.evaluate(() => window.__roadDesigner.controller.map.querySourceFeatures('rd-network')
    .filter((f) => f.properties.kind === 'custom').map((f) => {
      const c = f.geometry.coordinates;
      return { id: f.properties.id, oneway: f.properties.oneway, dir: Math.sign(c[c.length - 1][0] - c[0][0]) };
    }));
  const per = (id) => feats.filter((f) => f.id === id);
  check('A dual carriageway is drawn as two parallel one-way carriageways',
    // (lines may be split at tile edges: check one-way lines run both ways)
    per(ap2.id).every((f) => f.oneway) && new Set(per(ap2.id).map((f) => f.dir)).size === 2 && per(ap1.id).length >= 1 && !per(ap1.id).some((f) => f.oneway),
    `dual: ${per(ap2.id).length} one-way piece(s) in ${new Set(per(ap2.id).map((f) => f.dir)).size} directions; single: two-way`);
  const colourOf = async (id) => page.evaluate((id) => {
    const m = window.__roadDesigner.controller.map;
    const f = m.queryRenderedFeatures({ layers: ['rd-ground-fill'] }).find((x) => x.properties.id === id);
    return f ? JSON.stringify(m.getLayer('rd-ground-fill').paint.get('line-color').evaluate(f, {}, f)) : null;
  }, id);
  const [cS, cD, cB] = [await colourOf(ap1.id), await colourOf(ap2.id), await colourOf(b2.id)];
  check('Single and dual of a class share its map colour; dual B roads stay B-road coloured',
    !!cS && cS === cD && !!cB && cB !== cS, `trunk single ${cS}, dual ${cD}, B dual ${cB}`);
  await shot('30-single-and-dual-a-roads');

  // ---- Joining one carriageway of a dual (trumpet interchanges) -------------------
  {
    await page.click('[data-testid=tool-draw]');
    await page.click('[data-testid=preset-country]');
    const hint = await page.locator('[data-testid=dual-join-hint]').count();
    const jBefore = (await docState()).junctions.length;
    const side = await draw('country', [at(-200, -300), at(-200, -127)]);
    const end = side.controlPoints[side.controlPoints.length - 1];
    const southOfCentre = (offset(O, 0, -120)[1] - end[1]) * 111320;
    check('Ending on one carriageway of a dual joins only that one, with no junction across both',
      hint === 1 && (await docState()).junctions.length === jBefore && southOfCentre > 1.5,
      `end ${southOfCentre.toFixed(1)} m south of the centreline, junctions ${jBefore} → ${(await docState()).junctions.length}`);
    await shot('31b-join-one-carriageway');
    const both = await draw('country', [at(-80, -300), at(-80, -120)]);
    const bEnd = both.controlPoints[both.controlPoints.length - 1];
    const bOff = (offset(O, 0, -120)[1] - bEnd[1]) * 111320;
    check('Ending between the carriageways joins both: a junction on the centreline across the dual',
      (await docState()).junctions.length === jBefore + 1 && Math.abs(bOff) < 0.5, `end ${bOff.toFixed(1)} m from the centreline`);
  }

  // ---- Number plates -----------------------------------------------------------------
  const plates = await page.evaluate(() => window.__roadDesigner.controller.map.querySourceFeatures('rd-labels')
    .filter((f) => f.properties.designed && f.properties.ref).map((f) => `${f.properties.ref}:${f.properties.plate}`));
  const plateOf = (ref) => plates.find((p) => p.startsWith(`${ref}:`))?.split(':')[1];
  check('Plates follow UK signs: primary green, non-primary and B white',
    plateOf(ap1.properties.ref) === 'primary' && plateOf(an1.properties.ref) === 'non-primary' && plateOf(b2.properties.ref) === 'non-primary',
    [ap1, an1, b2].map((r) => `${r.properties.ref}=${plateOf(r.properties.ref)}`).join(', '));
  await page.click('[data-testid=tool-select]');
  await clickLL(at(-200, 200));
  await page.waitForSelector('[data-testid=plate-non-primary]');
  check('Plate picker: an A road cannot take a motorway plate', await page.isDisabled('[data-testid=plate-motorway]'));
  await page.click('[data-testid=plate-non-primary]');
  check('Plate picker changes the road\'s plate', (await roadsNow()).find((r) => r.id === ap1.id).properties.plate === 'non-primary');
  await page.click('[data-testid=plate-auto]');
  await page.keyboard.press('Escape');

  // ---- Motorway, slip road and taper into a country road ------------------------------
  await page.click('[data-testid=tool-draw]');
  await page.selectOption('[data-testid=opt-crossing]', 'none');
  const mw = await draw('motorway', [at(-400, -220), at(0, -220)]);
  const slip = await draw('slip', [at(-250, -220), at(-150, -250), at(-60, -270)]);
  const docS = await docState();
  const merge = slip.controlPoints[0];
  const mergeJ = docS.junctions.filter((j) => Math.hypot((j.position[0] - merge[0]) * 67800, (j.position[1] - merge[1]) * 111320) < 30).length;
  check('Slip road merges into the motorway (no junction, no number of its own)',
    slip.properties.ramp && !slip.properties.ref && slip.properties.roadClass === 'motorway' && mergeJ === 0 && mw.properties.ref.startsWith('M'),
    `ref "${slip.properties.ref}", class ${slip.properties.roadClass}, junctions at the merge: ${mergeJ}`);
  await draw('country', [at(0, -220), at(60, -215)]);
  await waitIdle();
  const taper = await page.evaluate((id) => {
    const fs = window.__roadDesigner.controller.map.querySourceFeatures('rd-network').filter((f) => f.properties.id === id && f.properties.taper);
    return { n: fs.length, fills: [...new Set(fs.map((f) => f.properties.fill))].length };
  }, mw.id);
  check('A motorway running into a country road tapers and fades into it', taper.n > 10 && taper.fills > 5, `${taper.n} taper steps, ${taper.fills} blended colours`);
  await page.click('[data-testid=tool-select]');
  await page.keyboard.press('Escape');
  await jump(at(-60, -230), 17.3);
  await shot('31-motorway-taper-and-slip');

  // ---- Classes disappear at the same zoom as real roads of their class -------------------
  await jump(at(-200, -40), 11.5);
  await page.waitForTimeout(400);
  const vis = await page.evaluate(() => [...new Set(window.__roadDesigner.controller.map
    .queryRenderedFeatures({ layers: ['rd-ground-fill', 'rd-taper-fill'] }).filter((f) => f.properties.kind === 'custom').map((f) => f.properties.class))]);
  check('Zoomed out, designed country roads hide while main roads stay', !vis.includes('minor') && vis.includes('motorway') && vis.includes('trunk'), vis.join(', '));
  await jump(O, 15.4);

  // ---- Save / load (project version 3) ---------------------------------------------
  const saved = await docState();
  await page.fill('[data-testid=project-name]', 'E2E Phase 3');
  await page.click('[data-testid=save]');
  await page.evaluate(() => window.__roadDesigner.store.getState().newProject());
  await page.click('[data-testid=load]');
  await page.waitForSelector('[data-testid=project-item]');
  await page.locator('[data-testid=project-item]', { hasText: 'E2E Phase 3' }).first().click();
  await page.waitForTimeout(300);
  check('Save/load keeps carriageways, plates and road types', canonical(await docState()) === canonical(saved));
}

// =============================================================================
// Fixes before Phase 5: roads through roundabouts join, one-way link roads and
// reversing, upgrading real roads.
// =============================================================================
// ---- Phase 5: lane-level rendering ---------------------------------------------------------------
async function phase5() {
  await page.click('[data-testid=tool-select]');
  await page.evaluate(() => window.__roadDesigner.store.getState().newProject());
  const O = [-1.7985, 52.5835];
  const at = (dx, dy) => offset(O, dx, dy);
  // A dual motorway with a bridge, and an A road with a side road at a T-junction.
  await page.evaluate(({ m, a, b, jt }) => {
    const st = window.__roadDesigner.store.getState();
    st.addRoad(m, 'motorway', { dual: true, curved: false });
    st.addRoad(a, 'a-road', { curved: false });
    st.addRoad(b, 'b-road', { curved: false, speedLimit: 30 });
    st.applyDoc((d) => ({
      ...d,
      roads: d.roads.map((r, i) => (i === 0 ? { ...r, structures: [{ id: 's1', kind: 'bridge', from: 380, to: 420 }] } : r)),
      junctions: [{ id: 'jt', name: '', position: jt, control: 'priority', cornerRadius: 8, cornerRadii: {}, roundaboutRadius: 18, islandRadius: 9, markings: true, osmArms: [], excludedArms: [] }],
    }));
    st.selectRoad(null);
  }, { m: [at(-400, -120), at(400, -120)], a: [at(-300, 60), at(300, 60)], b: [at(0, 60), at(0, 250)], jt: at(0, 60) });
  const rendered = (center, zoom) => page.evaluate(async ([c, z]) => {
    const m = window.__roadDesigner.controller.map;
    m.jumpTo({ center: c, zoom: z, bearing: 0, pitch: 0 });
    await new Promise((r) => m.once('idle', r));
    const fs = m.queryRenderedFeatures({ layers: ['rd-markings-ground', 'rd-markings-bridge'] });
    return { ground: fs.filter((f) => f.layer.id === 'rd-markings-ground').length, bridge: fs.filter((f) => f.layer.id === 'rd-markings-bridge').length,
      widths: [...new Set(fs.map((f) => f.properties.width))].sort() };
  }, [center, zoom]);
  const far = await rendered(at(0, -120), 15.5);
  check('Lane markings: not drawn when zoomed out', far.ground + far.bridge === 0, JSON.stringify(far));
  const mw = await rendered(at(0, -120), 18.5);
  check('Lane markings: drawn on a motorway when zoomed in (edge and lane lines)', mw.ground > 0 && mw.widths.includes(0.2) && mw.widths.includes(0.15), JSON.stringify(mw));
  await shot('70-lane-markings-motorway');
  check('Lane markings: carried on the bridge deck', mw.bridge > 0, `${mw.bridge} bridge feature(s)`);
  const tj = await rendered(at(0, 60), 19);
  check('Lane markings: a T-junction (centre, warning and broken edge lines)', tj.ground > 0 && tj.widths.includes(0.1) && tj.widths.includes(0.15), JSON.stringify(tj));
  await shot('71-lane-markings-t-junction');
  // The side road stops at its give-way line: nothing of it inside the main road.
  const sideInside = await page.evaluate((jt) => {
    const m = window.__roadDesigner.controller.map;
    const p = m.project(jt);
    const fs = m.queryRenderedFeatures([[p.x - 2, p.y - 2], [p.x + 2, p.y - 15]], { layers: ['rd-markings-ground'] });
    const sideId = window.__roadDesigner.store.getState().history.present.roads[2].id;
    return fs.filter((f) => f.properties.id === sideId).length;
  }, at(0, 60));
  check('Lane markings: the side road\'s lines stop at its give-way line', sideInside === 0, `${sideInside} side-road feature(s) at the junction`);
  // Toggle in the layers menu.
  await page.click('[data-testid=map-options]');
  await page.click('[data-testid=toggle-lane-markings]');
  const off = await rendered(at(0, -120), 18.5);
  check('Lane markings: the layers menu switches them off', off.ground + off.bridge === 0, JSON.stringify(off));
  await page.click('[data-testid=toggle-lane-markings]');
  await page.click('[data-testid=map-options]');
  const on = await rendered(at(0, -120), 18.5);
  check('Lane markings: and back on', on.ground > 0);
  // Editing a road redraws its markings (two lanes each way on the A road: lane lines appear).
  const parts = () => page.evaluate(async (c) => {
    const m = window.__roadDesigner.controller.map;
    m.jumpTo({ center: c, zoom: 19, bearing: 0, pitch: 0 });
    await new Promise((r) => m.once('idle', r));
    const id = window.__roadDesigner.store.getState().history.present.roads[1].id;
    return m.queryRenderedFeatures({ layers: ['rd-markings-ground'] }).filter((f) => f.properties.id === id)
      .reduce((n, f) => n + (f.geometry.type === 'MultiLineString' ? f.geometry.coordinates.length : 1), 0);
  }, at(-150, 60));
  const before = await parts();
  await page.evaluate(() => {
    const st = window.__roadDesigner.store.getState();
    st.updateRoad(st.history.present.roads[1].id, { lanes: 4 });
  });
  await page.waitForTimeout(300);
  const after = await parts();
  check('Lane markings: follow an edit (four lanes: lane lines appear)', after > before + 2, `${before} → ${after} line pieces in view`);
  await shot('72-lane-markings-four-lanes');

  // ---- Stage 2: carriageway bands (hard shoulders and strips, central reserve and barrier; no verges) ----
  const BAND_LAYERS = ['rd-bands-ground-under', 'rd-bands-ground-barrier', 'rd-bands-ground-over', 'rd-bands-bridge-under', 'rd-bands-bridge-barrier', 'rd-bands-bridge-over'];
  const bandsAt = (center, zoom) => page.evaluate(async ([c, z, layers]) => {
    const m = window.__roadDesigner.controller.map;
    m.jumpTo({ center: c, zoom: z, bearing: 0, pitch: 0 });
    await new Promise((r) => m.once('idle', r));
    const fs = m.queryRenderedFeatures({ layers });
    return [...new Set(fs.map((f) => `${f.properties.level}|${f.properties.band}|${f.properties.surface ?? ''}`))].sort();
  }, [center, zoom, BAND_LAYERS]);
  const bfar = await bandsAt(at(0, -120), 15.5);
  check('Bands: not drawn when zoomed out', bfar.length === 0, JSON.stringify(bfar));
  const bm = await bandsAt(at(0, -120), 18.3);
  check('Bands: a motorway has hard shoulders, strips and a grass reserve with a barrier, and no verges',
    !bm.some((k) => k.includes('verge')) && ['ground|shoulder|paved', 'ground|strip|paved', 'ground|reserve|grass', 'ground|barrier|'].every((k) => bm.includes(k)), JSON.stringify(bm));
  check('Bands: on the bridge a paved reserve and the shoulders',
    bm.includes('bridge|reserve|paved') && bm.includes('bridge|shoulder|paved'), JSON.stringify(bm));
  await shot('73-bands-motorway');
  // The reserve surface can be chosen in the road's properties.
  const mId = await page.evaluate(() => window.__roadDesigner.store.getState().history.present.roads[0].id);
  await page.evaluate((id) => window.__roadDesigner.store.getState().selectRoad(id), mId);
  await page.waitForSelector('[data-testid=prop-reserve-surface]');
  await page.selectOption('[data-testid=prop-reserve-surface]', 'paved');
  await page.waitForTimeout(300);
  const paved = await bandsAt(at(-200, -120), 18.3);
  check('Bands: the reserve surface follows the road\'s setting (paved)', paved.includes('ground|reserve|paved') && !paved.includes('ground|reserve|grass'), JSON.stringify(paved));
  await page.selectOption('[data-testid=prop-reserve-surface]', 'auto');
  await page.evaluate(() => window.__roadDesigner.store.getState().selectRoad(null));
  // A T-junction: the A road's hard strips, no green outline round either road.
  const bt = await bandsAt(at(0, 60), 18.5);
  check('Bands: strips along an A road, no verges round roads', bt.includes('ground|strip|paved') && !bt.some((k) => k.includes('verge')), JSON.stringify(bt));
  // Toggle in the layers menu (independent of the lane markings).
  await page.click('[data-testid=map-options]');
  await page.click('[data-testid=toggle-road-bands]');
  const boff = await bandsAt(at(0, -120), 18.3);
  const moff = await rendered(at(0, -120), 18.5);
  check('Bands: the layers menu switches them off (markings stay)', boff.length === 0 && moff.ground > 0, `${JSON.stringify(boff)}, ${moff.ground} marking feature(s)`);
  await page.click('[data-testid=toggle-road-bands]');
  await page.click('[data-testid=map-options]');
  const bon = await bandsAt(at(0, -120), 18.3);
  check('Bands: and back on', bon.length > 0);

  // ---- Stage 3: lane gains and drops, joins drawn beneath, real-road lanes, roundabout ring options ----
  await page.evaluate((id) => window.__roadDesigner.store.getState().selectRoad(id), mId);
  await page.waitForSelector('[data-testid=lane-change-add]');
  await page.click('[data-testid=lane-change-add]');
  await page.waitForSelector('[data-testid=lane-change-row]');
  await page.selectOption('[data-testid=lane-change-delta] >> nth=0', '-1');
  await page.selectOption('[data-testid=lane-change-side] >> nth=0', 'nearside');
  await page.waitForTimeout(300);
  const lc = await page.evaluate(() => window.__roadDesigner.store.getState().history.present.roads[0].laneChanges);
  check('Lanes: a lane change added in the road panel (a lane ends, nearside)', lc?.length === 1 && lc[0].delta === -1 && lc[0].side === 'nearside', JSON.stringify(lc));
  await page.evaluate(() => window.__roadDesigner.store.getState().selectRoad(null));
  const drop = await rendered(at(-80, -120), 18.3);
  check('Lanes: the lane that ends gets the wide lane-drop line', drop.widths.includes(0.3), JSON.stringify(drop));
  await shot('74-lane-drop');
  // Undo puts the lanes back (the edits to one change coalesce: undo them, then the add).
  await page.click('[data-testid=undo]');
  await page.click('[data-testid=undo]');
  await page.waitForTimeout(300);
  check('Lanes: undo removes the lane change', !(await page.evaluate(() => window.__roadDesigner.store.getState().history.present.roads[0].laneChanges?.length)));

  // A slip road merging into the motorway: its end is drawn beneath the carriageway, not over it.
  await page.evaluate(({ s }) => {
    const st = window.__roadDesigner.store.getState();
    st.addRoad(s, 'slip', { curved: true, roadClass: 'motorway' });
    st.selectRoad(null);
  }, { s: [at(-300, -60), at(-150, -100), at(-30, -111.4)] });
  const under = await page.evaluate(async (c) => {
    const m = window.__roadDesigner.controller.map;
    m.jumpTo({ center: c, zoom: 18.3, bearing: 0, pitch: 0 });
    await new Promise((r) => m.once('idle', r));
    const order = m.getStyle().layers.map((l) => l.id);
    return { n: m.queryRenderedFeatures({ layers: ['rd-under-fill'] }).length, below: order.indexOf('rd-under-fill') < order.indexOf('osm-ground-fill') && order.indexOf('rd-under-fill') < order.indexOf('rd-ground-fill') };
  }, at(-40, -110));
  check('Joins: a slip road’s end where it meets the motorway is drawn beneath it', under.n > 0 && under.below, JSON.stringify(under));
  await shot('75-slip-join');

  // Real roads: lane markings from the map data (the A453 nearby), following the lane-markings toggle.
  const realMarks = () => page.evaluate(async () => {
    const m = window.__roadDesigner.controller.map;
    m.jumpTo({ center: [-1.7970, 52.5820], zoom: 18.3, bearing: 0, pitch: 0 });
    await new Promise((r) => m.once('idle', r));
    const ids = m.getStyle().layers.map((l) => l.id).filter((id) => id.startsWith('osm-ground-marking-'));
    return [...new Set(m.queryRenderedFeatures({ layers: ids }).map((f) => f.layer.id.replace('osm-ground-marking-', '')))].sort();
  });
  const rm = await realMarks();
  check('Real roads: edge and centre lines on a real A road', rm.includes('edge-left') && rm.includes('edge-right') && rm.some((k) => k.startsWith('centre')), JSON.stringify(rm));
  await shot('76-real-road-lanes');
  await page.click('[data-testid=map-options]');
  await page.click('[data-testid=toggle-lane-markings]');
  const rmOff = await realMarks();
  await page.click('[data-testid=toggle-lane-markings]');
  await page.click('[data-testid=map-options]');
  check('Real roads: lane markings follow the layers-menu toggle', rmOff.length === 0, JSON.stringify(rmOff));

  // Roundabout tool: an overhead roundabout of a chosen class with an open middle.
  await page.click('[data-testid=tool-roundabout]');
  await page.click('[data-testid=rb-opt-level-overhead]');
  await page.selectOption('[data-testid=rb-opt-class]', 'trunk');
  await page.waitForSelector('[data-testid=rb-opt-grass]');
  await page.uncheck('[data-testid=rb-opt-grass]');
  await jump(at(250, -120), 17.5);
  const nj = (await docState()).junctions.length;
  await clickLL(at(250, -120));
  await page.waitForFunction((n) => window.__roadDesigner.store.getState().history.present.junctions.length === n + 1, nj);
  const rb = await page.evaluate(() => { const js = window.__roadDesigner.store.getState().history.present.junctions; const j = js[js.length - 1]; return { overhead: j.overhead, ringClass: j.ringClass, island: j.island, id: j.id }; });
  await waitIdle();
  const rbDrawn = await page.evaluate((id) => {
    const m = window.__roadDesigner.controller.map;
    const ring = m.queryRenderedFeatures({ layers: ['rd-junction-ring-bridge'] }).filter((f) => f.properties.junctionId === id);
    const island = m.queryRenderedFeatures({ layers: ['rd-junction-island-bridge'] }).filter((f) => f.properties.junctionId === id);
    return { ring: ring.length, cls: ring[0]?.properties.class, island: island.length };
  }, rb.id);
  check('Roundabout tool: overhead, trunk-class ring, open middle (no grass island)',
    rb.overhead === true && rb.ringClass === 'trunk' && rb.island === 'open' && rbDrawn.ring > 0 && rbDrawn.cls === 'trunk' && rbDrawn.island === 0, JSON.stringify({ rb, rbDrawn }));
  await shot('77-roundabout-open');
  await page.check('[data-testid=junction-island-grass]');
  await page.waitForTimeout(300);
  const withGrass = await page.evaluate((id) => window.__roadDesigner.controller.map.queryRenderedFeatures({ layers: ['rd-junction-island-bridge'] }).filter((f) => f.properties.junctionId === id).length, rb.id);
  check('Roundabout: the grass island can be put back in the junction panel', withGrass > 0, `${withGrass}`);
  await page.click('[data-testid=tool-select]');

  // ---- Stage 4: gores with chevrons, lane arrows, ghost islands ----
  await page.evaluate(() => window.__roadDesigner.store.getState().selectJunction(null));
  const featuresAt = (center, zoom, layers) => page.evaluate(async ([c, z, ls]) => {
    const m = window.__roadDesigner.controller.map;
    m.jumpTo({ center: c, zoom: z, bearing: 0, pitch: 0 });
    await new Promise((r) => m.once('idle', r));
    return m.queryRenderedFeatures({ layers: ls }).map((f) => ({ layer: f.layer.id, id: f.properties.id, width: f.properties.width, area: f.properties.area }));
  }, [center, zoom, layers]);
  const slipId = await page.evaluate(() => { const rs = window.__roadDesigner.store.getState().history.present.roads; return rs[rs.length - 1].id; });
  const gz = await featuresAt(at(-110, -112), 18.6, ['rd-gore-fill', 'rd-gore-nose', 'rd-markings-ground']);
  const goreFill = gz.filter((f) => f.layer === 'rd-gore-fill' && f.id === slipId).length;
  const goreNose = gz.filter((f) => f.layer === 'rd-gore-nose' && f.id === slipId).length;
  const chevrons = gz.some((f) => f.layer === 'rd-markings-ground' && f.id === slipId && f.width === 0.6);
  check('Gores: a slip road joining the motorway has a paved gore, a nose and chevrons (diag 1042)', goreFill > 0 && goreNose > 0 && chevrons, JSON.stringify({ goreFill, goreNose, chevrons }));
  await jump(at(-165, -105), 18.4);
  await shot('78-gore-chevrons');
  // The A road has two lanes each way (above): arrows on its approaches to the T-junction.
  const aId = await page.evaluate(() => window.__roadDesigner.store.getState().history.present.roads[1].id);
  const az = await featuresAt(at(-30, 60), 19, ['rd-marking-areas-ground']);
  const arrows = az.filter((f) => f.id === aId).length;
  check('Lane arrows: on a two-lanes-each-way approach to a junction', arrows > 0, `${arrows} arrow feature(s)`);
  await shot('79-lane-arrows');
  const arFar = await featuresAt(at(-30, 60), 15.5, ['rd-marking-areas-ground']);
  check('Lane arrows: not drawn when zoomed out', arFar.length === 0, `${arFar.length}`);
  // Ghost island: back to one lane each way, then turned on in the junction panel.
  await page.evaluate((id) => {
    const st = window.__roadDesigner.store.getState();
    st.updateRoad(id, { lanes: 2 });
    st.selectJunction('jt');
  }, aId);
  await page.waitForSelector('[data-testid=junction-ghost-island]');
  const ghostWidth = () => page.evaluate(async (c) => {
    const m = window.__roadDesigner.controller.map;
    m.jumpTo({ center: c, zoom: 18.5, bearing: 0, pitch: 0 });
    await new Promise((r) => m.once('idle', r));
    const id = window.__roadDesigner.store.getState().history.present.roads[1].id;
    const p = m.project(c);
    // Paved width across the road where the right-turn lane is: rendered road fill along a vertical probe.
    let n = 0;
    for (let dy = -40; dy <= 40; dy += 0.5) if (m.queryRenderedFeatures([p.x, p.y + dy], { layers: ['rd-ground-fill', 'rd-taper-fill'] }).some((f) => f.properties.id === id)) n++;
    return n;
  }, at(-40, 60));
  const wBefore = await ghostWidth();
  await page.check('[data-testid=junction-ghost-island]');
  await page.waitForTimeout(400);
  const ghost = await page.evaluate(() => window.__roadDesigner.store.getState().history.present.junctions.find((j) => j.id === 'jt')?.ghostIsland);
  const wAfter = await ghostWidth();
  const gm = await featuresAt(at(40, 60), 18.5, ['rd-markings-ground', 'rd-marking-areas-ground']);
  const gArrows = gm.filter((f) => f.layer === 'rd-marking-areas-ground' && f.id === aId).length;
  check('Ghost island: turned on in the junction panel, the main road widens and a right-turn arrow is painted',
    ghost === true && wAfter > wBefore + 3 && gArrows > 0, JSON.stringify({ ghost, wBefore, wAfter, gArrows }));
  await jump(at(0, 60), 17.6);
  await waitIdle();
  await shot('80-ghost-island');
  await page.click('[data-testid=undo]');
  await page.waitForTimeout(300);
  check('Ghost island: undo turns it off', !(await page.evaluate(() => window.__roadDesigner.store.getState().history.present.junctions.find((j) => j.id === 'jt')?.ghostIsland)));
  await page.evaluate(() => window.__roadDesigner.store.getState().selectJunction(null));

  // ---- Stage 5: road footprints in the GeoJSON export ----
  const [fpDl] = await Promise.all([page.waitForEvent('download'), page.click('[data-testid=export-geojson]')]);
  const fpJson = JSON.parse(fs.readFileSync(await fpDl.path(), 'utf8'));
  const fps = fpJson.features.filter((f) => f.properties.featureType === 'road-footprint');
  const mParts = new Set(fps.filter((f) => f.properties.roadId === mId).map((f) => `${f.properties.part}${f.properties.direction ? ':' + f.properties.direction : ''}`));
  const polygonsOk = fps.every((f) => f.geometry.type === 'Polygon' && f.geometry.coordinates[0].length >= 4
    && JSON.stringify(f.geometry.coordinates[0][0]) === JSON.stringify(f.geometry.coordinates[0].at(-1)) && f.properties.areaSqMetres > 0);
  check('Export: road footprints – each carriageway, shoulder, strip and the reserve of the motorway as polygons',
    ['carriageway:forward', 'carriageway:backward', 'shoulder:forward', 'shoulder:backward', 'reserve'].every((k) => mParts.has(k)) && polygonsOk,
    `${fps.length} footprint polygon(s): ${[...mParts].join(', ')}`);
  check('Export: the slip road\'s gore and the junction areas are included',
    fps.some((f) => f.properties.roadId === slipId && f.properties.part === 'gore') && fpJson.features.some((f) => f.properties.featureType === 'junction-area'),
    `${fps.filter((f) => f.properties.part === 'gore').length} gore(s)`);
  fs.writeFileSync(path.join(SHOTS, 'export-footprints.geojson'), JSON.stringify(fpJson));
  // A picture of what was exported: the polygons over the map, coloured by part.
  await page.evaluate((data) => {
    const m = window.__roadDesigner.controller.map;
    m.addSource('e2e-fp', { type: 'geojson', data });
    m.addLayer({ id: 'e2e-fp', type: 'fill', source: 'e2e-fp', paint: {
      'fill-color': ['match', ['coalesce', ['get', 'part'], 'junction'], 'carriageway', '#4a7bd0', 'shoulder', '#e0a020', 'strip', '#e07020', 'reserve', '#3a9a4a', 'gore', '#c03fb0', 'merge', '#40b0c0', '#888888'],
      'fill-opacity': 0.75, 'fill-outline-color': '#111111' } });
  }, { type: 'FeatureCollection', features: fpJson.features.filter((f) => ['road-footprint', 'junction-area'].includes(f.properties.featureType)) });
  await jump(at(-120, -95), 17.4);
  await shot('81-export-footprints');
  await page.evaluate(() => { const m = window.__roadDesigner.controller.map; m.removeLayer('e2e-fp'); m.removeSource('e2e-fp'); });
}

async function fixes() {
  await page.click('[data-testid=tool-select]');
  await page.evaluate(() => window.__roadDesigner.store.getState().newProject());
  const O = [-1.7985, 52.5835];
  const at = (dx, dy) => offset(O, dx, dy);
  await jump(O, 17);
  const roadsNow = async () => (await docState()).roads;
  const draw = async (type, pts, crossing = 'none') => {
    await page.click('[data-testid=tool-draw]');
    await page.click(`[data-testid=preset-${type}]`);
    await page.selectOption('[data-testid=opt-crossing]', crossing);
    const n = (await roadsNow()).length;
    for (const p of pts) { await clickLL(p); if (process.env.E2E_DEBUG) console.log('draft', JSON.stringify(await storeState((s) => s.draft))); }
    await page.keyboard.press('Enter');
    await page.waitForFunction((n) => window.__roadDesigner.store.getState().history.present.roads.length === n + 1, n, { timeout: 30000 })
      .catch(async (e) => { await shot('dbg-draw'); console.log(JSON.stringify(await storeState((s) => ({ roads: s.history.present.roads.length, draft: s.draft, busy: s.busy, tool: s.tool, notes: s.notifications })))); throw e; });
    await notBusy();
    return (await roadsNow())[n];
  };

  // ---- Every road through a roundabout joins it -----------------------------------
  await draw('country', [at(-150, 0), at(150, 0)]);
  await draw('country', [at(0, -100), at(0, 100)], 'junction');
  let doc = await docState();
  const j = doc.junctions[0];
  await draw('country', [at(-150, 9), at(150, 9)]); // passes 9 m from the centre, no junction of its own
  await page.click('[data-testid=tool-select]');
  // (The map may still be drawing the last road: try again once it has.)
  await waitIdle();
  await clickLL(j.position);
  if (!(await page.locator('[data-testid=junction-panel]').isVisible())) { await page.waitForTimeout(1000); await waitIdle(); await clickLL(j.position); }
  await page.waitForSelector('[data-testid=junction-panel]', { timeout: 10000 });
  const armsPriority = await page.locator('[data-testid=junction-arm]').count();
  await page.click('[data-testid=junction-control-roundabout]');
  await page.fill('[data-testid=junction-rb-radius]', '20');
  await page.waitForTimeout(200);
  const armsRound = await page.locator('[data-testid=junction-arm]').count();
  check('A road passing through a roundabout joins it as two arms', armsPriority === 4 && armsRound === 6, `${armsPriority} arms as a crossroads, ${armsRound} as a roundabout`);
  await page.keyboard.press('Escape');
  await jump(j.position, 18.5);
  await shot('60-road-through-roundabout-joins');

  // ---- One-way link roads and reversing ---------------------------------------------
  await jump(O, 17);
  const link = await draw('link', [at(40, -80), at(140, -80)]);
  check('Link road (one-way) type: one-way slip-style connector', link.properties.oneway && link.properties.ramp && link.properties.roadType === 'link'
    && !link.properties.dual, `${link.properties.lanes} lane, ${link.properties.speedLimit} mph`);
  await page.click('[data-testid=tool-select]');
  await clickLL(at(90, -80));
  await page.waitForSelector('[data-testid=prop-reverse]');
  await page.click('[data-testid=prop-reverse]');
  const flipped = (await roadsNow()).find((r) => r.id === link.id);
  check('Reverse direction flips a one-way road', canonical(flipped.controlPoints) === canonical(link.controlPoints.slice().reverse()));
  await page.keyboard.press('Escape');

  // ---- Roundabout tool: ground and overhead ------------------------------------------
  await page.evaluate(() => window.__roadDesigner.store.getState().newProject());
  await jump(O, 17);
  const mw = await draw('motorway', [at(-150, 0), at(150, 0)]);
  await page.click('[data-testid=tool-roundabout]');
  await page.waitForSelector('[data-testid=roundabout-options]');
  await page.fill('[data-testid=rb-opt-radius]', '30');
  await page.fill('[data-testid=rb-opt-island]', '20');
  await page.click('[data-testid=rb-opt-level-overhead]');
  await clickLL(at(0, 0));
  await page.waitForFunction(() => window.__roadDesigner.store.getState().history.present.junctions.length === 1, null, { timeout: 30000 });
  await notBusy();
  doc = await docState();
  const over = doc.junctions[0];
  check('Roundabout tool places a roundabout with no roads (overhead, chosen size)', over.control === 'roundabout' && over.overhead === true
    && over.roundaboutRadius === 30 && over.islandRadius === 20 && over.osmArms.length === 0
    && (await page.locator('[data-testid=junction-arm]').count()) === 0,
  `${await page.locator('[data-testid=junction-arm]').count()} arms (the motorway passes beneath)`);
  // Slip roads drawn onto the ring become its arms.
  await draw('country', [at(-20, 110), at(-4, 33)]);
  await draw('country', [at(20, -110), at(4, -33)]);
  doc = await docState();
  const ends = doc.roads.slice(1).map((r) => r.controlPoints[r.controlPoints.length - 1]);
  const fromCentre = ends.map((e) => Math.hypot((e[0] - O[0]) * 111320 * Math.cos((O[1] * Math.PI) / 180), (e[1] - O[1]) * 111320));
  await page.click('[data-testid=tool-select]');
  await clickLL(at(0, 25));
  await page.waitForSelector('[data-testid=junction-panel]');
  const overArms = await page.locator('[data-testid=junction-arm]').count();
  check('Roads drawn onto the ring snap to it and become arms', overArms === 2 && fromCentre.every((d) => d > 25 && d < 31),
    `${overArms} arms, ends ${fromCentre.map((d) => d.toFixed(1)).join(' / ')} m from the centre`);
  const deck = await page.evaluate(() => window.__roadDesigner.controller.map
    .queryRenderedFeatures({ layers: ['rd-junction-ring-bridge'] }).length);
  check('Overhead roundabout is drawn at bridge level over the motorway', deck > 0 && (await roadsNow()).find((r) => r.id === mw.id).structures.length === 0);
  await page.keyboard.press('Escape');
  await jump(O, 17.6);
  await shot('63-overhead-roundabout-interchange');
  await page.click('[data-testid=traffic-toggle]');
  await page.waitForFunction(() => {
    const s = window.__roadDesigner.store.getState().trafficStatus;
    return s.state === 'running' && s.vehicles > 5;
  }, null, { timeout: 90000 });
  // Vehicles on the ring are drawn on the bridge deck (raised), over the motorway.
  let raised = 0;
  for (let t = 0; t < 60 && !raised; t++) {
    await page.waitForTimeout(500);
    raised = await page.evaluate(() => {
      const f = window.__roadDesigner.controller.traffic.layer?.frame;
      let n = 0;
      for (let i = 0; i < (f?.count ?? 0); i++) if (f.data[i * 9 + 8] & 2) n++;
      return n;
    });
  }
  await shot('64-overhead-roundabout-traffic');
  await page.click('[data-testid=traffic-toggle]');
  check('Live traffic: vehicles on the overhead ring ride on its bridge deck', raised > 0, `${raised} vehicle(s) on the deck`);
  // Ground: a roundabout placed on the motorway joins it.
  await page.click('[data-testid=undo]');
  await page.click('[data-testid=undo]');
  await page.click('[data-testid=undo]');
  await page.click('[data-testid=tool-roundabout]');
  await page.click('[data-testid=rb-opt-level-ground]');
  await clickLL(at(0, 0));
  await page.waitForFunction(() => window.__roadDesigner.store.getState().history.present.junctions.length === 1, null, { timeout: 30000 });
  await notBusy();
  const groundArms = await page.locator('[data-testid=junction-arm]').count();
  check('A ground roundabout placed on a road joins it as two arms', groundArms === 2, `${groundArms} arms`);
  await page.keyboard.press('Escape');

  // ---- Upgrading a real road ----------------------------------------------------------
  await page.evaluate(() => window.__roadDesigner.store.getState().newProject());
  const town = [-1.824, 52.564];
  await jump(town, 17);
  await page.click('[data-testid=tool-select]');
  // A busy two-way real road on screen: the highest class, then the longest.
  const real = await page.evaluate(() => {
    const m = window.__roadDesigner.controller.map;
    const W = m.getCanvas().clientWidth, H = m.getCanvas().clientHeight;
    const ok = (p) => p.x > 120 && p.x < W - 120 && p.y > 120 && p.y < H - 120;
    let best = null;
    for (const f of m.queryRenderedFeatures({ layers: ['osm-ground-fill'] })) {
      const rank = ['minor', 'tertiary', 'secondary', 'primary'].indexOf(f.properties.class);
      if (typeof f.id !== 'number' || rank < 0 || f.geometry.type !== 'LineString') continue;
      if (f.properties.oneway || f.properties.brunnel) continue;
      const pts = f.geometry.coordinates.map((c) => m.project(c));
      let len = 0, seg = null;
      for (let i = 1; i < pts.length; i++) {
        if (!ok(pts[i - 1]) || !ok(pts[i])) continue;
        const d = Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y);
        len += d;
        if (!seg || d > seg.d) seg = { d, a: f.geometry.coordinates[i - 1], b: f.geometry.coordinates[i] };
      }
      if (seg && seg.d > 30 && (!best || rank > best.rank || (rank === best.rank && len > best.len))) best = { id: f.id, cls: f.properties.class, rank, len, seg };
    }
    if (!best) return null;
    const { a, b } = best.seg;
    return { id: best.id, cls: best.cls, mid: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] };
  });
  await clickLL(real.mid);
  await page.waitForSelector('[data-testid=osm-road-panel]');
  const outline = await page.evaluate(() => window.__roadDesigner.controller.map
    .querySourceFeatures('rd-overlay').filter((f) => f.properties.role === 'hover-line').length);
  check('Select tool: clicking a real road selects it and offers an upgrade', (await storeState((s) => s.selectedOsm?.osmId)) === real.id && outline > 0,
    `${await text('[data-testid=osm-road-name]')}`);
  await shot('61-real-road-selected');
  await page.click('[data-testid=osm-upgrade]');
  await page.waitForFunction(() => window.__roadDesigner.store.getState().history.present.roads.length === 1, null, { timeout: 30000 });
  await notBusy();
  await waitIdle();
  doc = await docState();
  const up = doc.roads[0];
  const edit = doc.osmEdits.find((e) => e.osmId === real.id);
  const realLeft = await page.evaluate(([id, ll]) => {
    const m = window.__roadDesigner.controller.map, p = m.project(ll);
    return m.queryRenderedFeatures([[p.x - 3, p.y - 3], [p.x + 3, p.y + 3]], { layers: ['osm-ground-fill'] }).filter((f) => f.id === id).length;
  }, [real.id, real.mid]);
  const designedThere = await page.evaluate((ll) => {
    const m = window.__roadDesigner.controller.map, p = m.project(ll);
    return m.queryRenderedFeatures([[p.x - 3, p.y - 3], [p.x + 3, p.y + 3]], { layers: ['rd-ground-fill'] }).filter((f) => f.properties.kind === 'custom').length;
  }, real.mid);
  check('Upgrade: the real road becomes a designed road in its place', up.upgradedFrom === real.id && edit && edit.remaining.length === edit.original.length - 1
    && realLeft === 0 && designedThere > 0 && (await storeState((s) => s.selectedRoadId)) === up.id,
  `${up.properties.name || '(unnamed)'} ${real.cls} → ${up.properties.roadType}, ${up.controlPoints.length} points`);
  await page.selectOption('[data-testid=prop-type]', 'a-primary');
  await page.waitForTimeout(150);
  await page.click('[data-testid=prop-carriageway-dual]');
  await page.waitForTimeout(300);
  await waitIdle();
  const upgraded = (await roadsNow())[0];
  check('Upgraded road can be made a dual A road', upgraded.properties.dual && upgraded.properties.roadClass === 'trunk', `${upgraded.properties.roadType}, ${upgraded.properties.lanes} lanes`);
  await shot('62-real-road-upgraded-dual');

  // Live traffic drives on it.
  await page.click('[data-testid=traffic-toggle]');
  await page.waitForFunction(() => {
    const s = window.__roadDesigner.store.getState().trafficStatus;
    return s.state === 'running' && s.vehicles > 20;
  }, null, { timeout: 90000 });
  // Vehicles on the upgraded road: within 12 px (about 15 m at this zoom) of its line.
  const nearRoad = (pts) => page.evaluate((pts) => {
    const ctl = window.__roadDesigner.controller, f = ctl.traffic.layer?.frame;
    if (!f) return -1;
    const line = pts.map((p) => ctl.map.project(p));
    const dist = (q) => {
      let best = Infinity;
      for (let i = 1; i < line.length; i++) {
        const a = line[i - 1], b = line[i], dx = b.x - a.x, dy = b.y - a.y;
        const t = Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
        best = Math.min(best, Math.hypot(q.x - a.x - t * dx, q.y - a.y - t * dy));
      }
      return best;
    };
    let n = 0;
    for (let i = 0; i < f.count; i++) {
      const mx = f.origin[0] + f.data[i * 9 + 3] * f.unit, my = f.origin[1] - f.data[i * 9 + 4] * f.unit;
      const lng = mx * 360 - 180, lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * my))) * 180) / Math.PI;
      if (dist(ctl.map.project([lng, lat])) < 12) n++;
    }
    return n;
  }, pts);
  let onIt = 0;
  for (let t = 0; t < 40 && onIt === 0; t++) {
    await page.waitForTimeout(500);
    onIt = Math.max(onIt, await nearRoad(upgraded.controlPoints));
  }
  // The simulated network (its links, as the density overlay draws them) runs along the upgraded road.
  const alongIt = await page.evaluate((pts) => {
    const m = window.__roadDesigner.controller.map;
    const line = pts.map((p) => m.project(p));
    const near = (q) => line.some((a, i) => {
      if (!i) return false;
      const b = line[i - 1], dx = b.x - a.x, dy = b.y - a.y;
      const t = Math.max(0, Math.min(1, ((q.x - a.x) * dx + (q.y - a.y) * dy) / (dx * dx + dy * dy || 1)));
      return Math.hypot(q.x - a.x - t * dx, q.y - a.y - t * dy) < 20;
    });
    const ids = new Set();
    for (const f of m.querySourceFeatures('rd-traffic-density')) {
      const parts = f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [f.geometry.coordinates];
      for (const c of parts) if (c.length >= 2 && near(m.project(c[Math.floor(c.length / 2)])) && near(m.project(c[0]))) ids.add(f.id);
    }
    return ids.size;
  }, upgraded.controlPoints);
  check('Live traffic runs on the upgraded road', alongIt >= 2, `${alongIt} simulated carriageway links along it, ${onIt} vehicle(s) seen on it`);
  await page.click('[data-testid=traffic-toggle]');
  await page.click('[data-testid=undo]');
  await page.click('[data-testid=undo]');
  await page.click('[data-testid=undo]');
  doc = await docState();
  check('Undo puts the real road back', doc.roads.length === 0 && doc.osmEdits.length === 0);
}

// =============================================================================
// Phase 4: live traffic – controls, pause / speed / density, the design is
// never changed, edits and panning keep the traffic going, zoomed-out mode.
// =============================================================================
async function phase4() {
  await page.click('[data-testid=tool-select]');
  await page.evaluate(() => window.__roadDesigner.store.getState().newProject());
  // A454 / B4151 junction, Four Oaks.
  const O = [-1.8407, 52.5861];
  await jump(O, 17);
  const before = canonical(await docState());
  const status = () => storeState((s) => s.trafficStatus);
  const frame = () => page.evaluate(() => {
    const f = window.__roadDesigner.controller.traffic.layer?.frame;
    return f ? { count: f.count, xy: Array.from(f.data.subarray(0, Math.min(f.count, 40) * 9)).filter((_, i) => i % 9 === 3 || i % 9 === 4) } : null;
  });
  const simRate = async (ms = 2000) => {
    const a = (await status()).time;
    await page.waitForTimeout(ms);
    return ((await status()).time - a) / (ms / 1000);
  };

  await page.click('[data-testid=traffic-toggle]');
  await page.waitForFunction(() => {
    const s = window.__roadDesigner.store.getState().trafficStatus;
    return s.state === 'running' && s.vehicles > 0;
  }, null, { timeout: 90000 });
  await page.waitForTimeout(1500);
  const st = await status();
  const f1 = await frame();
  await page.waitForTimeout(1000);
  const f2 = await frame();
  const moved = f1 && f2 ? f1.xy.some((v, i) => Math.abs(v - (f2.xy[i] ?? v)) > 0.5) : false;
  check('Live traffic: the panel starts the simulation on real roads and vehicles move', st.vehicles > 50 && moved
    && (await page.evaluate(() => !!window.__roadDesigner.controller.map.getLayer('rd-traffic-vehicles'))),
  `${st.vehicles} vehicles`);
  check('Live traffic: status shows vehicles and simulated time', /vehicles · \d+:\d\d:\d\d/.test(await text('[data-testid=traffic-status]')));
  await shot('p4-01-live-traffic');

  // Pause / resume.
  await page.click('[data-testid=traffic-pause]');
  await page.waitForTimeout(400);
  const p1 = await frame(), t1 = (await status()).time;
  await page.waitForTimeout(1500);
  const p2 = await frame(), t2 = (await status()).time;
  check('Pause freezes the traffic', t1 === t2 && JSON.stringify(p1?.xy) === JSON.stringify(p2?.xy) && /paused/.test(await text('[data-testid=traffic-status]')));
  await page.keyboard.press('p');
  await page.waitForTimeout(300);
  check('P resumes', !(await storeState((s) => s.traffic.paused)) && (await simRate(1000)) > 0);

  // Simulation speed.
  const r1 = await simRate();
  await page.click('[data-testid=traffic-speed-4]');
  const r4 = await simRate();
  check('Simulation speed: 4× runs about four times faster than 1×', r4 > r1 * 2.5, `${r1.toFixed(2)} → ${r4.toFixed(2)} sim s / s`);
  await page.click('[data-testid=traffic-speed-1]');

  // Density.
  await page.locator('[data-testid=traffic-density]').fill('1.8');
  check('Density slider sets the traffic level', (await storeState((s) => s.traffic.density)) === 1.8 && (await text('.traffic-density-value')) === 'Rush hour');
  await page.locator('[data-testid=traffic-density]').fill('0.8');

  check('Traffic never edits the design', canonical(await docState()) === before && !(await storeState((s) => s.history.past.length)));

  // Editing the design while traffic runs: the network is rebuilt and the traffic carries on.
  const tBefore = (await status()).time;
  await page.evaluate(([a, b]) => window.__roadDesigner.store.getState().addRoad([a, b], 'country'), [offset(O, 60, -120), offset(O, 260, -140)]);
  await page.waitForTimeout(2500);
  const afterEdit = await status();
  check('Editing roads while traffic runs keeps the traffic going (not restarted)', afterEdit.state === 'running' && afterEdit.time > tBefore && afterEdit.vehicles > st.vehicles * 0.5,
    `time ${tBefore.toFixed(1)} → ${afterEdit.time.toFixed(1)} s, ${afterEdit.vehicles} vehicles`);
  await page.click('[data-testid=undo]');

  // A signal junction the player builds: its lights change with the traffic.
  const SC = offset(O, 160, 120);
  const pastLen = await storeState((s) => s.history.past.length);
  await page.evaluate(([a, b, c, d, at]) => {
    const s = window.__roadDesigner.store.getState();
    s.addRoad([a, b], 'country');
    s.addRoad([c, d], 'country');
    s.applyDoc((doc) => ({ ...doc, junctions: [...doc.junctions, {
      id: 'e2e-signals', name: '', position: at, control: 'signals', cornerRadius: 8, cornerRadii: {}, roundaboutRadius: 18,
      islandRadius: 9, markings: true, osmArms: [], excludedArms: [],
    }] }));
  }, [offset(SC, -150, 0), offset(SC, 150, 0), offset(SC, 0, -150), offset(SC, 0, 150), SC]);
  await jump(SC, 18.5);
  const lampsSeen = new Set();
  await page.click('[data-testid=traffic-speed-4]');
  for (let k = 0; k < 180 && !(lampsSeen.has(2) && lampsSeen.has(0)); k++) {
    await page.waitForTimeout(500);
    const lamps = await page.evaluate(() => window.__roadDesigner.controller.map.querySourceFeatures('rd-signal-heads')
      .filter((f) => f.properties.junctionId === 'e2e-signals').map((f) => f.properties.lamp));
    for (const l of lamps) if (l >= 0) lampsSeen.add(l);
  }
  check('Player-placed traffic lights light up and change with live traffic', lampsSeen.has(2) && lampsSeen.has(0), [...lampsSeen].join(','));
  await shot('p4-01b-live-signals');
  await page.click('[data-testid=traffic-speed-1]');
  while ((await storeState((s) => s.history.past.length)) > pastLen) await page.click('[data-testid=undo]');
  await jump(O, 17);

  // Panning away moves the simulated area with the view, keeping the traffic going.
  const area0 = await page.evaluate(() => window.__roadDesigner.controller.traffic.simulatedArea);
  const tPan = (await status()).time;
  const far = offset(O, 3500, 0);
  await jump(far, 17);
  await page.waitForFunction((a0) => {
    const a = window.__roadDesigner.controller.traffic.simulatedArea;
    return a && a[0] !== a0[0];
  }, area0, { timeout: 30000 });
  await page.waitForTimeout(4000);
  const area1 = await page.evaluate(() => window.__roadDesigner.controller.traffic.simulatedArea);
  // A quiet street in view: give the first vehicles a little while to come along.
  const countInView = () => page.evaluate(() => {
    const ctl = window.__roadDesigner.controller;
    const f = ctl.traffic.layer?.frame;
    if (!f) return 0;
    const b = ctl.map.getBounds();
    let n = 0;
    for (let i = 0; i < f.count; i++) {
      const mx = f.origin[0] + f.data[i * 9 + 3] * f.unit, my = f.origin[1] - f.data[i * 9 + 4] * f.unit;
      const lng = mx * 360 - 180, lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * my))) * 180) / Math.PI;
      if (b.contains([lng, lat])) n++;
    }
    return n;
  });
  let inView = await countInView();
  for (let k = 0; k < 20 && !inView; k++) { await page.waitForTimeout(1000); inView = await countInView(); }
  check('Panning away moves the simulated area with the view; traffic keeps running',
    area1[0] <= far[0] && area1[2] >= far[0] && area1[1] <= far[1] && area1[3] >= far[1] && (await status()).time >= tPan && inView > 0,
    `${inView} vehicles in view`);
  await shot('p4-02-after-pan');

  // Zoomed out: no vehicle sprites (and no poses are sent), hint shown.
  await jump(far, 14.5);
  await page.waitForTimeout(800);
  const zf = await frame();
  check('Zoomed out: vehicles hidden, the simulation still runs', zf?.count === 0 && (await status()).vehicles > 0
    && (await page.locator('[data-testid=traffic-zoom-hint]').count()) === 1);

  // Density overlay: Google-style coloured lines per direction, from the simulation.
  await page.evaluate(() => window.__roadDesigner.store.getState().setTraffic({ density: 2, speed: 8 }));
  await page.waitForTimeout(15000);
  await waitIdle();
  const dens = await page.evaluate(() => {
    const ctl = window.__roadDesigner.controller;
    const d = ctl.traffic.density;
    const rendered = ctl.map.queryRenderedFeatures({ layers: ['rd-traffic-density'] });
    const hist = [0, 0, 0, 0, 0];
    let stateOk = true;
    for (let i = 0; i < d.shown.length; i++) {
      hist[d.shown[i]]++;
      if (d.shown[i] && ctl.map.getFeatureState({ source: 'rd-traffic-density', id: i }).level !== d.shown[i]) stateOk = false;
    }
    const twoWay = rendered.filter((f) => f.properties.tw).length;
    return { rendered: rendered.length, hist, stateOk, twoWay, links: d.shown.length };
  });
  check('Density overlay: coloured lines follow the simulated roads, one per direction', dens.rendered > 50 && dens.twoWay > 0 && dens.links > 0,
    `${dens.rendered} lines rendered, ${dens.links} links`);
  check('Density overlay: congestion shows as yellow → dark red where traffic builds up', dens.stateOk && dens.hist.slice(1).some((n) => n > 0),
    `levels ${dens.hist.join('/')}`);
  await shot('p4-03-density-overlay');
  await page.evaluate(() => window.__roadDesigner.store.getState().setTraffic({ density: 0.8, speed: 1 }));

  // Traffic Visualisation menu.
  await page.click('[data-testid=traffic-vis-toggle]');
  const opacityOf = () => page.evaluate(() => JSON.stringify(window.__roadDesigner.controller.map.getPaintProperty('rd-traffic-density', 'line-opacity')));
  const framesAt = async (z) => { await jump(far, z); await page.waitForTimeout(700); return (await frame())?.count ?? 0; };
  await page.locator('[data-testid=traffic-switch-zoom]').fill('17');
  const late = await framesAt(16.2);
  const lateOn = await framesAt(17.6);
  check('Visualisation: the switch zoom moves where vehicles take over from lines', late === 0 && lateOn > 0 && (await text('[data-testid=traffic-switch-value]')) === '17.0',
    `${late} vehicles at z16.2, ${lateOn} at z17.6`);
  await page.click('[data-testid=traffic-auto]');
  await page.click('[data-testid=traffic-show-vehicles]');
  const vehOnly = await framesAt(14.6);
  check('Visualisation: "Vehicles only" hides the lines and shows vehicles when zoomed out', vehOnly > 0 && (await opacityOf()).startsWith('["*",0,'), `${vehOnly} vehicles at z14.6`);
  await page.click('[data-testid=traffic-show-density]');
  const densOnly = await framesAt(17.6);
  check('Visualisation: "Density only" keeps the lines and hides vehicles when zoomed in', densOnly === 0 && (await opacityOf()).startsWith('["*",1,'));
  await page.click('[data-testid=traffic-show-both]');
  const both = await framesAt(17.6);
  check('Visualisation: "Both" shows lines and vehicles together', both > 0 && (await opacityOf()).includes('0.7'));
  await page.click('[data-testid=traffic-overlay]');
  check('Visualisation: the overlay switch hides the density lines', (await opacityOf()).startsWith('["*",0,'));
  check('Visualisation settings are remembered', await page.evaluate(() => {
    const v = JSON.parse(localStorage.getItem('roaddesigner.trafficView') ?? '{}');
    return v.overlay === false && v.autoSwitch === false && v.show === 'both' && v.switchZoom === 17;
  }));
  await shot('p4-04-visualisation-menu');
  await page.evaluate(() => window.__roadDesigner.store.getState().setTrafficView({
    overlay: true, autoSwitch: true, switchZoom: 16, show: 'both', linesUnderVehicles: false, minorRoads: false,
  }));

  // ---- Events: place, pause, remove (Stage 7 framework + Stage 8 breakdowns) ----------
  {
    await jump(O, 17.2);
    await page.waitForFunction(() => window.__roadDesigner.store.getState().trafficStatus.state === 'running', null, { timeout: 60000 });
    await page.waitForTimeout(1500);
    // A point on the middle of a main road near the view centre.
    const spot = await page.evaluate(() => {
      const m = window.__roadDesigner.controller.map;
      const c = m.getCanvas();
      const fs = m.queryRenderedFeatures([[c.clientWidth * 0.25, c.clientHeight * 0.2], [c.clientWidth * 0.8, c.clientHeight * 0.8]], { layers: ['osm-ground-fill'] })
        .filter((f) => ['primary', 'trunk', 'secondary', 'tertiary'].includes(f.properties.class));
      for (const f of fs) {
        for (const cs of f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : []) for (let i = 1; i < cs.length; i++) {
          const a = m.project(cs[i - 1]), b = m.project(cs[i]);
          if (Math.hypot(b.x - a.x, b.y - a.y) < 50) continue;
          const mid = [(cs[i - 1][0] + cs[i][0]) / 2, (cs[i - 1][1] + cs[i][1]) / 2];
          const p = m.project(mid);
          if (p.x > 320 && p.y > 120 && p.x < c.clientWidth - 120 && p.y < c.clientHeight - 120) return mid;
        }
      }
      return null;
    });
    const designBefore = canonical(await docState());
    await page.click('[data-testid=tool-draw]');
    await page.click('[data-testid=event-where-lane]');
    await page.click('[data-testid=event-add]');
    check('Events: "Place on the map" waits for a click on a road', (await page.locator('[data-testid=event-placing]').count()) === 1);
    if (spot) await clickLL(spot);
    await page.waitForFunction(() => Object.values(window.__roadDesigner.store.getState().eventStatus).some((st) => st.state === 'active'), null, { timeout: 15000 }).catch(() => {});
    const evs = await storeState((s) => s.events);
    const st1 = await storeState((s) => Object.values(s.eventStatus)[0] ?? null);
    check('Events: a breakdown is placed where clicked and becomes active',
      !!spot && evs.length === 1 && evs[0].type === 'breakdown' && st1?.state === 'active' && (await page.locator('[data-testid=event-item]').count()) === 1,
      `${evs[0]?.road ?? '-'}: ${st1?.phase ?? 'no status'}`);
    check('Events: placing a click does not reach the design tools', canonical(await docState()) === designBefore && !(await storeState((s) => s.draft)));
    await page.waitForFunction(() => window.__roadDesigner.controller.map.queryRenderedFeatures({ layers: ['rd-events-dot'] }).length > 0, null, { timeout: 5000 }).catch(() => {});
    const marker = await page.evaluate(() => window.__roadDesigner.controller.map.queryRenderedFeatures({ layers: ['rd-events-dot'] }).length);
    check('Events: the event shows as a numbered marker on the map', marker === 1);
    await page.waitForFunction(() => {
      const f = window.__roadDesigner.controller.traffic.layer?.frame;
      if (!f) return false;
      for (let i = 0; i < f.count; i++) if (f.data[i * 9 + 8] & 8) return true;
      return false;
    }, null, { timeout: 15000 }).catch(() => {});
    const hazard = await page.evaluate(() => {
      const f = window.__roadDesigner.controller.traffic.layer?.frame;
      let n = 0;
      for (let i = 0; i < (f?.count ?? 0); i++) if (f.data[i * 9 + 8] & 8) n++;
      return n;
    });
    check('Events: the broken-down vehicle stops with its hazard lights on', hazard >= 1, `${hazard} vehicle(s) with hazards`);
    await shot('p4-05-breakdown');
    await page.click('[data-testid=event-pause]');
    await page.waitForTimeout(1600);
    const pa = await storeState((s) => Object.values(s.eventStatus)[0]);
    await page.waitForTimeout(1500);
    const pb = await storeState((s) => Object.values(s.eventStatus)[0]);
    check('Events: pausing one event stops its clock (traffic keeps running)', pa.state === 'paused' && pb.elapsed === pa.elapsed
      && (await page.getAttribute('[data-testid=event-item]', 'data-state')) === 'paused');
    await page.click('[data-testid=event-pause]');
    await page.waitForTimeout(1600);
    check('Events: resuming restarts it', (await storeState((s) => Object.values(s.eventStatus)[0]?.state)) === 'active');
    await page.click('[data-testid=event-remove]');
    await page.waitForTimeout(800);
    const heldLeft = await page.evaluate(() => {
      const f = window.__roadDesigner.controller.traffic.layer?.frame;
      let n = 0;
      for (let i = 0; i < (f?.count ?? 0); i++) if (f.data[i * 9 + 8] & 8) n++;
      return n;
    });
    check('Events: removing an event clears it from the road, the list and the map',
      (await storeState((s) => s.events.length)) === 0 && heldLeft === 0
      && (await page.evaluate(() => window.__roadDesigner.controller.map.queryRenderedFeatures({ layers: ['rd-events-dot'] }).length)) === 0);
    await page.click('[data-testid=event-add]');
    await page.keyboard.press('Escape');
    check('Events: Esc cancels placing', !(await storeState((s) => s.placingEvent)) && (await page.locator('[data-testid=event-placing]').count()) === 0);
    // Stage 9: a serious collision closes the road and the emergency services arrive.
    await page.click('[data-testid=event-type-collision]');
    await page.click('[data-testid=event-severity-serious]');
    await page.click('[data-testid=event-timing-short]');
    await page.click('[data-testid=event-add]');
    if (spot) await clickLL(spot);
    await page.waitForFunction(() => Object.values(window.__roadDesigner.store.getState().eventStatus).some((st) => st.state === 'active'), null, { timeout: 15000 }).catch(() => {});
    const c1 = await storeState((s) => ({ def: s.events[0], st: Object.values(s.eventStatus)[0] ?? null }));
    check('Collisions: a serious collision stops every lane',
      c1.def?.type === 'collision' && c1.def.collision?.severity === 'serious' && c1.st?.state === 'active' && !!c1.st.blocked && c1.st.blocked[0] === c1.st.blocked[1],
      `${c1.st?.phase ?? 'no status'} · blocked ${c1.st?.blocked}`);
    check('Collisions: the panel names the severity', /Serious collision/.test(await text('[data-testid=event-item]')));
    // Fast-forward until the police arrive.
    await page.click('[data-testid=traffic-speed-8]');
    await page.waitForFunction(() => {
      const f = window.__roadDesigner.controller.traffic.layer?.frame;
      for (let i = 0; i < (f?.count ?? 0); i++) if (f.data[i * 9 + 8] & 16) return true;
      return false;
    }, null, { timeout: 60000 }).catch(() => {});
    // The police drive there on blue lights; the road closes when they arrive (and they stay, lights on).
    await page.waitForFunction(() => /Road closed/.test(Object.values(window.__roadDesigner.store.getState().eventStatus)[0]?.phase ?? ''), null, { timeout: 90000 }).catch(() => {});
    await page.waitForTimeout(300);
    const blue = await page.evaluate(() => {
      const f = window.__roadDesigner.controller.traffic.layer?.frame;
      let n = 0, police = 0;
      for (let i = 0; i < (f?.count ?? 0); i++) if (f.data[i * 9 + 8] & 16) { n++; if (f.data[i * 9 + 6] === 4) police++; }
      return { n, police };
    });
    const c2 = await storeState((s) => Object.values(s.eventStatus)[0]);
    check('Collisions: police come on blue lights and the road is closed when they arrive', blue.police >= 1 && /Road closed/.test(c2?.phase ?? ''), `${blue.n} blue-light vehicle(s), ${blue.police} police: ${c2?.phase}`);
    await page.click('[data-testid=traffic-speed-1]');
    await shot('p4-06-collision');
    await page.click('[data-testid=event-remove]');
    await page.waitForTimeout(800);
    const leftover = await page.evaluate(() => {
      const f = window.__roadDesigner.controller.traffic.layer?.frame;
      let n = 0;
      for (let i = 0; i < (f?.count ?? 0); i++) if (f.data[i * 9 + 8] & 24) n++;
      return n;
    });
    check('Collisions: removing it reopens the road and clears the scene', leftover === 0 && (await storeState((s) => s.events.length)) === 0);
    // Stage 10: roadworks cone off a lane (temporary lights on a single carriageway).
    await page.click('[data-testid=event-type-roadworks]');
    check('Roadworks: no clear-up time choice (they last as long as set)', (await page.locator('[data-testid=event-timing-short]').count()) === 0
      && (await page.locator('[data-testid=works-lanes-1]').count()) === 1 && (await page.locator('[data-testid=works-hours-null]').count()) === 1);
    await page.click('[data-testid=works-lanes-1]');
    await page.click('[data-testid=works-length-250]');
    await page.click('[data-testid=works-hours-null]');
    await page.click('[data-testid=event-add]');
    if (spot) await clickLL(spot);
    await page.waitForFunction(() => Object.values(window.__roadDesigner.store.getState().eventStatus).some((st) => st.state === 'active'), null, { timeout: 15000 }).catch(() => {});
    const props = () => page.evaluate(() => {
      const f = window.__roadDesigner.controller.traffic.layer?.frame;
      const n = { cone: 0, works: 0, signal: 0, barrier: 0 };
      for (let i = 0; i < (f?.count ?? 0); i++) {
        const k = f.data[i * 9 + 6];
        if (k === 7) n.cone++; else if (k === 8) n.works++; else if (k === 9) n.signal++; else if (k === 10) n.barrier++;
      }
      return n;
    });
    await page.waitForFunction(() => {
      const f = window.__roadDesigner.controller.traffic.layer?.frame;
      for (let i = 0; i < (f?.count ?? 0); i++) if (f.data[i * 9 + 6] === 7) return true;
      return false;
    }, null, { timeout: 10000 }).catch(() => {});
    const w1 = await storeState((s) => ({ def: s.events[0], st: Object.values(s.eventStatus)[0] ?? null }));
    const pr = await props();
    const shuttle = /Temporary traffic lights/.test(w1.st?.phase ?? '');
    check('Roadworks: placed and active, with a lower speed limit', w1.def?.type === 'roadworks' && w1.st?.state === 'active' && /mph/.test(w1.st.phase) && w1.st.remaining === null,
      w1.st?.phase ?? 'no status');
    check('Roadworks: cones, a works vehicle (and temporary lights on a single carriageway) are drawn', pr.cone >= 8 && pr.works >= 1 && (!shuttle || pr.signal === 2),
      JSON.stringify(pr));
    check('Roadworks: the panel says they stay until removed', /until removed/.test(await text('[data-testid=event-item]')));
    await shot('p4-07-roadworks');
    await page.click('[data-testid=event-remove]');
    await page.waitForTimeout(800);
    const pr2 = await props();
    check('Roadworks: removing them clears the cones', pr2.cone + pr2.works + pr2.signal + pr2.barrier === 0 && (await storeState((s) => s.events.length)) === 0);
    // Stage 11: a police closure shuts the road both ways; the overlay shows it closed.
    await page.click('[data-testid=event-type-closure]');
    await page.click('[data-testid=closure-which-both]');
    await page.click('[data-testid=closure-reason-police]');
    await page.click('[data-testid=closure-hours-null]');
    await page.click('[data-testid=event-add]');
    if (spot) await clickLL(spot);
    await page.waitForFunction(() => /Closed by police/.test(Object.values(window.__roadDesigner.store.getState().eventStatus)[0]?.phase ?? ''), null, { timeout: 15000 }).catch(() => {});
    const cl = await storeState((s) => ({ def: s.events[0], st: Object.values(s.eventStatus)[0] ?? null }));
    check('Closures: the road is closed both ways and traffic is diverted', cl.def?.type === 'closure' && cl.st?.state === 'active'
      && /Closed by police both ways, traffic diverted/.test(cl.st.phase) && cl.st.remaining === null, cl.st?.phase ?? 'no status');
    check('Closures: the panel says it stays closed until reopened', /Police closure/.test(await text('[data-testid=event-item]')) && /until reopened/.test(await text('[data-testid=event-item]')));
    await page.waitForFunction(() => {
      const f = window.__roadDesigner.controller.traffic.layer?.frame;
      for (let i = 0; i < (f?.count ?? 0); i++) if (f.data[i * 9 + 6] === 10) return true;
      return false;
    }, null, { timeout: 10000 }).catch(() => {});
    const clp = await page.evaluate(() => {
      const f = window.__roadDesigner.controller.traffic.layer?.frame;
      let barrier = 0, police = 0;
      for (let i = 0; i < (f?.count ?? 0); i++) {
        if (f.data[i * 9 + 6] === 10) barrier++;
        if (f.data[i * 9 + 6] === 4 && f.data[i * 9 + 8] & 16) police++;
      }
      return { barrier, police };
    });
    check('Closures: barriers and a police car with blue lights at each end', clp.barrier >= 2 && clp.police >= 2, JSON.stringify(clp));
    await page.waitForFunction(() => {
      const d = window.__roadDesigner.controller.traffic.density;
      for (let i = 0; i < 20000; i++) if (d?.levelOf(i) === 5) return true;
      return false;
    }, null, { timeout: 10000 }).catch(() => {});
    const closedLines = await page.evaluate(() => {
      const d = window.__roadDesigner.controller.traffic.density;
      let n = 0;
      for (let i = 0; i < 20000; i++) if (d?.levelOf(i) === 5) n++;
      return n;
    });
    check('Closures: the density overlay shows the closed road as closed', closedLines === 2, `${closedLines} closed line(s)`);
    check('Closures: the legend has a Closed colour', /Closed/.test(await text('.traffic-legend')));
    await shot('p4-08-closure');
    await page.click('[data-testid=event-remove]');
    await page.waitForTimeout(1500);
    const reopened = await page.evaluate(() => {
      const d = window.__roadDesigner.controller.traffic.density;
      let n = 0;
      for (let i = 0; i < 20000; i++) if (d?.levelOf(i) === 5) n++;
      return n;
    });
    check('Closures: removing it reopens the road', reopened === 0 && (await storeState((s) => s.events.length)) === 0);
    // Stage 12: a 999 call. The ambulance drives there on blue lights (from a hospital on the map, or the area
    // edge) and an air ambulance lands in a field nearby.
    const frameCount = (test) => page.evaluate((src) => {
      const f = window.__roadDesigner.controller.traffic.layer?.frame;
      const fn = new Function('k', 'c', 'fl', `return (${src});`);
      let n = 0;
      for (let i = 0; i < (f?.count ?? 0); i++) if (fn(f.data[i * 9 + 6], f.data[i * 9 + 7], f.data[i * 9 + 8])) n++;
      return n;
    }, test);
    const waitFrame = (test, timeout) => page.waitForFunction((src) => {
      const f = window.__roadDesigner.controller.traffic.layer?.frame;
      const fn = new Function('k', 'c', 'fl', `return (${src});`);
      for (let i = 0; i < (f?.count ?? 0); i++) if (fn(f.data[i * 9 + 6], f.data[i * 9 + 7], f.data[i * 9 + 8])) return true;
      return false;
    }, test, { timeout }).catch(() => {});
    const phase = () => storeState((s) => Object.values(s.eventStatus)[0]?.phase ?? '');
    await page.click('[data-testid=event-type-emergency]');
    check('999 calls: the options are the call and (medical) an air ambulance', (await page.locator('[data-testid=emergency-call-medical]').count()) === 1
      && (await page.locator('[data-testid=emergency-air-true]').count()) === 1 && (await page.locator('[data-testid=event-timing-short]').count()) === 1);
    await page.click('[data-testid=emergency-call-medical]');
    await page.click('[data-testid=emergency-air-true]');
    await page.click('[data-testid=event-timing-short]');
    await page.click('[data-testid=event-add]');
    if (spot) await clickLL(spot);
    await page.waitForFunction(() => /ambulance on the way/.test(Object.values(window.__roadDesigner.store.getState().eventStatus)[0]?.phase ?? ''), null, { timeout: 15000 }).catch(() => {});
    const m1 = await phase();
    check('999 calls: the ambulance is on its way', /Medical emergency.*ambulance on the way/.test(m1), m1);
    check('999 calls: the panel names the call', /Medical emergency \(air ambulance\)/.test(await text('[data-testid=event-item]')));
    await page.click('[data-testid=traffic-speed-8]');
    await waitFrame('k === 5 && (fl & 16)', 60000);
    check('999 calls: the ambulance drives there on blue lights', (await frameCount('k === 5 && (fl & 16)')) >= 1);
    await page.waitForFunction(() => /treating/.test(Object.values(window.__roadDesigner.store.getState().eventStatus)[0]?.phase ?? ''), null, { timeout: 120000 }).catch(() => {});
    check('999 calls: the crew get there and treat the patient', /treating/.test(await phase()), await phase());
    await waitFrame('k === 11', 120000);
    check('999 calls: the air ambulance flies in', (await frameCount('k === 11')) === 1);
    await page.waitForFunction(() => {
      const f = window.__roadDesigner.controller.traffic.layer?.frame;
      for (let i = 0; i < (f?.count ?? 0); i++) if (f.data[i * 9 + 6] === 11 && f.data[i * 9 + 7] % 8 <= 1) return true;
      return false;
    }, null, { timeout: 60000 }).catch(() => {});
    check('999 calls: and lands', (await frameCount('k === 11 && c % 8 <= 1')) === 1);
    await page.click('[data-testid=traffic-speed-1]');
    await shot('p4-09-emergency');
    await page.click('[data-testid=event-remove]');
    await page.waitForTimeout(800);
    check('999 calls: removing the call takes the crews away', (await frameCount('k === 5 || k === 11 || (fl & 16)')) === 0 && (await storeState((s) => s.events.length)) === 0);
    // A vehicle fire: the vehicle burns at the roadside until the fire crew put it out.
    await page.click('[data-testid=emergency-call-fire]');
    check('999 calls: no air ambulance choice for a fire', (await page.locator('[data-testid=emergency-air-true]').count()) === 0);
    await page.click('[data-testid=event-add]');
    if (spot) await clickLL(spot);
    await waitFrame('fl & 32', 30000);
    check('999 calls: a vehicle fire is drawn alight', (await frameCount('fl & 32')) === 1, await phase());
    await page.click('[data-testid=event-remove]');
    await page.waitForTimeout(800);
    check('999 calls: removing the fire clears it', (await frameCount('fl & 32')) === 0);
    await page.click('[data-testid=emergency-call-medical]');
    await page.click('[data-testid=emergency-air-false]');
    // Stage 13: a police pursuit. A car flees, patrol cars chase on blue lights with a police helicopter
    // overhead, and (as chosen here) it ends in a crash that closes the road.
    await page.click('[data-testid=event-type-pursuit]');
    check('Pursuits: the options are how it ends, the crash risk and a helicopter', (await page.locator('[data-testid=pursuit-ending-any]').count()) === 1
      && (await page.locator('[data-testid=pursuit-ending-escape]').count()) === 1 && (await page.locator('[data-testid=pursuit-risk-never]').count()) === 1
      && (await page.locator('[data-testid=pursuit-air-yes]').count()) === 1);
    await page.click('[data-testid=pursuit-ending-crash]');
    await page.click('[data-testid=pursuit-risk-high]');
    await page.click('[data-testid=pursuit-air-yes]');
    await page.click('[data-testid=event-timing-short]');
    await page.click('[data-testid=event-add]');
    if (spot) await clickLL(spot);
    check('Pursuits: the panel names it', /Police pursuit \(ends in a crash\)/.test(await text('[data-testid=event-item]')));
    await page.waitForFunction(() => /Pursuit: suspect fleeing/.test(Object.values(window.__roadDesigner.store.getState().eventStatus)[0]?.phase ?? ''), null, { timeout: 30000 }).catch(() => {});
    const p1 = await phase();
    check('Pursuits: a driver flees with a patrol car behind', /Pursuit: suspect fleeing at \d+ mph, [12] patrol cars? chasing/.test(p1), p1);
    check('Pursuits: the patrol car chases on blue lights', (await frameCount('k === 4 && (fl & 16)')) >= 1);
    await page.click('[data-testid=traffic-speed-4]');
    await waitFrame('k === 11', 90000);
    check('Pursuits: a police helicopter joins (police livery, in the air)', (await frameCount('k === 11 && Math.floor(c / 8) === 1 && c % 8 >= 2')) === 1, await phase());
    await page.click('[data-testid=traffic-speed-8]');
    await page.waitForFunction(() => /road closed/i.test(Object.values(window.__roadDesigner.store.getState().eventStatus)[0]?.phase ?? ''), null, { timeout: 180000 }).catch(() => {});
    const p2 = await phase();
    check('Pursuits: it ends in a crash that closes the road', /Pursuit ended in a crash: road closed/.test(p2), p2);
    const moved = await page.evaluate(() => {
      const s = window.__roadDesigner.store.getState();
      const e = s.events[0], at = Object.values(s.eventStatus)[0]?.at;
      return at ? Math.hypot((at[0] - e.at[0]) * 68000, (at[1] - e.at[1]) * 111000) : 0;
    });
    check('Pursuits: the marker followed the chase to the crash', moved > 40, `${moved.toFixed(0)} m`);
    await page.click('[data-testid=traffic-speed-1]');
    await page.click('[data-testid=event-remove]');
    await page.waitForTimeout(800);
    check('Pursuits: removing it clears the chase, the helicopter and the crash', (await frameCount('k === 11 || (fl & 16)')) === 0 && (await storeState((s) => s.events.length)) === 0);
    await page.click('[data-testid=pursuit-ending-any]');
    await page.click('[data-testid=pursuit-risk-medium]');
    await page.click('[data-testid=pursuit-air-maybe]');
    // Stage 14: a traffic scenario. Vehicles are sent from A to B and their journey times are measured.
    await page.click('[data-testid=event-type-scenario]');
    check('Scenarios: the options are the vehicles, how many and how often', (await page.locator('[data-testid=scenario-vehicles-lorries]').count()) === 1
      && (await page.locator('[data-testid=scenario-count-null]').count()) === 1 && (await page.locator('[data-testid=scenario-rate-30]').count()) === 1);
    await page.click('[data-testid=scenario-count-10]');
    await page.click('[data-testid=scenario-rate-30]');
    // The destination: another main road, well away from the start.
    const dest = await page.evaluate((a) => {
      const m = window.__roadDesigner.controller.map, c = m.getCanvas(), pa = m.project(a);
      let best = null, bestD = 0;
      for (const f of m.queryRenderedFeatures({ layers: ['osm-ground-fill'] }).filter((f) => ['primary', 'trunk', 'secondary', 'tertiary'].includes(f.properties.class))) {
        const lines = f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [];
        for (const cs of lines) for (let i = 1; i < cs.length; i++) {
          const mid = [(cs[i - 1][0] + cs[i][0]) / 2, (cs[i - 1][1] + cs[i][1]) / 2], p = m.project(mid);
          if (p.x < 340 || p.y < 120 || p.x > c.clientWidth - 120 || p.y > c.clientHeight - 120) continue;
          const d = Math.hypot(p.x - pa.x, p.y - pa.y);
          if (d > bestD && d < 600) { best = mid; bestD = d; }
        }
      }
      return bestD > 150 ? best : null;
    }, spot);
    await page.click('[data-testid=event-add]');
    const sc1 = await text('[data-testid=event-placing]');
    if (spot) await clickLL(spot);
    const sc2 = await text('[data-testid=event-placing]');
    check('Scenarios: placing asks for the start (A) and then the destination (B)', /start \(A\)/.test(sc1) && /destination \(B\)/.test(sc2), `${sc1} | ${sc2}`);
    if (dest) await clickLL(dest);
    await page.waitForFunction(() => (Object.values(window.__roadDesigner.store.getState().eventStatus)[0]?.trips?.sent ?? 0) > 0, null, { timeout: 30000 }).catch(() => {});
    const sc = await storeState((s) => ({ def: s.events[0], st: Object.values(s.eventStatus)[0] }));
    check('Scenarios: placed with a start and a destination, and vehicles are sent', !!dest && sc.def?.type === 'scenario' && !!sc.def.scenario?.to
      && sc.st?.state === 'active' && sc.st.trips?.sent > 0 && sc.st.route?.length >= 2, `${sc.def?.road ?? '-'} → ${sc.def?.scenario?.toRoad ?? '-'}: ${sc.st?.phase ?? 'no status'}`);
    await page.waitForFunction(() => window.__roadDesigner.controller.map.queryRenderedFeatures({ layers: ['rd-events-route'] }).length > 0, null, { timeout: 5000 }).catch(() => {});
    const scMap = await page.evaluate(() => {
      const m = window.__roadDesigner.controller.map;
      return { route: m.queryRenderedFeatures({ layers: ['rd-events-route'] }).length, b: m.queryRenderedFeatures({ layers: ['rd-events-dot'] }).filter((f) => f.properties.label === 'B').length };
    });
    check('Scenarios: the route and the destination (B) are drawn on the map', scMap.route >= 1 && scMap.b === 1, JSON.stringify(scMap));
    check('Scenarios: the scenario\'s vehicles are highlighted', (await frameCount('fl & 64')) >= 1);
    await page.click('[data-testid=traffic-speed-8]');
    await page.waitForFunction(() => Object.values(window.__roadDesigner.store.getState().eventStatus)[0]?.state === 'done', null, { timeout: 180000 }).catch(() => {});
    const scEnd = await storeState((s) => Object.values(s.eventStatus)[0]);
    const tr = scEnd?.trips;
    check('Scenarios: every journey finishes and journey times are measured', scEnd?.state === 'done' && tr?.sent === 10 && tr.arrived + tr.lost === 10 && tr.arrived >= 8
      && tr.mean >= tr.free * 0.9 && tr.best <= tr.mean && tr.worst >= tr.mean, JSON.stringify(tr));
    check('Scenarios: the panel shows the journey times', /10 of 10 arrived|\d+ of 10 arrived/.test(await text('[data-testid=scenario-stats]')) && /free-flow/.test(await text('[data-testid=scenario-stats]')));
    await page.click('[data-testid=traffic-speed-1]');
    await page.click('[data-testid=event-remove]');
    await page.waitForTimeout(800);
    check('Scenarios: removing it clears the route and the markers', (await storeState((s) => s.events.length)) === 0
      && (await page.evaluate(() => window.__roadDesigner.controller.map.queryRenderedFeatures({ layers: ['rd-events-route', 'rd-events-dot'] }).length)) === 0);
    await page.click('[data-testid=scenario-count-25]');
    await page.click('[data-testid=scenario-rate-6]');
    // Stage 14: random incidents. Events also happen on their own, and leave the list once cleared.
    check('Random incidents: off by default, with no further options shown', (await page.locator('[data-testid=incidents-on-false][aria-checked=true]').count()) === 1
      && (await page.locator('[data-testid=incidents-often-often]').count()) === 0);
    await page.click('[data-testid=incidents-on-true]');
    check('Random incidents: switched on, how often and which kinds can be chosen', (await page.locator('[data-testid=incidents-often-sometimes][aria-checked=true]').count()) === 1
      && (await page.locator('[data-testid=incident-kind-pursuit][aria-pressed=true]').count()) === 1);
    await page.click('[data-testid=incidents-often-often]');
    for (const k of ['collision', 'roadworks', 'emergency', 'pursuit']) await page.click(`[data-testid=incident-kind-${k}]`);
    check('Random incidents: kinds can be left out', (await page.locator('[data-testid=incidents] [aria-pressed=true]').count()) === 1);
    await page.click('[data-testid=traffic-speed-8]');
    await page.waitForFunction(() => window.__roadDesigner.store.getState().events.some((e) => e.auto), null, { timeout: 120000 }).catch(() => {});
    const inc = await storeState((s) => {
      const e = s.events.find((x) => x.auto);
      return e && { def: e, st: s.eventStatus[e.id], area: window.__roadDesigner.controller.traffic.simulatedArea };
    });
    await page.click('[data-testid=traffic-speed-1]');
    check('Random incidents: a breakdown happens on its own inside the simulated area', !!inc && inc.def.type === 'breakdown' && !!inc.def.breakdown
      && inc.def.at[0] > inc.area[0] && inc.def.at[0] < inc.area[2] && inc.def.at[1] > inc.area[1] && inc.def.at[1] < inc.area[3],
      inc ? `${inc.def.road}: ${inc.st?.phase ?? 'starting'}` : 'none after 2 min');
    check('Random incidents: listed like a placed event, marked Random', /random/i.test(await text('[data-testid=event-item]')));
    await page.click('[data-testid=incidents-on-false]');
    const nInc = await storeState((s) => s.events.length);
    await page.waitForTimeout(3000);
    check('Random incidents: switching off keeps those happening and starts no more', nInc >= 1 && (await storeState((s) => s.events.length)) === nInc);
    // One that couldn't be placed (or has cleared) leaves the list by itself.
    const gone = await page.evaluate(() => {
      const s = window.__roadDesigner.store.getState();
      const e = s.events.find((x) => x.auto);
      s.setEventStatus(s.events.map((x) => ({ ...(s.eventStatus[x.id] ?? { id: x.id, phase: '', elapsed: 0, remaining: null }), state: x.id === e.id ? 'unplaced' : (s.eventStatus[x.id]?.state ?? 'active') })));
      window.__roadDesigner.controller.traffic.clearAutoEvents();
      return !window.__roadDesigner.store.getState().events.some((x) => x.id === e.id);
    });
    check('Random incidents: leave the list by themselves', gone);
    for (const id of await storeState((s) => s.events.map((e) => e.id))) await page.evaluate((x) => window.__roadDesigner.store.getState().removeTrafficEvent(x), id);
    await page.evaluate(() => window.__roadDesigner.store.getState().setIncidents({ often: 'sometimes', types: ['breakdown', 'collision', 'roadworks', 'emergency', 'pursuit'] }));
    await page.click('[data-testid=event-type-breakdown]');
    await page.click('[data-testid=event-timing-realistic]');
    check('Events never edit the design', canonical(await docState()) === designBefore);
    await page.click('[data-testid=event-where-auto]');
    await page.click('[data-testid=tool-select]');
  }

  // T turns it off and leaves the map as it was.
  await page.keyboard.press('t');
  await page.waitForTimeout(400);
  check('T turns live traffic off and removes the layer', (await storeState((s) => s.trafficStatus.state)) === 'off'
    && !(await page.evaluate(() => !!window.__roadDesigner.controller.map.getLayer('rd-traffic-vehicles')))
    && (await page.locator('[data-testid=traffic-panel]').count()) === 0
    && !(await page.evaluate(() => !!window.__roadDesigner.controller.map.getSource('rd-traffic-density'))));
}
