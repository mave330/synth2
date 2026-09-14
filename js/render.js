// render.js — WebGL2 renderer: sky dome + shaded terrain mesh.
//
// The look is modelled on Garmin SVT: hypsometric base tint by absolute
// elevation, cartographic hillshade from a fixed north-west sun, a lat/lon
// reference grid that recedes into haze, and TAWS colouring (yellow/red) driven
// by terrain height *relative to the aircraft*.
//
// PORTABILITY: the two shaders below are the spec for the ESP32 software
// rasteriser — `terrainColor()` is per-fragment here but becomes per-triangle
// (flat shaded) there, which is why it only depends on values a triangle
// centroid already has: elevation, normal, distance.

import { mat4, perspective, multiply, viewMatrix, viewRotationInverse, DEG } from './geo.js';

const SKY_VS = `#version 300 es
out vec2 vNdc;
void main(){
  // Fullscreen triangle, no vertex buffer needed.
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2.0 - 1.0;
  vNdc = p;
  gl_Position = vec4(p, 0.999999, 1.0);
}`;

const SKY_FS = `#version 300 es
precision highp float;
in vec2 vNdc;
uniform mat3 uInvRot;
uniform vec2 uTan;          // tan(fov/2)*aspect, tan(fov/2)
uniform vec3 uZenith, uHorizon, uHaze;
uniform vec3 uSun;
out vec4 frag;
void main(){
  vec3 rc = normalize(vec3(vNdc.x * uTan.x, vNdc.y * uTan.y, -1.0));
  vec3 rw = uInvRot * rc;                 // ENU direction, rw.z = sin(elevation)
  float z = rw.z;
  vec3 c;
  if (z >= 0.0) c = mix(uHorizon, uZenith, pow(min(z * 1.35, 1.0), 0.6));
  else          c = mix(uHorizon, uHaze,   pow(min(-z * 4.0, 1.0), 0.7));

  // Sun: a small disc plus the broad forward-scattered glow around it. Gives
  // the sky somewhere to come from, and makes the terrain's lighting direction
  // readable instead of arbitrary.
  float sd = max(dot(rw, uSun), 0.0);
  c += vec3(1.00, 0.94, 0.80) * pow(sd, 1400.0) * 1.6;
  c += vec3(1.00, 0.88, 0.68) * pow(sd, 9.0) * 0.16;

  frag = vec4(c, 1.0);
}`;

const TERRAIN_VS = `#version 300 es
precision highp float;
layout(location=0) in vec3 aPos;      // world ENU metres from the mesh base, z = true MSL
layout(location=1) in vec3 aNrm;
layout(location=2) in float aAo;      // height above the local smoothed terrain
layout(location=3) in float aSkirt;   // LOD-seam skirt drop, 0 on real terrain
layout(location=4) in float aWater;   // 1 where the surface is a water body
uniform mat4 uMVP;
uniform vec3 uEye;                    // aircraft position in the same frame
out vec2 vWorld;
out vec3 vNrm;
out float vElev;
out float vAo;
out float vDist;
out float vWater;
out float vLogZ;
void main(){
  // Earth curvature is applied here, relative to the eye, so the mesh itself is
  // viewpoint-independent and each clipmap level stays valid as we move.
  vec2 d = aPos.xy - uEye.xy;
  float dist = length(d);
  // vElev is the SURFACE elevation even for skirt vertices, so a skirt shades
  // exactly like the terrain it hangs from and disappears if it pokes through.
  vWorld = aPos.xy; vNrm = aNrm; vAo = aAo; vElev = aPos.z; vDist = dist; vWater = aWater;
  gl_Position = uMVP * vec4(aPos.xy, aPos.z - aSkirt - dot(d, d) / 12742017.6, 1.0);
  vLogZ = 1.0 + gl_Position.w;
}`;

