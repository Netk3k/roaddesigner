/**
 * Live traffic vehicles, drawn on their own WebGL canvas laid over the map.
 *
 * Every vehicle is one instanced quad (a single draw call for all of them, no
 * DOM elements). The fragment shader draws a small top-down car, van, bus or
 * lorry with windows, a roof and brake lights, oriented along its direction of
 * travel. Poses arrive from the traffic worker ~20 times a second; the layer
 * interpolates between the last two for smooth motion at the display rate.
 *
 * Why a canvas of its own: drawn inside the map, every moved vehicle meant
 * redrawing the whole map (well over a hundred layers of roads, buildings,
 * markings and labels) on every display frame, which is what made busy
 * traffic lag. Here moving the vehicles redraws only the vehicles; the map
 * redraws only when the view or the roads change. A tiny invisible layer in
 * the map hands over the camera each time the map draws, so the two stay in
 * step while panning and zooming. Vehicles under a bridge deck are flagged by
 * the simulation (FLAG_COVERED) and left out, as are those in tunnels, so the
 * deck still hides them.
 *
 * Positions are metres around an origin, and the origin is folded into the
 * matrix in double precision, so vehicles stay exactly in their lanes even at
 * the closest zoom.
 */
import type { CustomLayerInterface, CustomRenderMethodInput, Map as MlMap } from 'maplibre-gl';
import { pixelsPerMetre } from '../../core/geometry/projection';
import { FRAME_STRIDE } from '../../sim/protocol';
import { AIRCRAFT_SIZE, EMERGENCY_SIZE, PROP_SIZE, VEHICLE_PARAMS } from '../../sim/engine/vehicleTypes';

import { DEFAULT_TRAFFIC_VIEW, type TrafficView, vehicleAlpha, vehiclesShown } from './visibility';

/** The invisible map layer that hands the camera to the vehicle canvas. */
export const VEHICLE_LAYER_ID = 'rd-traffic-vehicles';

/** Below this on-screen length vehicles are drawn larger so they stay recognisable. */
const MIN_CAR_PX = 7;

const VERT = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform float u_t;
uniform float u_scale;
uniform vec2 u_sizes[12];
in vec2 a_corner;
in vec3 a_from;
in vec3 a_to;
in vec3 a_meta;
out vec2 v_pos;
out vec2 v_size;
flat out int v_kind;
flat out int v_colour;
flat out int v_flags;
flat out vec2 v_shoff;
const float PI = 3.14159265;
void main() {
  int kind = int(a_meta.x + 0.5);
  vec2 size = u_sizes[kind];
  float dh = a_to.z - a_from.z;
  dh = dh - 2.0 * PI * floor((dh + PI) / (2.0 * PI));
  float h = a_from.z + dh * u_t;
  vec2 p = mix(a_from.xy, a_to.xy, u_t);
  vec2 d = vec2(cos(h), sin(h));
  vec2 n = vec2(-d.y, d.x);
  vec2 local = a_corner * (size + 0.6) * u_scale; // a little margin for the outline
  vec2 world = p + d * local.x + n * local.y;
  gl_Position = u_matrix * vec4(world, 0.0, 1.0);
  v_pos = a_corner * (size + 0.6);
  v_size = size;
  v_kind = kind;
  v_colour = int(a_meta.y + 0.5);
  v_flags = int(a_meta.z + 0.5);
  // A helicopter's shadow falls further away (south-east) the higher it is: the offset in its own frame.
  v_shoff = vec2(0.0);
  if (kind == 11) {
    vec2 off = vec2(0.45, -0.45) * float(v_colour % 8);
    v_shoff = vec2(dot(off, d), dot(off, n));
  }
  // In a tunnel or beneath a bridge deck: collapse the quad off screen.
  if ((v_flags & (4 | 128)) != 0) gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
}`;

const FRAG = `#version 300 es
precision highp float;
uniform float u_alpha;
uniform float u_clock;
uniform vec3 u_palette[8];
in vec2 v_pos;
in vec2 v_size;
flat in int v_kind;
flat in int v_colour;
flat in int v_flags;
flat in vec2 v_shoff;
out vec4 outColor;

