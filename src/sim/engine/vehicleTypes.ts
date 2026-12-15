/**
 * Vehicle kinds and their driving behaviour (Intelligent Driver Model
 * parameters). Sizes are real UK vehicle sizes in metres.
 */
import { MPH } from '../network/defaults';

export type VehicleKind = 'car' | 'van' | 'bus' | 'lorry';
export const VEHICLE_KINDS: VehicleKind[] = ['car', 'van', 'bus', 'lorry'];

export interface VehicleParams {
  length: number;
  width: number;
  /** Comfortable acceleration, m/s². */
  accel: number;
  /** Comfortable braking, m/s². */
  brake: number;
  /** Desired time headway, s. */
  headway: number;
  /** Minimum standstill gap, m. */
  minGap: number;
  /** Top speed the vehicle is allowed or able to do, m/s. */
  maxSpeed: number;
}

export const VEHICLE_PARAMS: Record<VehicleKind, VehicleParams> = {
  car: { length: 4.4, width: 1.8, accel: 1.6, brake: 2.6, headway: 1.2, minGap: 2, maxSpeed: 80 * MPH },
  van: { length: 5.3, width: 2.0, accel: 1.3, brake: 2.4, headway: 1.3, minGap: 2, maxSpeed: 70 * MPH },
  bus: { length: 12, width: 2.55, accel: 0.9, brake: 2.0, headway: 1.5, minGap: 2.5, maxSpeed: 56 * MPH },
  lorry: { length: 15.5, width: 2.55, accel: 0.7, brake: 2.0, headway: 1.6, minGap: 2.5, maxSpeed: 56 * MPH },
};

/** Traffic mix by road: motorways and trunk roads carry more lorries, towns more buses. */
export function vehicleMix(roadClass: string): Record<VehicleKind, number> {
  if (roadClass === 'motorway' || roadClass === 'trunk') return { car: 0.73, van: 0.13, bus: 0.01, lorry: 0.13 };
  if (roadClass === 'primary' || roadClass === 'secondary') return { car: 0.79, van: 0.12, bus: 0.04, lorry: 0.05 };
  return { car: 0.84, van: 0.12, bus: 0.02, lorry: 0.02 };
}

/**
 * Vehicles drawn for traffic events: emergency services at an incident.
 * They are never spawned as traffic; a held traffic vehicle can wear one of
 * these looks (a police car stopped behind a collision), keeping the
 * physics of its ordinary kind.
 */
export type EmergencyKind = 'police' | 'ambulance' | 'fire';
export const EMERGENCY_SIZE: Record<EmergencyKind, { length: number; width: number }> = {
  police: { length: 4.8, width: 1.85 },
  ambulance: { length: 6.6, width: 2.3 },
  fire: { length: 8.6, width: 2.5 },
};
/**
 * Roadworks props, drawn like vehicles: a traffic cone, a works vehicle
 * (high-visibility yellow with rear chevrons and beacons), a portable traffic
 * light (its colour index is the light showing: 0 red, 1 amber, 2 green) and
 * a "road closed" barrier across a lane.
 */
export type PropKind = 'cone' | 'works' | 'signal' | 'barrier';
export const PROP_SIZE: Record<PropKind, { length: number; width: number }> = {
  cone: { length: 0.75, width: 0.75 },
  works: { length: 7.2, width: 2.4 },
  signal: { length: 0.9, width: 0.9 },
  barrier: { length: 0.45, width: 3.2 },
};
/**
 * Aircraft, drawn above everything: a helicopter (the quad covers the rotor
 * disc and the shadow below it). Its colour index packs livery × 8 + height
 * (0 landed, rotor stopped; 1 landed, rotor turning; 2–7 rising height).
 */
export type AircraftKind = 'helicopter';
export const AIRCRAFT_SIZE: Record<AircraftKind, { length: number; width: number }> = {
  helicopter: { length: 15, width: 15 },
};
/** Helicopter liveries. */
export const LIVERY = { airAmbulance: 0, police: 1 } as const;
/** Every kind of vehicle (or prop) the map draws. */
export type DrawnKind = VehicleKind | EmergencyKind | PropKind | AircraftKind;
