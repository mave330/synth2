// approach.js — DIRECT-TO, runway choice, the 3-degree path and energy state.
//
// Same logic as the ESP32 build (esp32_synthvis.ino: updateDest, drawNavHud,
// drawEnergyHud), so both displays agree on the numbers:
//   * pick an airfield; the landing runway is chosen automatically (the end
//     best lined up with the bearing to it, or into a 5 kt+ wind) and locked
//     inside 12 km, or pinned
//   * 3-degree path from the threshold + 15 m (50 ft) crossing height
//   * vertical: 1 dot = 0.7 deg, never less than 10 m; lateral 1 dot = 1.25 deg
//   * total energy as a height: path deviation + (V^2 - Vapp^2) / 2g
//
// Bearings are TRUE, like the rest of the app.

import { AIRPORTS, RUNWAYS } from './airports.js';
import { DEG, RAD, mPerDegLat, mPerDegLon, normDeg, diffDeg } from './geo.js';

export const GP_DEG = 3.0;          // glide path angle
export const GP_TCH = 15.0;         // threshold crossing height, m (50 ft)
export const GP_DOT_DEG = 0.7;      // glide path: one dot
export const LOC_DOT_DEG = 1.25;    // lateral: one dot
export const PATH_SHOW = 12000;     // show the 3D path inside this, m from threshold
export const PATH_LEN = 10000;      // and draw it this far out
const G = 9.80665;

// --- runways grouped by airfield ---------------------------------------------
// The generated table keeps runways and airfields separate; give each runway to
// its NEAREST airfield within 4 km (a radius alone hands one field's strips to
// its neighbour). Bucketed on a 0.1 deg grid so this is a few ms, not O(n^2).
const byField = new Map();
(function groupRunways() {
  const grid = new Map(), key = (la, lo) => `${Math.floor(la * 10)},${Math.floor(lo * 10)}`;
  for (const a of AIRPORTS) {
    const k = key(a.la, a.lo);
    if (!grid.has(k)) grid.set(k, []);
    grid.get(k).push(a);
  }
  for (const r of RUNWAYS) {
    const cl = Math.cos(r.la * DEG);
    let best = null, bd = 4000;
    const gi = Math.floor(r.la * 10), gj = Math.floor(r.lo * 10);
    for (let i = gi - 1; i <= gi + 1; i++)
      for (let j = gj - 1; j <= gj + 1; j++)
        for (const a of grid.get(`${i},${j}`) || []) {
          const d = Math.hypot((a.la - r.la) * 111320, (a.lo - r.lo) * 111320 * cl);
          if (d < bd) { bd = d; best = a; }
        }
    if (!best) continue;
    if (!byField.has(best.c)) byField.set(best.c, []);
    byField.get(best.c).push(r);
  }
})();

/** Both landing ends of every runway at airfield `code`. */
export function runwayEnds(code) {
  const out = [];
  for (const r of byField.get(code) || []) {
    const cl = Math.cos(r.la * DEG);
    const dx = (r.lo2 - r.lo1) * 111320 * cl, dy = (r.la2 - r.la1) * 111320;
    const len = Math.hypot(dx, dy);
    if (len < 100) continue;
    const ux = dx / len, uy = dy / len;
    // end 0: land at A towards B; end 1: land at B towards A
    for (const e of [0, 1]) {
      const sx = e ? -ux : ux, sy = e ? -uy : uy;
      const disp = (e ? r.d2 : r.d1) || 0;
      const la0 = e ? r.la2 : r.la1, lo0 = e ? r.lo2 : r.lo1;
      const hdg = normDeg(Math.atan2(sx, sy) * RAD);   // true landing direction
      const desig = (e ? r.i2 : r.i1) ||
        String(Math.round(hdg / 10) % 36 || 36).padStart(2, '0');
      out.push({
        desig, len, w: r.w, soft: r.s !== 0, hdg,
        lat: la0 + sy * disp / 111320, lon: lo0 + sx * disp / (111320 * cl),
        lx: sx, ly: sy,                                 // unit landing direction, E/N
      });
    }
  }
  return out;
}

export function airportByCode(code) { return AIRPORTS.find(a => a.c === code) || null; }

/** Airfields with names, for the menu: nearest first, or matching a search. */
export function listFields(lat, lon, query, n = 15) {
  const cl = Math.cos(lat * DEG);
  const q = (query || '').trim().toUpperCase();
  const out = [];
  for (const a of AIRPORTS) {
    if (q && !a.c.toUpperCase().includes(q) && !a.n.toUpperCase().includes(q)) continue;
    const dx = (a.lo - lon) * 111320 * cl, dy = (a.la - lat) * 111320;
    out.push({ a, d: Math.hypot(dx, dy), b: normDeg(Math.atan2(dx, dy) * RAD),
               nrw: (byField.get(a.c) || []).length });
  }
  out.sort((p, r) => {
    // exact ICAO match first when searching, then distance
    if (q) { const pe = p.a.c === q, re = r.a.c === q; if (pe !== re) return pe ? -1 : 1; }
    return p.d - r.d;
  });
  return out.slice(0, n);
}

// --- the active destination ----------------------------------------------------

export class Approach {
  constructor() {
    this.field = null;      // AIRPORTS entry
    this.ends = [];
    this.rw = -1;           // index into ends, -1 = none
    this.auto = true;
    this.locked = false;
    this.vapp = 65;         // kt
    try { const v = +localStorage.getItem('sv.vapp'); if (v >= 30 && v <= 200) this.vapp = v; } catch (e) {}
    this.info = null;
  }