float box(vec2 p, vec2 hs, float r) {
  vec2 q = abs(p) - hs + r;
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
// Paint a shape (signed distance d) over the colour so far.
vec4 over(vec4 c, vec3 col, float d, float aa) {
  float a = 1.0 - smoothstep(-aa, aa, d);
  return vec4(mix(c.rgb, col, a), max(c.a, a));
}

// Helicopter outline (metres, nose forwards): cabin, tail boom, tail fin and stabiliser.
float heli(vec2 q) {
  float d = box(q - vec2(1.2, 0.0), vec2(2.3, 0.78), 0.72);
  d = min(d, box(q - vec2(-3.2, 0.0), vec2(2.4, 0.17), 0.1));
  d = min(d, box(q - vec2(-5.5, 0.0), vec2(0.32, 0.7), 0.15));
  d = min(d, box(q - vec2(-4.2, 0.0), vec2(0.18, 0.95), 0.08));
  return d;
}
// Rotor blades (4) about the hub at angle a.
float blades(vec2 r, float a) {
  float d = 1e9;
  for (int i = 0; i < 4; i++) {
    float t = a + float(i) * 1.5707963;
    vec2 u = vec2(cos(t), sin(t));
    float along = dot(r, u), side = dot(r, vec2(-u.y, u.x));
    d = min(d, max(abs(along - 2.6) - 2.6, abs(side) - 0.13));
  }
  return d;
}

void main() {
  vec2 p = v_pos;             // metres, x forwards, y to the left
  vec2 h = v_size * 0.5;
  float aa = max(fwidth(p.x), fwidth(p.y)) * 0.8;
  vec3 paint = u_palette[v_colour % 8];
  vec3 glass = vec3(0.16, 0.2, 0.26);
  vec3 dark = vec3(0.08);
  vec4 c = vec4(0.0);

  if (v_kind == 7) {                       // traffic cone: orange with a white band
    c = over(c, dark, length(p) - 0.42, aa);
    c = over(c, vec3(1.0, 0.42, 0.04), length(p) - 0.36, aa);
    c = over(c, vec3(0.97), abs(length(p) - 0.2) - 0.06, aa);
  } else if (v_kind == 9) {                // portable traffic light: the lamp showing (0 red, 1 amber, 2 green)
    vec3 lamp = v_colour == 2 ? vec3(0.1, 0.95, 0.35) : v_colour == 1 ? vec3(1.0, 0.7, 0.05) : vec3(1.0, 0.12, 0.08);
    float g = 1.0 - smoothstep(0.0, 1.2, length(p));
    c = vec4(lamp * g, g * 0.45);
    c = over(c, dark, box(p, h, 0.12), aa);
    c = over(c, lamp, length(p) - 0.3, aa);
  } else if (v_kind == 11) {               // helicopter: shadow on the ground, then the aircraft (higher: larger, shadow further off)
    int alt = v_colour % 8, livery = v_colour / 8;
    float a = float(alt);
    float sh = heli(p - v_shoff);
    float blur = aa * 2.0 + a * 0.12;
    float sa = (1.0 - smoothstep(-blur, blur, sh)) * (0.32 - a * 0.025);
    c = vec4(c.rgb, max(c.a, sa));
    float sc = 1.0 + a * 0.04;
    vec2 q = p / sc;
    vec3 body = livery == 1 ? vec3(0.1, 0.14, 0.32) : vec3(0.98, 0.84, 0.1);
    vec3 trim = livery == 1 ? vec3(0.98, 0.85, 0.1) : vec3(0.1, 0.52, 0.24);
    // Skids under the cabin.
    c = over(c, dark, box(q - vec2(1.1, 0.98), vec2(1.6, 0.07), 0.05), aa);
    c = over(c, dark, box(q - vec2(1.1, -0.98), vec2(1.6, 0.07), 0.05), aa);
    c = over(c, dark, heli(q) - 0.1, aa);
    c = over(c, body, heli(q), aa);
    float chk = mod(floor((q.x + 6.0) / 0.5), 2.0);
    if (chk < 0.5) c = over(c, trim, max(box(q - vec2(0.9, 0.0), vec2(1.5, 0.78), 0.6), 0.55 - abs(q.y)), aa);
    c = over(c, glass, box(q - vec2(2.75, 0.0), vec2(0.7, 0.62), 0.55), aa);
    // Rotor: turning (a faint disc and blurred blades) or stopped.
    vec2 r = q - vec2(0.9, 0.0);
    if (alt >= 1) {
      float disc = length(r) - 5.2;
      float da = (1.0 - smoothstep(-aa, aa, disc)) * 0.16;
      c = vec4(mix(c.rgb, vec3(0.2), da), max(c.a, da));
      float bl = blades(r, u_clock * 9.0);
      float ba = (1.0 - smoothstep(-aa * 2.0, aa * 2.0, bl)) * 0.6;
      c = vec4(mix(c.rgb, vec3(0.15), ba), max(c.a, ba));
    } else {
      c = over(c, vec3(0.2), blades(r, 0.4), aa);
    }
    c = over(c, vec3(0.3), length(r) - 0.3, aa);
  } else if (v_kind == 10) {               // barrier across the lane: red and white stripes
    c = over(c, dark, box(p, h + 0.08, 0.1), aa);
    float st = mod(floor((p.y + h.y) / 0.4), 2.0);
    c = over(c, st < 0.5 ? vec3(0.85, 0.08, 0.08) : vec3(0.97), box(p, h, 0.08), aa);
  } else {
  // Soft shadow and dark outline.
  c = over(c, dark, box(p, h + 0.12, 0.55), aa);
  if (v_kind == 8) {                       // works vehicle: high-visibility yellow, red and yellow chevrons at the back
    vec3 hv = vec3(0.98, 0.8, 0.08);
    c = over(c, hv, box(p, h, 0.35), aa);
    c = over(c, glass, box(p - vec2(h.x - 0.4, 0.0), vec2(0.22, h.y - 0.18), 0.08), aa);
    float ch = mod(floor((p.x + abs(p.y) * 0.8) / 0.32), 2.0);
    if (p.x < -h.x + 1.0) c = over(c, ch < 0.5 ? vec3(0.9, 0.1, 0.08) : hv, box(p - vec2(-h.x + 0.5, 0.0), vec2(0.5, h.y - 0.05), 0.05), aa);
    if (v_colour == 1) {                   // arrow board (impact protection vehicle)
      c = over(c, dark, box(p - vec2(-0.6, 0.0), vec2(0.9, h.y - 0.25), 0.1), aa);
      if (fract(u_clock * 1.1) < 0.6) {
        vec2 q = p - vec2(-0.6, 0.0);
        c = over(c, vec3(1.0, 0.72, 0.1), max(abs(q.y) - 0.7, abs(q.x - abs(q.y) * 0.55 + 0.1) - 0.14), aa);
      }
    } else {
      c = over(c, hv * 0.9, box(p - vec2(-0.6, 0.0), vec2(h.x - 1.9, h.y - 0.3), 0.15), aa);
    }
  } else if (v_kind == 0) {                       // car
    c = over(c, paint, box(p, h, 0.5), aa);
    c = over(c, glass, box(p - vec2(h.x - 1.45, 0.0), vec2(0.38, h.y - 0.18), 0.12), aa);   // windscreen
    c = over(c, glass, box(p - vec2(-h.x + 0.85, 0.0), vec2(0.22, h.y - 0.22), 0.1), aa);  // rear window
    c = over(c, paint * 0.88 + 0.06, box(p - vec2(-0.25, 0.0), vec2(0.85, h.y - 0.3), 0.2), aa); // roof
  } else if (v_kind == 1) {                // van
    vec3 body = v_colour < 5 ? vec3(0.95) : paint;
    c = over(c, body, box(p, h, 0.35), aa);
    c = over(c, glass, box(p - vec2(h.x - 1.05, 0.0), vec2(0.3, h.y - 0.15), 0.1), aa);
    c = over(c, body * 0.92, box(p - vec2(-0.7, 0.0), vec2(h.x - 1.2, h.y - 0.22), 0.15), aa); // load area roof
  } else if (v_kind == 2) {                // bus
    vec3 body = v_colour == 7 ? vec3(0.15, 0.35, 0.75) : vec3(0.82, 0.1, 0.1);
    c = over(c, body, box(p, h, 0.4), aa);
    c = over(c, glass, box(p - vec2(h.x - 0.35, 0.0), vec2(0.2, h.y - 0.12), 0.08), aa);
    c = over(c, vec3(0.92), box(p - vec2(-0.3, 0.0), vec2(h.x - 1.2, h.y * 0.45), 0.2), aa);  // roof panel
  } else if (v_kind == 4) {                // police car: white, blue and yellow chequers down the sides
    c = over(c, vec3(0.96), box(p, h, 0.5), aa);
    float chk = mod(floor((p.x + h.x) / 0.55), 2.0);
    vec3 band = chk < 0.5 ? vec3(0.1, 0.25, 0.75) : vec3(0.98, 0.85, 0.1);
    c = over(c, band, max(box(p, h - vec2(0.15, 0.0), 0.3), -box(p, vec2(h.x, h.y - 0.3), 0.1)), aa);
    c = over(c, glass, box(p - vec2(h.x - 1.5, 0.0), vec2(0.38, h.y - 0.25), 0.12), aa);
    c = over(c, vec3(0.94), box(p - vec2(-0.3, 0.0), vec2(0.9, h.y - 0.35), 0.2), aa);
  } else if (v_kind == 5) {                // ambulance: yellow with green chequers
    c = over(c, vec3(0.98, 0.88, 0.12), box(p, h, 0.35), aa);
    float chk = mod(floor((p.x + h.x) / 0.6), 2.0);
    if (chk < 0.5) c = over(c, vec3(0.1, 0.55, 0.25), max(box(p, h - vec2(0.2, 0.0), 0.3), -box(p, vec2(h.x, h.y - 0.35), 0.1)), aa);
    c = over(c, glass, box(p - vec2(h.x - 1.0, 0.0), vec2(0.3, h.y - 0.18), 0.1), aa);
    c = over(c, vec3(0.97), box(p - vec2(-0.9, 0.0), vec2(h.x - 1.4, h.y - 0.4), 0.15), aa);
  } else if (v_kind == 6) {                // fire engine: red, ladders on the roof
    c = over(c, vec3(0.78, 0.06, 0.05), box(p, h, 0.35), aa);
    c = over(c, glass, box(p - vec2(h.x - 0.45, 0.0), vec2(0.25, h.y - 0.15), 0.08), aa);
    c = over(c, vec3(0.75), box(p - vec2(-0.6, 0.45), vec2(h.x - 1.8, 0.12), 0.05), aa);
    c = over(c, vec3(0.75), box(p - vec2(-0.6, -0.45), vec2(h.x - 1.8, 0.12), 0.05), aa);
  } else {                                  // lorry: cab and trailer
    float cab = 2.3;
    c = over(c, vec3(0.86), box(p - vec2(-cab * 0.5 - 0.15, 0.0), vec2(h.x - cab * 0.5 - 0.15, h.y), 0.2), aa);
    c = over(c, paint, box(p - vec2(h.x - cab * 0.5, 0.0), vec2(cab * 0.5, h.y - 0.05), 0.3), aa);
    c = over(c, glass, box(p - vec2(h.x - 0.35, 0.0), vec2(0.2, h.y - 0.2), 0.08), aa);
  }
  }
  // On fire: flickering flames over the engine and a glow.
  if ((v_flags & 32) != 0) {
    vec2 q = p - vec2(h.x * 0.3, 0.0);
    float t = u_clock;
    float nz = sin(q.x * 3.1 + t * 9.0) * 0.5 + sin(q.y * 4.3 - t * 7.0) * 0.5 + sin((q.x + q.y) * 5.0 + t * 13.0) * 0.3;
    float g = 1.0 - smoothstep(0.0, 2.8, length(q));
    c = vec4(mix(c.rgb, vec3(1.0, 0.45, 0.1), g * 0.4), max(c.a, g * 0.55));
    float r = length(q * vec2(0.75, 1.0)) - (1.0 + 0.22 * nz);
    c = over(c, vec3(0.95, 0.3, 0.04), r, aa * 2.0);
    c = over(c, vec3(1.0, 0.78, 0.2), r + 0.45 + 0.12 * nz, aa * 2.0);
  }
  // Brake lights.
  if ((v_flags & 1) != 0) {
    vec3 red = vec3(1.0, 0.1, 0.05);
    c = over(c, red, box(p - vec2(-h.x + 0.12, h.y - 0.3), vec2(0.14, 0.22), 0.05), aa);
    c = over(c, red, box(p - vec2(-h.x + 0.12, -h.y + 0.3), vec2(0.14, 0.22), 0.05), aa);
  }
  // Hazard lights / amber beacons (broken down, recovery), flashing.
  if ((v_flags & 8) != 0 && fract(u_clock * 1.3) < 0.55) {
    vec3 amber = vec3(1.0, 0.65, 0.05);
    for (int i = 0; i < 4; i++) {
      vec2 corner = vec2(i < 2 ? h.x - 0.2 : -h.x + 0.2, (i % 2 == 0) ? h.y - 0.22 : -h.y + 0.22);
      c = over(c, amber, box(p - corner, vec2(0.22, 0.22), 0.08), aa);
    }
  }
  // Blue lights (emergency services at an incident), flashing left and right in turn.
  if ((v_flags & 16) != 0) {
    float ph = fract(u_clock * 1.6);
    vec3 blue = vec3(0.15, 0.4, 1.0);
    float bx = h.x - (v_kind == 4 ? 1.2 : 0.35);
    if (ph < 0.25 || (ph > 0.5 && ph < 0.6)) c = over(c, blue, box(p - vec2(bx, 0.45), vec2(0.2, 0.3), 0.08), aa);
    if ((ph > 0.25 && ph < 0.5) || ph > 0.75) c = over(c, blue, box(p - vec2(bx, -0.45), vec2(0.2, 0.3), 0.08), aa);
    // A soft glow so they read when zoomed out.
    float g = 1.0 - smoothstep(0.0, 1.6, length(p - vec2(bx, ph < 0.5 ? 0.45 : -0.45)));
    c = vec4(mix(c.rgb, blue, g * 0.35), max(c.a, g * 0.5));
  }
  // On a scenario journey: a violet outline round the vehicle.
  if ((v_flags & 64) != 0) c = over(c, vec3(0.62, 0.2, 0.86), abs(box(p, h + 0.12, 0.3)) - 0.13, aa);
  float a = c.a * u_alpha;
  if (a <= 0.003) discard;
  outColor = vec4(c.rgb * a, a);
}`;

const PALETTE = [
  [0.94, 0.94, 0.95], [0.12, 0.12, 0.13], [0.68, 0.7, 0.73], [0.42, 0.44, 0.47],
  [0.16, 0.25, 0.48], [0.72, 0.12, 0.12], [0.2, 0.42, 0.75], [0.18, 0.4, 0.3],
].flat();
const SIZES = [
  ...(['car', 'van', 'bus', 'lorry'] as const).flatMap((k) => [VEHICLE_PARAMS[k].length, VEHICLE_PARAMS[k].width]),
  ...(['police', 'ambulance', 'fire'] as const).flatMap((k) => [EMERGENCY_SIZE[k].length, EMERGENCY_SIZE[k].width]),
  ...(['cone', 'works', 'signal', 'barrier'] as const).flatMap((k) => [PROP_SIZE[k].length, PROP_SIZE[k].width]),
  AIRCRAFT_SIZE.helicopter.length, AIRCRAFT_SIZE.helicopter.width,
];

export interface VehicleFrame {
  data: Float32Array;
  count: number;
  origin: [number, number];
  unit: number;
  interval: number;
}

export class VehicleLayer {
  private readonly canvas: HTMLCanvasElement;
  private gl: WebGL2RenderingContext | null = null;
  private program: WebGLProgram | null = null;
  private vao: WebGLVertexArrayObject | null = null;
  private instances: WebGLBuffer | null = null;
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  /** The latest poses from the worker (read by the end-to-end tests). */
  frame: VehicleFrame | null = null;
  private frameAt = 0;
  private uploaded = true;
  /** The map's camera at its last draw (world pixels → clip space). */
  private matrix: ArrayLike<number> | null = null;
  private raf = 0;
  /** Traffic Visualisation settings: when the sprites show and how strongly. */
  view: TrafficView = DEFAULT_TRAFFIC_VIEW;
  /** The map layer that passes the camera over each time the map draws. */
  readonly cameraLayer: CustomLayerInterface;

  constructor(private readonly map: MlMap) {
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'rd-vehicle-canvas';
    this.canvas.setAttribute('aria-hidden', 'true');
    Object.assign(this.canvas.style, { position: 'absolute', left: '0', top: '0', pointerEvents: 'none' });
    map.getCanvas().after(this.canvas);
    const self = this;
    this.cameraLayer = {
      id: VEHICLE_LAYER_ID,
      type: 'custom',
      renderingMode: '2d',
      render(_gl: WebGLRenderingContext | WebGL2RenderingContext, args: CustomRenderMethodInput) {
        self.matrix = Float64Array.from(args.modelViewProjectionMatrix as ArrayLike<number>);
        self.draw();
      },
    };
    this.init();
  }

  /** Take the canvas off the map (the controller removes the camera layer). */
  destroy(): void {
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    const gl = this.gl;
    if (gl && !gl.isContextLost()) {
      gl.deleteBuffer(this.instances);
      gl.deleteVertexArray(this.vao);
      gl.deleteProgram(this.program);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
    this.gl = null;
    this.canvas.remove();
  }

  setView(view: TrafficView): void {
    this.view = view;
    this.draw();
  }

  /** Show a new set of poses (from the worker). */
  setFrame(f: VehicleFrame): void {
    this.frame = f;
    this.frameAt = performance.now();
    this.uploaded = false;
    // Animate only while the sprites can be seen; zoomed out, a frame changes nothing on screen.
    if (vehiclesShown(this.view, this.map.getZoom())) this.animate();
    else this.draw();
  }

  clear(): void {
    this.frame = null;
    this.draw();
  }

  /** Redraw every display frame until the vehicles reach the latest poses. */
  private animate(): void {
    if (this.raf) return;
    const step = () => {
      this.raf = 0;
      const t = this.draw();
      if (t < 1) this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  }

  private init(): void {
    const gl = this.canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false });
    if (!gl) throw new Error('WebGL 2 is not available for the traffic layer');
    this.gl = gl;
    const program = gl.createProgram()!;
    for (const [type, src] of [[gl.VERTEX_SHADER, VERT], [gl.FRAGMENT_SHADER, FRAG]] as const) {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src);
      gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(`vehicle shader: ${gl.getShaderInfoLog(sh)}`);
      gl.attachShader(program, sh);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`vehicle program: ${gl.getProgramInfoLog(program)}`);
    this.program = program;
    for (const u of ['u_matrix', 'u_t', 'u_scale', 'u_sizes', 'u_alpha', 'u_palette', 'u_clock']) this.uniforms[u] = gl.getUniformLocation(program, u);

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const corners = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, corners);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]), gl.STATIC_DRAW);
    const aCorner = gl.getAttribLocation(program, 'a_corner');
    gl.enableVertexAttribArray(aCorner);
    gl.vertexAttribPointer(aCorner, 2, gl.FLOAT, false, 0, 0);

    this.instances = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
    const stride = FRAME_STRIDE * 4;
    for (const [name, offset] of [['a_from', 0], ['a_to', 3], ['a_meta', 6]] as const) {
      const loc = gl.getAttribLocation(program, name);
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 3, gl.FLOAT, false, stride, offset * 4);
      gl.vertexAttribDivisor(loc, 1);
    }
    gl.useProgram(program);
    gl.uniform2fv(this.uniforms.u_sizes, SIZES);
    gl.uniform3fv(this.uniforms.u_palette, PALETTE);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 0, 0);
  }

  /** Match the map canvas: same pixels, same place on the page. */
  private fit(gl: WebGL2RenderingContext): void {
    const src = this.map.getCanvas();
    if (this.canvas.width !== src.width || this.canvas.height !== src.height) {
      this.canvas.width = src.width;
      this.canvas.height = src.height;
    }
    if (this.canvas.style.width !== src.style.width || this.canvas.style.height !== src.style.height) {
      this.canvas.style.width = src.style.width;
      this.canvas.style.height = src.style.height;
    }
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
  }

  /**
   * Draw the vehicles where they are now, with the map's latest camera.
   * Returns how far between the last two poses they are (1: arrived).
   */
  draw(): number {
    const gl = this.gl;
    if (!gl || !this.program || gl.isContextLost()) return 1;
    this.fit(gl);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const f = this.frame;
    const m = this.matrix;
    if (!f || !f.count || !m) return 1;
    const zoom = this.map.getZoom();
    const alpha = vehicleAlpha(this.view, zoom);
    if (alpha <= 0) return 1;

    if (!this.uploaded) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.instances);
      gl.bufferData(gl.ARRAY_BUFFER, f.data.subarray(0, f.count * FRAME_STRIDE), gl.DYNAMIC_DRAW);
      this.uploaded = true;
    }
    // Matrix: map's MVP (world pixels) × translate(origin) × scale(metres → world pixels, y north).
    // Kept in double precision until the end so vehicles don't jitter at street zooms.
    const worldSize = 512 * 2 ** zoom;
    const origin: [number, number] = [f.origin[0] * worldSize, f.origin[1] * worldSize];
    gl.uniformMatrix4fv(this.uniforms.u_matrix, false, originMatrix(m, origin, f.unit * worldSize));
    const t = Math.min(1, (performance.now() - this.frameAt) / f.interval);
    gl.uniform1f(this.uniforms.u_t, t);
    const carPx = VEHICLE_PARAMS.car.length * pixelsPerMetre(zoom, this.map.getCenter().lat);
    gl.uniform1f(this.uniforms.u_scale, Math.max(1, MIN_CAR_PX / carPx));
    gl.uniform1f(this.uniforms.u_alpha, alpha);
    gl.uniform1f(this.uniforms.u_clock, (performance.now() / 1000) % 1000);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, f.count);
    return t;
  }
}

/** m × T(origin) × S(unit, −unit, 1), computed in double precision. */
function originMatrix(m: ArrayLike<number>, origin: [number, number], unit: number): Float32Array {
  const out = new Float32Array(16);
  const [ox, oy] = origin;
  for (let r = 0; r < 4; r++) {
    // Column-major: element (row r, col c) is m[c * 4 + r].
    out[0 * 4 + r] = m[0 * 4 + r] * unit;
    out[1 * 4 + r] = -m[1 * 4 + r] * unit;
    out[2 * 4 + r] = m[2 * 4 + r];
    out[3 * 4 + r] = m[0 * 4 + r] * ox + m[1 * 4 + r] * oy + m[3 * 4 + r];
  }
  return out;
}
