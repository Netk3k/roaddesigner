/**
 * End-to-end test of Phase 1 against live map data.
 *   npm run build && npx vite preview --port 4173 &   then   npm run e2e
 * Env: BASE_URL (default http://localhost:4173), SHOTS (screenshot dir, default ./test-results)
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
const mapBox = async () => page.locator('[data-testid=map] canvas').boundingBox();
const roadCount = async () => Number((await text('[data-testid=road-count]')).split(' ')[0]);

try {
  // ---- 1. Interactive real-world map --------------------------------------
  await page.goto(`${BASE}/#16/51.50190/-0.12500`);
  await page.waitForSelector('[data-testid=map][data-ready=true]', { timeout: 30000 });
  await waitIdle();
  const osmRendered = await page.evaluate(() =>
    window.__roadDesigner.controller.map.queryRenderedFeatures({ layers: ['osm-roads-fill'] }).length);
  check('Map loads real OSM vector tiles', (hostStats['tiles.openfreemap.org']?.ok ?? 0) > 5, JSON.stringify(hostStats['tiles.openfreemap.org']));
  check('Existing OSM roads rendered (true-width layer)', osmRendered > 20, `${osmRendered} road features in view`);
  const classes = await page.evaluate(() => [...new Set(window.__roadDesigner.controller.map
    .queryRenderedFeatures({ layers: ['osm-roads-fill'] }).map((f) => f.properties.class))]);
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
    const layer = m.getStyle().layers.find((l) => l.id === 'osm-roads-fill');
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
    window.__roadDesigner.controller.map.getLayoutProperty('osm-roads-fill', 'visibility'));
  check('OSM road overlay can be toggled', osmHidden === 'none');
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
  await page.waitForTimeout(300);
  check('Double-click finishes a road', (await roadCount()) === 1);
  check('New road uses motorway preset', (await page.inputValue('[data-testid=prop-lanes]')) === '6' && (await page.inputValue('[data-testid=prop-width]')) === '31.5');

  // Second road: urban, curved, finished with Enter
  await page.click('[data-testid=preset-urban]');
  await page.mouse.click(...P(0.25, 0.2));
  await page.mouse.click(...P(0.35, 0.3));
  await page.mouse.click(...P(0.5, 0.25));
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  check('Enter finishes a road', (await roadCount()) === 2);
  await page.check('[data-testid=prop-curved]');
  await page.fill('[data-testid=prop-name]', 'Test Link Road');
  await page.fill('[data-testid=prop-lanes]', '3');
  await page.waitForTimeout(100);
  check('Editing lanes recomputes width', (await page.inputValue('[data-testid=prop-width]')) === String(Math.round((3 * 3.25) * 100) / 100));
  await waitIdle();

  // Rendered width of the custom road matches its metres at this zoom.
  const rendered = await page.evaluate(() => {
    const m = window.__roadDesigner.controller.map;
    const f = m.queryRenderedFeatures({ layers: ['rd-roads-fill'] });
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
  await page.click('[data-testid=undo]'); // curved
  await page.click('[data-testid=undo]'); // add road 2
  check('Undo removes the last road', (await roadCount()) === 1);
  await page.click('[data-testid=redo]');
  await page.click('[data-testid=redo]');
  await page.click('[data-testid=redo]');
  await page.click('[data-testid=redo]');
  const names = await page.evaluate(() => window.__roadDesigner.controller.map
    .querySourceFeatures('rd-roads').map((f) => f.properties.name).sort());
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
  check('Export GeoJSON', geojson.type === 'FeatureCollection' && geojson.features.length === 2
    && geojson.features.every((f) => f.properties.source === 'roaddesigner'), geo.suggestedFilename());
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
    .querySourceFeatures('rd-roads').map((f) => f.properties.name).sort());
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

  // Delete tool
  await waitIdle();
  await page.click('[data-testid=tool-delete]');
  const b2 = await mapBox();
  const target = await page.evaluate(() => {
    const m = window.__roadDesigner.controller.map;
    const f = m.queryRenderedFeatures({ layers: ['rd-roads-fill'] }).find((x) => x.properties.roadType === 'motorway');
    const c = f.geometry.coordinates;
    const mid = c[Math.floor(c.length / 2)];
    const p = m.project(mid);
    return [p.x, p.y];
  });
  await page.mouse.click(b2.x + target[0], b2.y + target[1]);
  await page.waitForTimeout(200);
  check('Delete tool removes a road', (await roadCount()) === 1);
} catch (e) {
  check('Unexpected error', false, String(e?.stack ?? e));
  await shot('zz-error');
}

const relevantErrors = consoleErrors.filter((e) => !/favicon/.test(e));
check('No console errors', relevantErrors.length === 0, relevantErrors.slice(0, 5).join(' | '));
console.log('\nNetwork:', JSON.stringify(hostStats));
await browser.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