const TERRAIN_FS = `#version 300 es
precision highp float;
in vec2 vWorld;
in vec3 vNrm;
in float vElev;
in float vAo;
in float vDist;
in float vWater;
in float vLogZ;

uniform vec3  uSun;          // unit vector toward the sun, ENU
uniform vec3  uEye;          // aircraft position, mesh frame
uniform float uCamAlt;       // aircraft altitude, m MSL
uniform float uFar;
uniform float uFcoef;
uniform vec3  uHorizon;      // haze colour terrain fades into
uniform vec2  uGeoScale;     // metres per degree: (lon, lat)
uniform vec2  uGeoOrigin;    // (lon0, lat0) of the mesh origin
uniform float uGrid;         // grid spacing in degrees, 0 = off
uniform float uWire;         // SVT terrain lattice spacing in degrees, 0 = off
uniform float uTaws;         // 0 = plain relief, 1 = TAWS colouring
uniform float uRefAlt;       // altitude the TAWS bands are measured from
uniform float uStyle;        // 0 = aviation hypsometric, 1 = PeakFinder relief

// Runways, painted straight into the terrain as procedural decals. Because they
// are evaluated per fragment in world metres they follow the real ground
// (Courchevel's 18% slope included), can never z-fight or float, and every
// marking is box-filtered against the pixel footprint so nothing shimmers.
#define MAX_RWY 32
uniform int  uRwyN;
uniform vec4 uRwyA[MAX_RWY];   // centre x, y (mesh frame), unit direction A->B
uniform vec4 uRwyB[MAX_RWY];   // half length, half width, displaced thr. at A, at B
uniform vec4 uRwyC[MAX_RWY];   // surface (0 paved, 1 soft, 2 snow), designator A, B (-1 none)

out vec4 frag;

const float R_EARTH = 6371008.8;

// Fraction of a pixel of footprint f (metres) centred at x that lies inside
// [-h, h]: an exact 1D box filter, so thin stripes fade instead of aliasing.
float box1(float x, float h, float f){
  return clamp((min(x + 0.5 * f, h) - max(x - 0.5 * f, -h)) / f, 0.0, 1.0);
}
float box2(vec2 p, vec2 c, vec2 h, vec2 f){
  return box1(p.x - c.x, h.x, f.x) * box1(p.y - c.y, h.y, f.y);
}

// Runway designator glyphs in a 3 m x 9 m cell, 1 m stroke, seven-segment
// stencil style (the way they are actually painted). Bits: a top, b top-right,
// c bottom-right, d bottom, e bottom-left, f top-left, g middle, 128 = R leg,
// 256 = centred stem (the "1").
const int GLYPH[13] = int[13](
  0x3F, 0x100, 0x5B, 0x4F, 0x66, 0x6D, 0x7D, 0x07, 0x7F, 0x6F,   // 0-9
  0x38, 0x39, 0xF3);                                             // L C R
float glyph(int g, vec2 p, vec2 f){          // p: x 0..3 across, y 0..9 along
  int m = GLYPH[g];
  float c = 0.0;
  if ((m & 0x01) != 0) c = max(c, box2(p, vec2(1.5, 8.5),  vec2(1.5, 0.5),  f));
  if ((m & 0x02) != 0) c = max(c, box2(p, vec2(2.5, 6.75), vec2(0.5, 2.25), f));
  if ((m & 0x04) != 0) c = max(c, box2(p, vec2(2.5, 2.25), vec2(0.5, 2.25), f));
  if ((m & 0x08) != 0) c = max(c, box2(p, vec2(1.5, 0.5),  vec2(1.5, 0.5),  f));
  if ((m & 0x10) != 0) c = max(c, box2(p, vec2(0.5, 2.25), vec2(0.5, 2.25), f));
  if ((m & 0x20) != 0) c = max(c, box2(p, vec2(0.5, 6.75), vec2(0.5, 2.25), f));
  if ((m & 0x40) != 0) c = max(c, box2(p, vec2(1.5, 4.5),  vec2(1.5, 0.5),  f));
  if ((m & 0x100) != 0) c = max(c, box2(p, vec2(1.5, 4.5), vec2(0.5, 4.5),  f));
  if ((m & 0x80) != 0) {                     // R: diagonal leg to bottom-right
    vec2 a = vec2(1.2, 4.5), b = vec2(2.6, 0.4), pa = p - a, ba = b - a;
    float dd = length(pa - ba * clamp(dot(pa, ba) / dot(ba, ba), 0.0, 1.0));
    c = max(c, clamp(0.5 - (dd - 0.5) / max(f.x, f.y), 0.0, 1.0));
  }
  return c;
}

// Evenly spaced parallel stripes: n stripes of half-width hw starting at
// x0 with pitch p. Once the pitch is sub-pixel it resolves to its mean grey.
float stripes(float x, float x0, float p, float n, float hw, float f){
  float j = clamp(floor((x - x0) / p + 0.5), 0.0, n - 1.0);
  float c = box1(x - (x0 + j * p), hw, f);
  float mean = (x > x0 - hw && x < x0 + (n - 1.0) * p + hw) ? 2.0 * hw / p : 0.0;
  return mix(c, mean, smoothstep(0.4, 1.0, f / p));
}

// ICAO Annex 14 markings for one runway end. s = metres from this end's
// physical edge along the runway, t = metres right of the centreline as seen
// by a pilot landing on it. Returns white-paint coverage.
float runwayEnd(float s, float t, float hl, float hw, float disp, float code, vec2 f){
  float L = 2.0 * hl, W = 2.0 * hw, at = abs(t);
  float sp = s - disp;                       // distance past the threshold
  float lda = L - disp;
  float m = 0.0;

  // Side stripes on wide runways.
  if (W >= 30.0) m = max(m, box1(at - (hw - 0.45), 0.45, f.y));

  // Displaced threshold: transverse bar across the runway + arrows down the
  // centreline pointing at it.
  if (disp > 1.0) {
    m = max(m, box1(sp + 0.9, 0.9, f.x) * step(at, hw));
    if (sp < -5.0) {
      float k = mod(sp, 40.0);               // arrow every 40 m
      float head = box1(at, 0.45, f.y) * box1(k - 28.0, 12.0, f.x);
      float wing = box1(at - (40.0 - k) * 0.12, 0.45, f.y) * box1(k - 34.0, 6.0, f.x);
      m = max(m, max(head, wing));
    }
  }
  if (sp < 0.0) return m;

  // Threshold "piano keys", 6 m in, 30 m long.
  float n = W < 22.0 ? 4.0 : W < 27.0 ? 6.0 : W < 38.0 ? 8.0 : W < 52.0 ? 12.0 : 16.0;
  float k = n * 0.5;
  float sw = min(1.8, (hw - 4.8) / (2.0 * k - 1.0));
  if (sw > 0.2) {
    float pitch = (hw - 3.0 - 1.8 - sw) / max(k - 1.0, 1.0);
    m = max(m, box1(sp - 21.0, 15.0, f.x) * stripes(at, 1.8 + sw * 0.5, pitch, k, sw * 0.5, f.y));
  }

  // Designator: letter nearest the threshold, number beyond it.
  float s0 = 48.0;
  if (code >= 4.0 && W >= 18.0) {
    float num = floor(code / 4.0), suf = code - num * 4.0;
    if (suf > 0.5) {
      int g = suf < 1.5 ? 10 : suf < 2.5 ? 11 : 12;
      m = max(m, glyph(g, vec2(t + 1.5, sp - s0), f.yx));
      s0 += 15.0;
    }
    vec2 fx = f.yx;
    m = max(m, glyph(int(floor(num / 10.0)), vec2(t + 3.75, sp - s0), fx));
    m = max(m, glyph(int(mod(num, 10.0)),    vec2(t - 0.75, sp - s0), fx));
    s0 += 9.0;
  }
  float cl0 = s0 + 12.0;                     // centreline starts past the numbers

  if (lda >= 800.0 && W >= 18.0) {
    // Aiming point and touchdown-zone bars (inner edges ~ 9-11 m off centre).
    float big = lda >= 2400.0 ? 1.0 : 0.0;
    float aim = lda >= 2400.0 ? 400.0 : lda >= 1200.0 ? 300.0 : 250.0;
    float aL  = lda >= 1200.0 ? 30.0 : 22.5;                  // half length
    float aW  = lda >= 1200.0 ? (W >= 45.0 ? 5.0 : 3.0) : 3.0; // half width
    float aIn = lda >= 1200.0 ? (W >= 45.0 ? 9.0 : 6.0) : 4.5;
    m = max(m, box1(sp - aim - aL, aL, f.x) * box1(at - aIn - aW, aW, f.y));

    if (lda >= 1800.0 && W >= 30.0) {
      float pairs = lda >= 2400.0 ? 6.0 : 4.0;
      float j = floor(sp / 150.0 + 0.5);
      float c0 = j * 150.0 + 11.25;          // bar centre along the runway
      if (j >= 1.0 && j <= pairs && abs(j * 150.0 - aim) > 60.0) {
        float bars = j <= 2.0 ? 3.0 : j <= 4.0 ? 2.0 : 1.0;
        m = max(m, box1(sp - c0, 11.25, f.x) *
                   stripes(at, aIn + 1.5, 4.5, bars, 1.5, f.y));
      }
    }
  }

  // Centreline: 30 m dashes, 20 m gaps, up to the middle of the runway.
  if (sp > cl0 && s < hl + 25.0) {
    float cw = W >= 45.0 ? 0.45 : 0.3;
    float ph = mod(sp - cl0, 50.0);
    float dash = box1(ph - 15.0, 15.0, f.x);
    dash = mix(dash, 0.6, smoothstep(12.0, 25.0, f.x));
    m = max(m, dash * box1(t, cw, f.y));
  }
  return m;
}


// Soft, desaturated matte ramp — the PeakFinder look: tan lowlands through grey
// rock to snow, no saturated colour, form carried almost entirely by shading.
vec3 relief(float h){
  vec3 c;
  if      (h <  700.0) c = mix(vec3(0.46,0.47,0.41), vec3(0.55,0.53,0.46), h/700.0);
  else if (h < 1500.0) c = mix(vec3(0.55,0.53,0.46), vec3(0.63,0.60,0.55), (h-700.0)/800.0);
  else if (h < 2400.0) c = mix(vec3(0.63,0.60,0.55), vec3(0.71,0.69,0.66), (h-1500.0)/900.0);
  else if (h < 3300.0) c = mix(vec3(0.71,0.69,0.66), vec3(0.80,0.79,0.78), (h-2400.0)/900.0);
  else                 c = mix(vec3(0.80,0.79,0.78), vec3(0.90,0.90,0.90),
                               clamp((h-3300.0)/1300.0, 0.0, 1.0));  // snow: light grey, not blown white
  return c;
}

// Aeronautical-chart hypsometric ramp.
vec3 hypso(float h){
  vec3 c;
  if      (h <  200.0) c = mix(vec3(0.16,0.34,0.19), vec3(0.26,0.44,0.20), h/200.0);
  else if (h <  600.0) c = mix(vec3(0.26,0.44,0.20), vec3(0.45,0.50,0.24), (h-200.0)/400.0);
  else if (h < 1100.0) c = mix(vec3(0.45,0.50,0.24), vec3(0.60,0.51,0.30), (h-600.0)/500.0);
  else if (h < 1700.0) c = mix(vec3(0.60,0.51,0.30), vec3(0.58,0.42,0.27), (h-1100.0)/600.0);
  else if (h < 2400.0) c = mix(vec3(0.58,0.42,0.27), vec3(0.50,0.38,0.32), (h-1700.0)/700.0);
  else if (h < 3200.0) c = mix(vec3(0.50,0.38,0.32), vec3(0.62,0.60,0.60), (h-2400.0)/800.0);
  else                 c = mix(vec3(0.62,0.60,0.60), vec3(0.92,0.93,0.95),
                               clamp((h-3200.0)/1300.0, 0.0, 1.0));
  return c;
}

void main(){
  float d = vDist;
  float elev = vElev;
  vec3 n = normalize(vNrm);

  bool peak = uStyle > 0.5;
  vec3 base = peak ? relief(elev) : hypso(elev);

  // Lakes and reservoirs, flagged by the mesh where the surface is exactly
  // level. Blended, so shorelines fade instead of showing a hard polygon edge.
  float w = smoothstep(0.35, 0.80, vWater);

  // Steep ground is bare rock: pulling colour toward grey on the steep faces
  // breaks up the flat elevation bands and reads far more like real terrain.
  float slope = 1.0 - clamp(n.z, 0.0, 1.0);
  base = mix(base, mix(base, vec3(0.44, 0.42, 0.41), 0.55),
             smoothstep(0.30, 0.78, slope) * (1.0 - w));

  // Ambient occlusion from the ridge/valley measure: valleys sink into shadow,
  // spurs catch light. This is most of the perceived depth. Water is a mirror,
  // not a surface with relief, so it opts out.
  float ao = clamp(vAo, -1.0, 1.0);          // already normalised, ring-invariant
  base *= 1.0 + (0.18 * ao - 0.14 * max(-ao, 0.0)) * (1.0 - w);

  base = mix(base, peak ? vec3(0.50, 0.57, 0.64) : vec3(0.11, 0.24, 0.39), w);

  // --- TAWS bands, relative to the aircraft ------------------------------
  // Tint rather than replace: Garmin/Dynon keep the hillshade readable through
  // the caution/warning colour, so you can still see the shape of the threat.
  if (uTaws > 0.5) {
    float rel = elev - uRefAlt;
    if (rel > -30.0)        base = mix(base, vec3(0.72,0.11,0.11), 0.62);  // < 100 ft below
    else if (rel > -305.0)  base = mix(base, vec3(0.80,0.68,0.10), 0.50);  // < 1000 ft below
  }

  // --- runways ------------------------------------------------------------
  // Derivatives are taken once, outside the loop (they are undefined inside
  // non-uniform control flow).
  vec2 dpx = dFdx(vWorld), dpy = dFdy(vWorld);
  float rwy = 0.0;
  for (int i = 0; i < MAX_RWY; i++) {
    if (i >= uRwyN) break;
    vec2 dir = uRwyA[i].zw, rgt = vec2(dir.y, -dir.x);
    vec2 rel = vWorld - uRwyA[i].xy;
    float u = dot(rel, dir), v = dot(rel, rgt);
    // Pixel footprint in metres along / across this runway.
    vec2 f = max(vec2(length(vec2(dot(dpx, dir), dot(dpy, dir))),
                      length(vec2(dot(dpx, rgt), dot(dpy, rgt)))), vec2(1e-3));
    float hl = uRwyB[i].x, hw = uRwyB[i].y;
    // Never let a distant strip shrink below ~1.5 px: real SVTs exaggerate
    // far runways the same way so they stay findable.
    float hwE = max(hw, 0.75 * f.y), hlE = max(hl, 0.75 * f.x);
    if (abs(u) > hlE + f.x || abs(v) > hwE + f.y) continue;
    float cov = box1(u, hlE, f.x) * box1(v, hwE, f.y);
    if (cov <= 0.0) continue;

    float surf = uRwyC[i].x;
    vec3 col;
    if (surf < 0.5) {
      // Asphalt, lightening with distance where the paint averages in.
      col = mix(vec3(0.27, 0.28, 0.29), vec3(0.58, 0.59, 0.61), smoothstep(1.5, 14.0, f.y));
      bool endA = u < 0.0;
      float m = runwayEnd(endA ? u + hl : hl - u, endA ? v : -v, hl, hw,
                          endA ? uRwyB[i].z : uRwyB[i].w,
                          endA ? uRwyC[i].y : uRwyC[i].z, f);
      col = mix(col, vec3(0.93, 0.94, 0.95), m);
    } else if (surf < 1.5) {
      // Mown grass strip: lighter and yellower than the surrounding terrain,
      // with soft edges instead of paint.
      col = peak ? vec3(0.62, 0.62, 0.50) : vec3(0.42, 0.52, 0.27);
      cov *= smoothstep(0.0, 0.25, 1.0 - abs(v) / hwE);
    } else {
      col = vec3(0.92, 0.93, 0.95);
    }
    base = mix(base, col, cov);
    rwy = max(rwy, cov);
  }
  w *= 1.0 - rwy;                            // a runway is never a lake

  // --- shading ------------------------------------------------------------
  float lam  = max(dot(n, uSun), 0.0);
  float sky  = 0.5 + 0.5 * n.z;                    // ambient sky occlusion-ish
  vec3 c;
  if (peak) {
    // Matte, no specular, but enough directional contrast + gentle slope
    // shadowing that ridges and valleys read the way PeakFinder renders them.
    float ao = 0.84 + 0.16 * n.z;                  // steep faces a little darker
    c = base * ((0.46 + 0.58 * lam) * ao + 0.06 * sky);
  } else {
    c = base * (0.30 * sky + 0.85 * lam);
    // Sharpen ridges a little: rim highlight on slopes facing the sun edge-on.
    c += base * 0.12 * pow(1.0 - abs(n.z), 3.0);
  }

  // --- water surface ------------------------------------------------------
  // Water gets brighter and skyward-tinted at grazing angles (Fresnel) plus a
  // tight sun glint, which is what makes it read as water rather than a flat
  // grey polygon lying on the ground.
  if (w > 0.0) {
    vec3 V = normalize(vec3(uEye.xy - vWorld, uEye.z - elev));
    float fres = pow(1.0 - clamp(V.z, 0.0, 1.0), 4.0);
    vec3 skyRefl = peak ? uHorizon : mix(uHorizon, vec3(0.32, 0.52, 0.82), 0.45);
    c = mix(c, skyRefl, (0.28 + 0.55 * fres) * w);
    vec3 H = normalize(uSun + V);
    c += vec3(pow(max(H.z, 0.0), 180.0) * 0.85 * w);
  }

  // --- SVT terrain lattice -----------------------------------------------
  // The fine dark mesh Garmin/Dynon draw over synthetic terrain: it's what
  // makes slope and distance readable on an otherwise flat-shaded surface.
  if (uWire > 0.0) {
    vec2 ll = uGeoOrigin + vec2(vWorld.x / uGeoScale.x, vWorld.y / uGeoScale.y);
    vec2 g  = ll / uWire;
    vec2 w  = fwidth(g);
    vec2 f  = abs(fract(g - 0.5) - 0.5) / max(w, vec2(1e-6));
    float line = 1.0 - min(min(f.x, f.y), 1.0);
    line *= smoothstep(1.9, 0.8, max(w.x, w.y));   // fade out before it aliases
    c *= mix(1.0, 0.66, line * 0.85 * (1.0 - rwy));
  }

  // --- lat/lon reference grid --------------------------------------------
  if (uGrid > 0.0) {
    vec2 ll = uGeoOrigin + vec2(vWorld.x / uGeoScale.x, vWorld.y / uGeoScale.y);
    vec2 g  = ll / uGrid;
    vec2 w  = fwidth(g);
    vec2 f  = abs(fract(g - 0.5) - 0.5) / max(w, vec2(1e-6));
    float line = 1.0 - min(min(f.x, f.y), 1.0);
    line *= smoothstep(1.6, 0.7, max(w.x, w.y));   // drop out when it would alias
    c = mix(c, c * 0.55 + vec3(0.25), line * 0.5);
  }

  // --- distance haze ------------------------------------------------------
  // Stronger, earlier haze in relief mode gives the signature stacked pale
  // ridgelines receding into the sky.
  float fDist  = peak ? 0.46 : 0.62;
  float fCurve = peak ? 1.5  : 2.2;
  float fog = 1.0 - exp(-pow(d / (uFar * fDist), fCurve));
  // Haze scatters forward, so distance looking toward the sun is brighter and
  // warmer than distance looking away — the cue that sells depth in real air.
  vec3 Vf = normalize(vec3(vWorld - uEye.xy, elev - uEye.z));
  float toSun = max(dot(Vf, uSun), 0.0);
  vec3 hazeCol = mix(uHorizon, uHorizon * vec3(1.16, 1.10, 0.98) + 0.05,
                     pow(toSun, 6.0) * 0.75);
  c = mix(c, hazeCol, clamp(fog, 0.0, 1.0));

  // A touch of ordered noise: the elevation ramp and the haze both produce wide
  // smooth gradients, which band badly on 8-bit displays.
  float dith = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  c += (dith - 0.5) * (1.0 / 255.0);

  frag = vec4(c, 1.0);
  // Logarithmic depth: keeps 60 m foreground and 45 km ridges both crisp even
  // on a 16-bit depth buffer.
  gl_FragDepth = log2(vLogZ) * uFcoef * 0.5;
}`;

