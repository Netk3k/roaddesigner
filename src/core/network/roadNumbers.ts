import type { RoadClass } from '../types';

/**
 * Road numbering that follows the local scheme, so new roads get numbers that
 * look like their real neighbours (e.g. A-roads in Birmingham are A4xxx, near
 * Manchester A5xxx/A6xxx). The pattern (prefix letters, zone digit, number of
 * digits) is learnt from real road numbers visible around the design.
 */
export interface NearbyRef {
  ref: string;
  roadClass: string;
}

const NUMBERED: Partial<Record<RoadClass, RoadClass[]>> = {
  motorway: ['motorway'],
  trunk: ['trunk', 'primary'],
  primary: ['primary', 'trunk'],
  secondary: ['secondary'],
};

const FALLBACK_PREFIX: Partial<Record<RoadClass, string>> = { motorway: 'M', trunk: 'A', primary: 'A', secondary: 'B' };

const REF_RE = /^([A-Z]{1,3})[ -]?(\d{1,4})(?:\([A-Z]\))?$/;

export function parseRef(ref: string): { prefix: string; digits: string } | null {
  const m = ref.trim().toUpperCase().match(REF_RE);
  return m ? { prefix: m[1], digits: m[2] } : null;
}

function mode<T>(values: T[]): T | undefined {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: T | undefined, n = 0;
  for (const [v, c] of counts) if (c > n) { best = v; n = c; }
  return best;
}

/** Deterministic pseudo-random sequence from a string seed. */
function seeded(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) h = Math.imul(h ^ seed.charCodeAt(i), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

export function isNumberedClass(c: RoadClass): boolean {
  return c in NUMBERED;
}

/**
 * Suggest an unused road number for a class. Returns '' for classes that are
 * not normally numbered on maps (tertiary, minor, service).
 */
export function suggestRef(roadClass: RoadClass, nearby: NearbyRef[], used: string[], seed: string): string {
  const classes = NUMBERED[roadClass];
  if (!classes) return '';
  const taken = new Set([...used, ...nearby.map((n) => n.ref)].map((r) => r.replace(/\s/g, '').toUpperCase()));
  const parsed = nearby
    .filter((n) => (classes as string[]).includes(n.roadClass))
    .flatMap((n) => n.ref.split(';').map((r) => parseRef(r)).filter((p): p is NonNullable<typeof p> => !!p));
  const prefix = mode(parsed.map((p) => p.prefix)) ?? FALLBACK_PREFIX[roadClass] ?? 'A';
  const samePrefix = parsed.filter((p) => p.prefix === prefix);
  // UK-style zones: A and B roads in an area share the first digit, so any
  // local A/B number tells us the zone when none of this class is nearby.
  const anyLocal = nearby
    .flatMap((n) => n.ref.split(';').map((r) => parseRef(r)))
    .filter((p): p is NonNullable<typeof p> => !!p && /^[AB]$/.test(p.prefix) && p.digits.length >= 2);
  const zone = mode(samePrefix.map((p) => p.digits[0])) ?? mode(anyLocal.map((p) => p.digits[0])) ?? String(1 + Math.floor(seeded(seed)() * 9));
  // Motorways keep short numbers; new A/B roads take the long local form (e.g. A4xxx, B4xxx).
  const maxDigits = Math.max(...samePrefix.map((p) => p.digits.length), 0);
  const digits = roadClass === 'motorway' ? Math.max(1, Math.min(3, maxDigits || 2)) : Math.max(3, maxDigits || 4);
  const rnd = seeded(`${seed}:${roadClass}`);
  for (let attempt = 0; attempt < 200; attempt++) {
    let num: string;
    if (digits === 1) num = String(1 + Math.floor(rnd() * 9));
    else {
      const rest = Math.floor(rnd() * 10 ** (digits - 1)).toString().padStart(digits - 1, '0');
      num = zone + rest;
      if (num.endsWith('0'.repeat(digits - 1))) continue;
    }
    const ref = `${prefix}${num}`;
    if (!taken.has(ref)) return ref;
  }
  return '';
}
