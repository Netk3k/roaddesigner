import type { ExpressionSpecification, Map as MlMap } from 'maplibre-gl';
import { PLATE_DESIGNS, PLATE_ORDER, type Plate } from '../core/network/plates';

/**
 * Road-number plates for the map in UK sign colours. Each plate is a small
 * stretchable image (rounded panel with its sign border) that MapLibre sizes
 * to the number with `icon-text-fit`, exactly like the base map's shields.
 */
export const PLATE_IMAGE_PREFIX = 'rd-plate-';
const RATIO = 2;
const W = 40, H = 36, R = 5;

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawPlate(plate: Plate): ImageData {
  const d = PLATE_DESIGNS[plate];
  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;
  roundRect(ctx, 0.5, 0.5, W - 1, H - 1, R);
  ctx.fillStyle = d.background;
  ctx.fill();
  if (plate === 'non-primary') {
    // White sign with a black border at its edge.
    ctx.lineWidth = 2;
    ctx.strokeStyle = d.border;
    roundRect(ctx, 1, 1, W - 2, H - 2, R);
    ctx.stroke();
  } else {
    // Blue / green sign: white border just inside the edge.
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = d.border;
    roundRect(ctx, 2.6, 2.6, W - 5.2, H - 5.2, R - 2);
    ctx.stroke();
  }
  return ctx.getImageData(0, 0, W, H);
}

export const plateImageId = (plate: Plate) => `${PLATE_IMAGE_PREFIX}${plate}`;

/** Register every plate image (safe to call again, e.g. after a style reload). */
export function addPlateImages(map: MlMap): void {
  for (const plate of PLATE_ORDER) addPlateImage(map, plate);
}

export function addPlateImage(map: MlMap, plate: Plate): void {
  const id = plateImageId(plate);
  if (map.hasImage(id)) return;
  map.addImage(id, drawPlate(plate), {
    pixelRatio: RATIO,
    stretchX: [[R + 3, W - R - 3]],
    stretchY: [[R + 3, H - R - 3]],
    content: [6, 5, W - 6, H - 5],
  });
}

const ref: ExpressionSpecification = ['to-string', ['coalesce', ['get', 'ref'], '']];
const firstLetter: ExpressionSpecification = ['slice', ref, 0, 1];

/**
 * Plate of a road number: designed roads carry `plate`; for real roads it
 * follows the same sign rules from the number, network and class.
 */
export const PLATE_EXPRESSION: ExpressionSpecification = ['coalesce', ['get', 'plate'], [
  'case',
  ['any', ['==', ['get', 'network'], 'gb-motorway'], ['all', ['==', firstLetter, 'M'], ['!=', ['get', 'network'], 'road']]], 'motorway',
  ['==', firstLetter, 'B'], 'non-primary',
  ['==', ['get', 'class'], 'motorway'], 'motorway',
  ['any', ['==', ['get', 'network'], 'gb-trunk'], ['==', ['get', 'class'], 'trunk']], 'primary',
  'non-primary',
]];

export const PLATE_ICON: ExpressionSpecification = ['concat', PLATE_IMAGE_PREFIX, PLATE_EXPRESSION];

export const PLATE_TEXT_COLOUR: ExpressionSpecification = ['match', PLATE_EXPRESSION,
  'motorway', PLATE_DESIGNS.motorway.text,
  'primary', PLATE_DESIGNS.primary.text,
  PLATE_DESIGNS['non-primary'].text];