export const MAX_RWY = 32;

// '04L' -> 4*4 + 1 (suffix 0 none, 1 L, 2 C, 3 R); -1 when not a designator.
// Must match the shader's decoding in runwayEnd().
function designatorCode(id) {
  const m = /^0?(\d{1,2})([LCR]?)$/.exec(id || '');
  if (!m || +m[1] < 1 || +m[1] > 36) return -1;
  return +m[1] * 4 + ' LCR'.indexOf(m[2] || ' ');
}

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS))
    throw new Error(gl.getShaderInfoLog(s) + '\n' + src);
  return s;
}
function link(gl, vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  return p;
}
function uniforms(gl, p) {
  const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(p, i);
    u[info.name] = gl.getUniformLocation(p, info.name);
  }
  return u;
}

export class Renderer {
  constructor(canvas) {
    const gl = canvas.getContext('webgl2', {
      antialias: true, depth: true, alpha: false, powerPreference: 'high-performance'
    });
    if (!gl) throw new Error('WebGL2 unavailable — needs iOS 15+ / a modern browser.');
    this.gl = gl; this.canvas = canvas;

    this.skyProg = link(gl, SKY_VS, SKY_FS);
    this.skyU = uniforms(gl, this.skyProg);
    this.terProg = link(gl, TERRAIN_VS, TERRAIN_FS);
    this.terU = uniforms(gl, this.terProg);
    // Runway decals, see setRunways().
    this.rwyA = new Float32Array(4 * MAX_RWY);
    this.rwyB = new Float32Array(4 * MAX_RWY);
    this.rwyC = new Float32Array(4 * MAX_RWY);
    this.rwyN = 0;

    this.vao = gl.createVertexArray();
    this.vboPos = gl.createBuffer();
    this.vboNrm = gl.createBuffer();
    this.vboAo = gl.createBuffer();
    this.vboSkirt = gl.createBuffer();
    this.vboWater = gl.createBuffer();
    this.ibo = gl.createBuffer();
    this.indexCount = 0;
    this.indexType = gl.UNSIGNED_SHORT;

    this.proj = mat4(); this.view = mat4(); this.mvp = mat4();
    this.invRot = new Float32Array(9);
    this.emptyVao = gl.createVertexArray();

    this.fovDeg = 60;
    this.grid = 0.01;
    this.taws = true;
    this.sunAzDeg = 315; this.sunElDeg = 42;

    // Two looks. 'relief' is the PeakFinder-style pale, hazy panorama; sky
    // colours change with it so distant ridges fade into a matching horizon.
    this.palettes = {
      // Deeper, more saturated blue and a hazier blue-grey terrain fade: the
      // Garmin SVT / Dynon SynVis sky.
      aviation: { zenith: [0.04, 0.19, 0.55], horizon: [0.44, 0.63, 0.85], haze: [0.50, 0.57, 0.62] },
      relief:   { zenith: [0.36, 0.55, 0.78], horizon: [0.85, 0.89, 0.93], haze: [0.80, 0.85, 0.89] },
    };
    this.wire = 0;
    this.style = 'relief';
    this.sky = this.palettes.relief;

    gl.disable(gl.CULL_FACE);            // heightfield: never cull, avoids holes
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
  }

