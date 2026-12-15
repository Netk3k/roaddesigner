import type { PlateStyle, RoadProperties } from '../types';

/** A road-number plate as drawn on the map. */
export type Plate = Exclude<PlateStyle, 'auto'>;

/**
 * UK traffic-sign colours (TSRGD 2016 / Traffic Signs Manual): blue panels
 * mean motorways, green panels primary routes, white panels other A and B
 * roads. Screen values approximate the BS 381C references the signs use:
 * Middle Blue (109), Middle Brunswick Green (226) and Lemon (355).
 */
export const SIGN_COLOURS = {
  motorwayBlue: '#1c5680',
  primaryGreen: '#33533b',
  primaryYellow: '#fdd906',
  white: '#ffffff',
  black: '#000000',
} as const;

export interface PlateDesign {
  label: string;
  background: string;
  text: string;
  border: string;
}

/**
 * Number plates in sign colours: on a motorway sign the number is white on
 * blue, on a primary route sign yellow on green, on a non-primary sign black
 * on white with a black border.
 */
export const PLATE_DESIGNS: Record<Plate, PlateDesign> = {
  motorway: { label: 'Motorway', background: SIGN_COLOURS.motorwayBlue, text: SIGN_COLOURS.white, border: SIGN_COLOURS.white },
  primary: { label: 'A road – primary route', background: SIGN_COLOURS.primaryGreen, text: SIGN_COLOURS.primaryYellow, border: SIGN_COLOURS.white },
  'non-primary': { label: 'A road (non-primary) / B road', background: SIGN_COLOURS.white, text: SIGN_COLOURS.black, border: SIGN_COLOURS.black },
};

export const PLATE_ORDER: Plate[] = ['motorway', 'primary', 'non-primary'];

/**
 * The plate a road number gets on real UK signs: M numbers and A(M) roads are
 * motorways; A roads on the primary route network (OSM `trunk`) are green;
 * other A roads and every B road are white. Only A roads can be primary routes.
 */
export function autoPlate(ref: string, roadClass: string): Plate {
  const r = ref.trim().toUpperCase();
  if (/^M\d/.test(r) || /\(M\)$/.test(r)) return 'motorway';
  if (r.startsWith('B')) return 'non-primary';
  if (roadClass === 'motorway') return 'motorway';
  if (r.startsWith('A') && roadClass === 'trunk') return 'primary';
  return 'non-primary';
}

/**
 * Plates a road number may carry under the sign rules: M and A(M) numbers are
 * motorways only, B roads are never primary routes, A roads are primary or
 * non-primary.
 */
export function allowedPlates(ref: string): Plate[] {
  const r = ref.trim().toUpperCase();
  if (/^M\d/.test(r) || /\(M\)$/.test(r)) return ['motorway'];
  if (/^B\d/.test(r)) return ['non-primary'];
  if (/^A\d/.test(r)) return ['primary', 'non-primary'];
  return PLATE_ORDER;
}

/** Plate for a designed road: its own choice where the rules allow it, or the automatic one. */
export function plateFor(p: Pick<RoadProperties, 'plate' | 'ref' | 'roadClass'>): Plate {
  const auto = autoPlate(p.ref, p.roadClass);
  if (p.plate === 'auto') return auto;
  const allowed = allowedPlates(p.ref);
  return allowed.includes(p.plate) ? p.plate : allowed.includes(auto) ? auto : allowed[0];
}
