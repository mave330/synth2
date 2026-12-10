// msfs.js — live Microsoft Flight Simulator data from the PC bridge.
//
// The bridge (msfs_horizon/pc_bridge/msfs_bridge.py) serves this app over plain
// HTTP on the LAN and streams its $AH lines at /feed as Server-Sent Events —
// the same lines the ESP32 boards get over UDP:
//
//   $AH,pitch,roll,hdg,ias,gs,alt,vs,qnh,agl,ong,lat,lon,track,paused,
//       winddir,windkt,galt[,magvar]*CK
//
// Conversions mirror flySimFeed() in the ESP32 sketch: the wire's bank is
// positive LEFT wing down (NavState wants right wing down), heading and track
// are MAGNETIC (the app is true north, so the sim's variation is learned from
// its true ground path), and `galt` is true altitude, blended into the sim's
// own height above ground near the runway so the eye never sinks into IGN
// terrain that differs from the sim's by a few metres.

import { DEG, RAD, normDeg, diffDeg, mPerDegLat, mPerDegLon, clamp } from './geo.js';

export const FEED_STALE_S = 2.0;

export function feedUrl() {
  const q = new URLSearchParams(location.search).get('feed');
  if (q) return q;
  return location.protocol === 'http:' ? `${location.origin}/feed` : null;
}

export class MsfsSource {
  constructor() {
    this.es = null;
    this.url = null;
    this.f = null;           // last parsed sample
    this.t = 0;              // performance.now() of it, ms
    this.magVar = 2.0;       // deg E; France is 0..3 E, learned in flight
    this._lv = null;         // last position/time for the variation estimate
    this.acc = 0;            // filtered dV/dt, m/s^2
    this._a0 = null;
    this.onFirst = null;     // called once, when the first valid sample arrives
    this.rate = 0; this._n = 0; this._rt = 0;
  }

  get fresh() { return this.f && (performance.now() - this.t) / 1000 < FEED_STALE_S; }

  start(url) {
    if (this.es || !url) return false;
    this.url = url;
    try { this.es = new EventSource(url); }
    catch (e) { this.es = null; return false; }
    this.es.onmessage = ev => this._line(ev.data);
    return true;
  }

  stop() { if (this.es) this.es.close(); this.es = null; }

  _line(s) {
    const star = s.lastIndexOf('*');
    if (s[0] !== '$' || star < 0) return;
    let ck = 0;
    for (let i = 1; i < star; i++) ck ^= s.charCodeAt(i);
    if (ck !== parseInt(s.slice(star + 1), 16)) return;
    const p = s.slice(1, star).split(',');
    if (p[0] !== 'AH' || p.length < 18) return;
    const n = i => +p[i];
    const f = {
      pitch: n(1), roll: n(2), hdg: n(3), ias: n(4), gs: n(5), vs: n(7),
      agl: n(9), ong: n(10) === 1, lat: n(11), lon: n(12), trk: n(13),
      paused: n(14) === 1, wdir: n(15), wkt: n(16), galt: n(17),
      mv: p.length > 18 && p[18] !== '' ? n(18) : NaN,   // sim's own variation, newer bridges
    };
    if (!isFinite(f.lat) || !isFinite(f.lon) || (f.lat === 0 && f.lon === 0)) return;
    const now = performance.now();
    if (isFinite(f.mv)) { this.magVar = f.mv; this._lv = null; }   // exact, nothing to learn
    else this._learnVariation(f, now);

    // acceleration along the flight path, from IAS, over >= 0.25 s windows
    if (!this._a0) this._a0 = { v: f.ias, t: now };
    else if (now - this._a0.t >= 250) {
      const a = (f.ias - this._a0.v) / 1.943844 / ((now - this._a0.t) / 1000);
      this.acc += (clamp(a, -5, 5) - this.acc) * 0.35;
      this._a0 = { v: f.ias, t: now };
    }

    const first = !this.f;
    this.f = f; this.t = now;
    this._n++;
    if (now - this._rt > 1000) { this.rate = this._n * 1000 / (now - this._rt || 1); this._n = 0; this._rt = now; }
    if (first && this.onFirst) this.onFirst();
  }

  // The sim's magnetic track against its true ground path gives its variation.
  _learnVariation(f, now) {
    const lv = this._lv;
    if (!lv || now - lv.t > 5000) { this._lv = { lat: f.lat, lon: f.lon, t: now }; return; }
    if (now - lv.t < 1500) return;
    const dx = (f.lon - lv.lon) * mPerDegLon(f.lat), dy = (f.lat - lv.lat) * mPerDegLat(f.lat);
    if (f.gs > 40 && dx * dx + dy * dy > 900) {
      const err = diffDeg(Math.atan2(dx, dy) * RAD, f.trk + this.magVar);
      if (Math.abs(err) < 15) this.magVar += err * 0.2;
    }
    this._lv = { lat: f.lat, lon: f.lon, t: now };
  }

  /** Write the latest sample into NavState. `ground(lat, lon)` = terrain m. */
  apply(s, ground) {
    const f = this.f;
    if (!f) return false;
    // Samples arrive at ~30 Hz and the screen runs at 60+: dead-reckon the
    // position along the track between them (capped, so a stall never flies on).
    const age = Math.min((performance.now() - this.t) / 1000, 0.15);
    const tr = (f.trk + this.magVar) * DEG, dist = f.paused ? 0 : f.gs / 1.943844 * age;
    s.lat = f.lat + Math.cos(tr) * dist / mPerDegLat(f.lat);
    s.lon = f.lon + Math.sin(tr) * dist / mPerDegLon(f.lat);
    s.pitch = f.pitch;
    s.roll = -f.roll;
    s.heading = normDeg(f.hdg + this.magVar);
    s.track = normDeg(f.trk + this.magVar);
    s.gs = f.gs / 1.943844;
    s.ias = f.ias / 1.943844;
    s.vs = f.vs * 0.00508;
    s.acc = this.acc;
    const msl = f.galt * 0.3048, agl = f.agl * 0.3048;
    const g = ground(f.lat, f.lon);
    const w = g === g ? clamp((150 - agl) / 100, 0, 1) : 0;
    s.alt = msl + (w ? (g + agl - msl) * w : 0) + (f.paused ? 0 : s.vs * age);
    s.wind = { dir: f.wdir, kt: f.wkt };
    s.paused = f.paused;
    s.fixAge = (performance.now() - this.t) / 1000;
    s.source = 'msfs';
    return true;
  }
}