  /** Switch visual style ('relief' | 'aviation'); also swaps the sky palette. */
  setStyle(style) {
    this.style = style;
    this.sky = this.palettes[style] || this.palettes.relief;
  }

  /**
   * Runways to paint into the terrain, nearest first (at most MAX_RWY).
   * Each: {ax, ay, bx, by} ends in the mesh's local ENU frame (A = threshold of
   * designator i1), w width m, s surface, i1/i2 designators, d1/d2 displaced
   * thresholds m.
   */
  setRunways(list) {
    const n = Math.min(list.length, MAX_RWY);
    const A = this.rwyA, B = this.rwyB, C = this.rwyC;
    for (let i = 0; i < n; i++) {
      const r = list[i], k = i * 4;
      const dx = r.bx - r.ax, dy = r.by - r.ay, len = Math.hypot(dx, dy) || 1;
      A[k] = (r.ax + r.bx) / 2; A[k + 1] = (r.ay + r.by) / 2;
      A[k + 2] = dx / len; A[k + 3] = dy / len;
      B[k] = len / 2; B[k + 1] = r.w / 2; B[k + 2] = r.d1; B[k + 3] = r.d2;
      C[k] = r.s; C[k + 1] = designatorCode(r.i1); C[k + 2] = designatorCode(r.i2);
    }
    this.rwyN = n;
  }