  setVapp(kt) {
    this.vapp = Math.max(30, Math.min(200, Math.round(kt)));
    try { localStorage.setItem('sv.vapp', String(this.vapp)); } catch (e) {}
  }

  set(code, rwIndex = -1) {
    this.field = airportByCode(code);
    this.ends = this.field ? runwayEnds(code) : [];
    this.auto = rwIndex < 0;
    this.rw = this.auto ? -1 : rwIndex;
    this.locked = false;
  }

  clear() { this.field = null; this.ends = []; this.rw = -1; this.info = null; }

  _rb(lat, lon, tlat, tlon) {
    const dx = (tlon - lon) * mPerDegLon(lat), dy = (tlat - lat) * mPerDegLat(lat);
    return { d: Math.hypot(dx, dy), b: normDeg(Math.atan2(dx, dy) * RAD) };
  }

  /**
   * Recompute everything for this frame.
   * @param s       NavState (lat, lon, alt m, gs, vs m/s, ias m/s or NaN)
   * @param ground  (lat, lon) => terrain height m, NaN if not loaded
   */
  update(s, ground) {
    if (!this.field) { this.info = null; return null; }

    // automatic runway: the end best lined up with the bearing to it, longer
    // runways slightly preferred; locked once inside the path range
    if (this.auto && this.ends.length) {
      let keep = false;
      if (this.rw >= 0) {
        const e = this.ends[this.rw];
        const { d } = this._rb(s.lat, s.lon, e.lat, e.lon);
        keep = this.locked && d < PATH_SHOW * 1.3;
      }
      if (!keep) {
        this.locked = false;
        let best = 1e9;
        this.ends.forEach((e, i) => {
          const { b } = this._rb(s.lat, s.lon, e.lat, e.lon);
          let score = Math.abs(diffDeg(e.hdg, b)) - e.len * 0.002;
          // with 5 kt or more of wind, land into it: 20 points per kt of
          // headwind outweighs any arrival direction (max 180)
          const w = s.wind;
          if (w && s.source === 'msfs' && w.kt >= 5) score -= 20 * w.kt * Math.cos((w.dir - e.hdg) * DEG);
          if (score < best) { best = score; this.rw = i; }
        });
        const e = this.ends[this.rw];
        if (this._rb(s.lat, s.lon, e.lat, e.lon).d < PATH_SHOW) this.locked = true;
      }
    }

    const end = this.rw >= 0 ? this.ends[this.rw] : null;
    const tlat = end ? end.lat : this.field.la, tlon = end ? end.lon : this.field.lo;
    const { d, b } = this._rb(s.lat, s.lon, tlat, tlon);
    const info = {
      code: this.field.c, name: this.field.n, d, b,
      tlat, tlon, tElev: ground(tlat, tlon),
      ete: s.gs > 5 ? d / s.gs : NaN,
      rwy: end ? end.desig : null, auto: this.auto, end,
      onApp: false,
    };

    // on the approach: along-track distance before the threshold, cross-track
    if (end && info.tElev === info.tElev) {
      const ex = (s.lon - tlon) * mPerDegLon(tlat), ey = (s.lat - tlat) * mPerDegLat(tlat);
      const ad = -(ex * end.lx + ey * end.ly);              // + = before the threshold
      const xt = ex * end.ly - ey * end.lx;                 // + = right of centreline
      info.ad = ad; info.xt = xt;
      info.showPath = d < PATH_SHOW;
      if (ad > 100 && ad < 15000 && Math.abs(xt) < 3000) {
        const dev = s.alt - (info.tElev + GP_TCH + ad * Math.tan(GP_DEG * DEG));
        const dotM = Math.max(ad * Math.tan(GP_DOT_DEG * DEG), 10);
        info.onApp = true;
        info.dev = dev;                                     // m, + = above the path
        info.dotsV = Math.max(-2.5, Math.min(2.5, dev / dotM));
        info.dotsL = Math.max(-2.5, Math.min(2.5,
          Math.atan2(xt, ad + end.len) * RAD / LOC_DOT_DEG));

        // energy: speed error and the height it is worth
        const v = isFinite(s.ias) ? s.ias : s.gs;
        const va = this.vapp / 1.943844;
        info.dKt = v * 1.943844 - this.vapp;
        info.eFt = (dev + (v * v - va * va) / (2 * G)) * 3.280839895;
        info.verdict = verdict(info.eFt, dev * 3.280839895, info.dKt);
      }
    }
    this.info = info;
    return info;
  }
}

// One-line verdict, as on the ESP32.
function verdict(eTot, hFt, dKt) {
  if (Math.abs(eTot) <= 60) {
    if (hFt > 60 && dKt < -5) return { t: 'HIGH+SLOW: NOSE DOWN', c: 'cyan' };
    if (hFt < -60 && dKt > 5) return { t: 'LOW+FAST: NOSE UP', c: 'cyan' };
    return { t: 'ENERGY OK', c: 'hud' };
  }
  if (eTot > 0)
    return { t: hFt > 30 && dKt > 3 ? 'HIGH + FAST' : hFt > 30 ? 'TOO HIGH' : 'TOO FAST', c: 'amber' };
  return { t: hFt < -30 && dKt < -3 ? 'LOW + SLOW' : hFt < -30 ? 'TOO LOW' : 'TOO SLOW', c: 'red' };
}