  /**
   * Upload a rebuilt TerrainMesh. Storage is allocated once and refilled with
   * bufferSubData afterwards — bufferData reallocates the whole store every
   * call, which is ~650 kB of churn per rebuild for no reason.
   */
  upload(mesh, topologyChanged) {
    const gl = this.gl;
    gl.bindVertexArray(this.vao);
    const alloc = topologyChanged || !this._allocated;
    const put = (vbo, arr, loc, size) => {
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      if (alloc) {
        gl.bufferData(gl.ARRAY_BUFFER, arr, gl.DYNAMIC_DRAW);
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
      } else {
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, arr);
      }
    };
    put(this.vboPos, mesh.positions, 0, 3);
    put(this.vboNrm, mesh.normals, 1, 3);
    put(this.vboAo, mesh.ao, 2, 1);
    put(this.vboSkirt, mesh.skirt, 3, 1);
    put(this.vboWater, mesh.water, 4, 1);
    if (alloc) {
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.ibo);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW);
      this.indexCount = mesh.indices.length;
      this.indexType = mesh.indices.BYTES_PER_ELEMENT === 4
        ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;
    }
    this._allocated = true;
    gl.bindVertexArray(null);
  }

  /**
   * Project a point in the mesh's world frame to CSS pixels, using the MVP from
   * the last draw(). Returns {x, y, visible}; visible is false behind the eye.
   */
  project(x, y, z, out) {
    out = out || {};
    const m = this.mvp;
    // Mirror the vertex shader's eye-relative curvature drop, or labels drift
    // off their features at range.
    const dx = x - this._eyeX, dy = y - this._eyeY;
    z -= (dx * dx + dy * dy) / 12742017.6;
    const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
    const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (cw <= 1) { out.visible = false; return out; }
    out.x = (cx / cw * 0.5 + 0.5) * this.canvas.clientWidth;
    out.y = (0.5 - cy / cw * 0.5) * this.canvas.clientHeight;
    out.w = cw;
    out.visible = true;
    return out;
  }

  resize(dpr) {
    const c = this.canvas;
    const w = Math.round(c.clientWidth * dpr), h = Math.round(c.clientHeight * dpr);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    return c.clientWidth / Math.max(c.clientHeight, 1);
  }

  /**
   * @param state {eye:[x,y,z], heading, pitch, roll, refAlt}
   *              eye is in the mesh's local ENU frame.
   * @param geo   {lat0, lon0, mLat, mLon} of the mesh origin
   */
  draw(state, geo, far) {
    const gl = this.gl;
    const aspect = this.resize(Math.min(devicePixelRatio || 1, 2));
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);

    const fov = this.fovDeg * DEG;
    perspective(this.proj, fov, aspect, 20, far * 1.3);
    this._eyeX = state.eye[0]; this._eyeY = state.eye[1];
    viewMatrix(this.view, state.eye, state.heading, state.pitch, state.roll);
    multiply(this.mvp, this.proj, this.view);
    viewRotationInverse(this.invRot, this.view);
    const fcoef = 2 / Math.log2(far * 1.3 + 1);

    gl.depthMask(false); gl.disable(gl.DEPTH_TEST);
    gl.useProgram(this.skyProg);
    gl.bindVertexArray(this.emptyVao);
    gl.uniformMatrix3fv(this.skyU['uInvRot'], false, this.invRot);
    const t = Math.tan(fov / 2);
    gl.uniform2f(this.skyU['uTan'], t * aspect, t);
    gl.uniform3fv(this.skyU['uZenith'], this.sky.zenith);
    gl.uniform3fv(this.skyU['uHorizon'], this.sky.horizon);
    gl.uniform3fv(this.skyU['uHaze'], this.sky.haze);
    const saz = this.sunAzDeg * DEG, sel = this.sunElDeg * DEG;
    gl.uniform3f(this.skyU['uSun'],
      Math.sin(saz) * Math.cos(sel), Math.cos(saz) * Math.cos(sel), Math.sin(sel));
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.depthMask(true); gl.enable(gl.DEPTH_TEST); gl.clear(gl.DEPTH_BUFFER_BIT);
    if (!this.indexCount) return;

    const az = this.sunAzDeg * DEG, el = this.sunElDeg * DEG;
    gl.useProgram(this.terProg);
    gl.bindVertexArray(this.vao);
    gl.uniformMatrix4fv(this.terU['uMVP'], false, this.mvp);
    gl.uniform3f(this.terU['uEye'], state.eye[0], state.eye[1], state.eye[2]);
    gl.uniform3f(this.terU['uSun'],
      Math.sin(az) * Math.cos(el), Math.cos(az) * Math.cos(el), Math.sin(el));
    gl.uniform1f(this.terU['uCamAlt'], state.eye[2]);
    gl.uniform1f(this.terU['uRefAlt'], state.refAlt);
    gl.uniform1f(this.terU['uFar'], far);
    gl.uniform1f(this.terU['uFcoef'], fcoef);
    gl.uniform1f(this.terU['uTaws'], this.taws ? 1 : 0);
    gl.uniform1f(this.terU['uStyle'], this.style === 'relief' ? 1 : 0);
    gl.uniform1f(this.terU['uGrid'], this.grid);
    gl.uniform1f(this.terU['uWire'], this.wire);
    gl.uniform3fv(this.terU['uHorizon'], this.sky.horizon);
    gl.uniform2f(this.terU['uGeoScale'], geo.mLon, geo.mLat);
    gl.uniform2f(this.terU['uGeoOrigin'], geo.lon0, geo.lat0);
    gl.uniform1i(this.terU['uRwyN'], this.rwyN);
    if (this.rwyN) {
      gl.uniform4fv(this.terU['uRwyA[0]'], this.rwyA);
      gl.uniform4fv(this.terU['uRwyB[0]'], this.rwyB);
      gl.uniform4fv(this.terU['uRwyC[0]'], this.rwyC);
    }
    gl.drawElements(gl.TRIANGLES, this.indexCount, this.indexType, 0);
    gl.bindVertexArray(null);
  }
}
