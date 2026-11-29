// hud.js — the PFD overlay drawn on a 2D canvas above the WebGL view.
//
// Conventions follow a Western attitude indicator: the pitch ladder and the
// roll pointer are attached to the horizon (so they rotate by -roll), the
// aircraft symbol and the roll scale are fixed to the airframe. The ladder is
// conformal with the 3D scene — the same vertical FOV is used for both, so a
// 10 deg ladder line lands exactly on terrain 10 deg below the nose.

import { DEG, RAD, normDeg, diffDeg, clamp, FT, KT, KMH } from './geo.js';

const WHITE = '#f2f5f8';
const AMBER = '#ffcc33';
const RED = '#ff4136';
const CYAN = '#5fd6ff';
const GREEN = '#61e26a';
const MAG = '#ff5ce6';
const VCOL = { hud: GREEN, cyan: CYAN, amber: AMBER, red: RED };

export class Hud {
  constructor(canvas) {
    this.c = canvas;
    this.ctx = canvas.getContext('2d');
    this.units = 'aero';           // 'aero' | 'metric'
    this.show = true;
  }

  resize() {
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const w = Math.round(this.c.clientWidth * dpr), h = Math.round(this.c.clientHeight * dpr);
    if (this.c.width !== w || this.c.height !== h) { this.c.width = w; this.c.height = h; }
    this.dpr = dpr;
    this.w = this.c.clientWidth; this.h = this.c.clientHeight;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  /**
   * @param s     NavState
   * @param opt   {fovDeg, agl, alert, terrainAhead, status}
   */
  draw(s, opt) {
    this.resize();
    const ctx = this.ctx, w = this.w, h = this.h;
    ctx.clearRect(0, 0, w, h);
    if (!this.show) return;

    this.u = Math.min(w, h) / 100;          // one layout unit ~ 1% of the short side
    this.pxPerRad = (h / 2) / Math.tan(opt.fovDeg * DEG / 2);
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    ctx.font = `600 ${(2.6 * this.u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    ctx.textBaseline = 'middle';

    this._ladder(s, opt);
    this._rollScale(s);
    this._aircraft();
    this._places(opt.places);
    this._path(opt.path);
    this._fpm(s, opt);
    this._airports(opt.airports);
    this._summits(opt.labels);
    this._speedTape(s);
    this._altTape(s);
    this._headingTape(s);
    this._dataBlock(s, opt);
    this._dto(s, opt);
    this._approachScales(opt.ap);
    this._overflying(opt.overflying);
    this._alert(opt);
  }

  // Towns, cities and landmarks on the ground. Deliberately quieter than the
  // summit and airfield tags — this is background context, not flight data.
  _places(list) {
    if (!list || !list.length) return;
    const ctx = this.ctx, u = this.u;
    ctx.textAlign = 'left';
    for (const p of list) {
      ctx.globalAlpha = p.alpha;
      const col = p.poi ? '#c9b8ff' : '#dfe7ef';
      ctx.fillStyle = col; ctx.strokeStyle = col;
      ctx.lineWidth = Math.max(1, 0.16 * u);

      // a small open square on the spot, like a chart settlement symbol
      const s = 0.75 * u;
      ctx.strokeRect(p.x - s, p.y - s, s * 2, s * 2);

      ctx.font = `600 ${(1.85 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
      const w = ctx.measureText(p.n).width;
      let bx = p.x + 1.6 * u;
      if (bx + w > this.w - u) bx = p.x - 1.6 * u - w;   // flip inside the screen
      ctx.globalAlpha = p.alpha * 0.55;
      ctx.fillStyle = 'rgba(6,10,16,0.75)';
      ctx.fillRect(bx - 0.5 * u, p.y - 1.35 * u, w + 1 * u, 2.7 * u);
      ctx.globalAlpha = p.alpha;
      ctx.fillStyle = col;
      ctx.fillText(p.n, bx, p.y);
    }
    ctx.globalAlpha = 1;
    ctx.font = `600 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
  }

  // ICAO tags over the runways drawn in the 3D scene, Garmin-style cyan.
  _airports(list) {
    if (!list || !list.length) return;
    const ctx = this.ctx, u = this.u;
    const metric = this.units === 'metric';
    ctx.textAlign = 'center';
    for (const a of list) {
      ctx.globalAlpha = a.alpha;
      ctx.strokeStyle = CYAN; ctx.fillStyle = CYAN;
      ctx.lineWidth = Math.max(1, 0.2 * u);
      // small upward leader off the field
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(a.x, a.y - 2.2 * u); ctx.stroke();
      const dist = metric ? `${(a.d / 1000).toFixed(1)} km` : `${(a.d / 1852).toFixed(1)} NM`;
      ctx.font = `700 ${(2.0 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
      const bw = Math.max(ctx.measureText(a.c).width, ctx.measureText(dist).width) + 1.4 * u;
      const bx = clamp(a.x - bw / 2, 1 * u, this.w - bw - 1 * u);
      const ty = a.y - 2.2 * u;
      ctx.globalAlpha = a.alpha * 0.8;
      ctx.fillStyle = 'rgba(4,18,26,0.62)';
      ctx.fillRect(bx, ty - 4.2 * u, bw, 4.4 * u);
      ctx.globalAlpha = a.alpha;
      ctx.fillStyle = CYAN;
      ctx.textAlign = 'left';
      ctx.fillText(a.c, bx + 0.7 * u, ty - 2.8 * u);
      ctx.font = `600 ${(1.7 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
      ctx.fillStyle = 'rgba(150,225,255,0.95)';
      ctx.fillText(dist, bx + 0.7 * u, ty - 0.9 * u);
      ctx.textAlign = 'center';
    }
    ctx.globalAlpha = 1;
    ctx.font = `600 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
  }

  // --- named summits, projected onto the peaks in the 3D view --------------

  _summits(labels) {
    if (!labels || !labels.length) return;
    const ctx = this.ctx, u = this.u;
    ctx.textAlign = 'left';
    ctx.font = `600 ${(2.1 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    const metric = this.units === 'metric';

    for (const L of labels) {
      const near = L.near;
      const col = near ? AMBER : WHITE;
      const x = L.x, y = L.y;
      // marker: a small chevron sitting on the summit
      ctx.strokeStyle = col; ctx.fillStyle = col;
      ctx.lineWidth = Math.max(1, 0.22 * u);
      ctx.globalAlpha = L.alpha;
      ctx.beginPath();
      ctx.moveTo(x - 1.3 * u, y - 1.3 * u); ctx.lineTo(x, y);
      ctx.lineTo(x + 1.3 * u, y - 1.3 * u);
      ctx.stroke();

      const ele = metric ? `${L.e} m` : `${Math.round(L.e * FT)} ft`;
      const dist = metric ? `${(L.d / 1000).toFixed(1)} km` : `${(L.d / 1852).toFixed(1)} NM`;
      const name = L.n;
      const ty = y - 2.2 * u;
      // leader tick
      ctx.beginPath(); ctx.moveTo(x, y - 1.3 * u); ctx.lineTo(x, ty + 0.6 * u); ctx.stroke();

      ctx.font = `700 ${(2.2 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
      const w1 = ctx.measureText(name).width;
      ctx.font = `600 ${(1.8 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
      const w2 = ctx.measureText(`${ele} · ${dist}`).width;
      const bw = Math.max(w1, w2) + 1.6 * u;
      let bx = x - bw / 2;
      bx = clamp(bx, 1 * u, this.w - bw - 1 * u);

      ctx.globalAlpha = L.alpha * 0.85;
      ctx.fillStyle = 'rgba(6,10,16,0.6)';
      ctx.fillRect(bx, ty - 4.4 * u, bw, 4.6 * u);
      ctx.globalAlpha = L.alpha;

      ctx.textAlign = 'left';
      ctx.fillStyle = col;
      ctx.font = `700 ${(2.2 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
      ctx.fillText(name, bx + 0.8 * u, ty - 2.9 * u);
      ctx.fillStyle = near ? '#ffe08a' : 'rgba(210,222,235,0.95)';
      ctx.font = `600 ${(1.8 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
      ctx.fillText(`${ele} · ${dist}`, bx + 0.8 * u, ty - 0.9 * u);
    }
    ctx.globalAlpha = 1;
    ctx.font = `600 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
  }

  // Persistent "OVERFLYING <peak>" banner when a summit is very close.
  _overflying(o) {
    if (!o) return;
    const ctx = this.ctx, u = this.u, w = this.w;
    ctx.textAlign = 'center';
    ctx.font = `700 ${(2.4 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    const metric = this.units === 'metric';
    const ele = metric ? `${o.e} m` : `${Math.round(o.e * FT)} ft`;
    const txt = `▲ ${o.n}  ${ele}`;
    const tw = ctx.measureText(txt).width + 3 * u;
    const y = this.h * 0.235;
    ctx.fillStyle = 'rgba(6,10,16,0.66)';
    ctx.fillRect(w / 2 - tw / 2, y - 2.2 * u, tw, 4.4 * u);
    ctx.strokeStyle = AMBER; ctx.lineWidth = Math.max(1, 0.2 * u);
    ctx.strokeRect(w / 2 - tw / 2, y - 2.2 * u, tw, 4.4 * u);
    ctx.fillStyle = AMBER;
    ctx.fillText(txt, w / 2, y);
    ctx.font = `600 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
  }

  // --- conformal pitch ladder --------------------------------------------

  _ladder(s, opt) {
    const ctx = this.ctx, w = this.w, h = this.h, u = this.u;
    const cx = w / 2, cy = h / 2;
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(-s.roll * DEG);                 // ladder rides with the horizon

    const yFor = d => -this.pxPerRad * Math.tan((d - s.pitch) * DEG);
    ctx.lineWidth = Math.max(1, 0.25 * u);
    ctx.strokeStyle = WHITE; ctx.fillStyle = WHITE;
    ctx.textAlign = 'right';

    // Zero-pitch (horizon) line, with the heading tick marks Garmin SVT and
    // Dynon SynVis put along it — they tie the attitude picture to the compass.
    const y0 = yFor(0);
    if (Math.abs(y0) < h * 2.5) {
      ctx.globalAlpha = 0.92;
      ctx.lineWidth = Math.max(1.4, 0.32 * u);
      ctx.beginPath(); ctx.moveTo(-w * 0.9, y0); ctx.lineTo(w * 0.9, y0); ctx.stroke();
      ctx.lineWidth = Math.max(1, 0.25 * u);
      if (opt.zeroPitchHeadings !== false) this._zeroPitchHeadings(s, y0);
    }

    ctx.globalAlpha = 0.85;
    for (let d = -90; d <= 90; d += 5) {
      if (d === 0) continue;
      const y = yFor(d);
      if (y < -h * 0.75 || y > h * 0.75) continue;
      const major = d % 10 === 0;
      const half = (major ? 11 : 5.5) * u;
      const gap = 2.6 * u;
      ctx.setLineDash(d < 0 ? [3 * u, 1.8 * u] : []);
      ctx.beginPath();
      ctx.moveTo(-half, y); ctx.lineTo(-gap, y);
      ctx.moveTo(gap, y); ctx.lineTo(half, y);
      ctx.stroke();
      ctx.setLineDash([]);
      if (major) {
        // Small down-ticks toward the horizon, as on a real ladder.
        const t = Math.sign(-d) * 1.8 * u;
        ctx.beginPath();
        ctx.moveTo(-half, y); ctx.lineTo(-half, y + t);
        ctx.moveTo(half, y); ctx.lineTo(half, y + t);
        ctx.stroke();
        ctx.textAlign = 'right';
        ctx.fillText(String(Math.abs(d)), -half - 1.2 * u, y);
        ctx.textAlign = 'left';
        ctx.fillText(String(Math.abs(d)), half + 1.2 * u, y);
      }
    }
    ctx.globalAlpha = 1;
    ctx.restore();
  }

  // Heading ticks along the zero-pitch line. Drawn inside the ladder's rolled
  // frame, and conformal: a tick sits exactly over the compass direction it
  // names, so terrain features line up with their bearing.
  _zeroPitchHeadings(s, y0) {
    const ctx = this.ctx, u = this.u;
    const hd = normDeg(s.heading);
    const first = Math.ceil((hd - 55) / 10) * 10;
    ctx.textAlign = 'center';
    for (let d = first; d <= hd + 55; d += 10) {
      const delta = diffDeg(d, hd);
      if (Math.abs(delta) > 55) continue;
      const x = this.pxPerRad * Math.tan(delta * DEG);
      const major = ((d % 30) + 30) % 30 === 0;
      ctx.globalAlpha = 0.9;
      ctx.beginPath();
      ctx.moveTo(x, y0);
      ctx.lineTo(x, y0 - (major ? 2.4 : 1.3) * u);
      ctx.stroke();
      if (major) {
        const dd = normDeg(d);
        const lbl = dd === 0 ? 'N' : dd === 90 ? 'E' : dd === 180 ? 'S' : dd === 270 ? 'W'
          : String(dd / 10);
        ctx.font = `600 ${(1.9 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
        ctx.fillText(lbl, x, y0 - 4.0 * u);
        ctx.font = `600 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
      }
    }
    ctx.globalAlpha = 1;
  }

  // --- roll scale (fixed) + pointer (rides with the horizon) --------------

  _rollScale(s) {
    const ctx = this.ctx, w = this.w, h = this.h, u = this.u;
    const cx = w / 2, cy = h / 2, R = Math.min(w, h) * 0.38;
    ctx.save(); ctx.translate(cx, cy);
    ctx.strokeStyle = WHITE; ctx.fillStyle = WHITE; ctx.lineWidth = Math.max(1, 0.22 * u);

    for (const a of [-60, -45, -30, -20, -10, 0, 10, 20, 30, 45, 60]) {
      const len = (a === 0 ? 0 : Math.abs(a) % 30 === 0 ? 2.6 : 1.6) * u;
      const t = (-90 + a) * DEG;              // 0 deg at the top of the arc
      const c = Math.cos(t), si = Math.sin(t);
      if (a === 0) {                          // fixed zero-bank triangle
        ctx.beginPath();
        ctx.moveTo(0, -R); ctx.lineTo(-1.5 * u, -R - 2.6 * u); ctx.lineTo(1.5 * u, -R - 2.6 * u);
        ctx.closePath(); ctx.stroke();
        continue;
      }
      ctx.beginPath();
      ctx.moveTo(c * R, si * R); ctx.lineTo(c * (R + len), si * (R + len));
      ctx.stroke();
    }

    // Pointer: bank angle, moving opposite the bank like every attitude gyro.
    ctx.rotate(-s.roll * DEG);
    ctx.fillStyle = Math.abs(s.roll) > 45 ? AMBER : WHITE;
    ctx.beginPath();
    ctx.moveTo(0, -R + 0.3 * u);
    ctx.lineTo(-1.6 * u, -R + 3.2 * u);
    ctx.lineTo(1.6 * u, -R + 3.2 * u);
    ctx.closePath(); ctx.fill();
    ctx.restore();

    // Numeric bank, so there is never any doubt about which way is which.
    if (Math.abs(s.roll) > 5) {
      ctx.fillStyle = Math.abs(s.roll) > 45 ? AMBER : WHITE;
      ctx.textAlign = 'center';
      ctx.font = `600 ${(2.2 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
      ctx.fillText(`${s.roll > 0 ? 'R' : 'L'}${Math.abs(s.roll).toFixed(0)}°`,
        cx, cy - R + 6.2 * u);
      ctx.font = `600 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    }
  }

  _aircraft() {
    const ctx = this.ctx, u = this.u, cx = this.w / 2, cy = this.h / 2;
    ctx.save();
    ctx.strokeStyle = '#111'; ctx.lineWidth = 1.1 * u;
    for (let pass = 0; pass < 2; pass++) {
      ctx.beginPath();
      ctx.moveTo(cx - 14 * u, cy); ctx.lineTo(cx - 5 * u, cy);
      ctx.lineTo(cx - 2.4 * u, cy + 2.6 * u);
      ctx.moveTo(cx + 14 * u, cy); ctx.lineTo(cx + 5 * u, cy);
      ctx.lineTo(cx + 2.4 * u, cy + 2.6 * u);
      ctx.stroke();
      ctx.strokeStyle = AMBER; ctx.lineWidth = 0.62 * u;
    }
    ctx.fillStyle = AMBER;
    ctx.beginPath(); ctx.arc(cx, cy, 0.55 * u, 0, 7); ctx.fill();
    ctx.restore();
  }

  // --- flight path marker (velocity vector) -------------------------------

  // Fighter-style energy cues (same as the ESP32 build):
  //  * flight path marker: where the aircraft is GOING (true track, climb angle),
  //    projected through the 3D camera so it sits on the terrain it will hit;
  //  * acceleration chevron left of it: above the wings = gaining speed;
  //  * on the approach: dashed -3 deg reference, speed bracket centred on VAPP
  //    (marker HIGH in the bracket = fast), total-energy bar and a verdict.
  _fpm(s, opt) {
    if (s.gs < 3 || !opt.projDir) return;
    const gamma = Math.atan2(s.vs, Math.max(s.gs, 1)) * RAD;
    const p = opt.projDir(s.track, gamma);
    if (!p.visible) return;
    const ctx = this.ctx, u = this.u, w = this.w, h = this.h;
    let x = p.x, y = p.y, pinned = false;
    const x0 = 16 * u, x1 = w - 20 * u, y0 = h * 0.2, y1 = h * 0.74;
    if (x < x0 || x > x1 || y < y0 || y > y1) {
      x = clamp(x, x0, x1); y = clamp(y, y0, y1); pinned = true;
    }
    const col = pinned ? 'rgba(200,200,200,0.8)' : GREEN;
    const ap = opt.ap && opt.ap.onApp ? opt.ap : null;

    // -3 deg reference, either side of the marker's track
    if (ap) {
      const r = opt.projDir(s.track, -3);
      if (r.visible) {
        ctx.save(); ctx.translate(r.x, r.y); ctx.rotate(-s.roll * DEG);
        ctx.strokeStyle = GREEN; ctx.lineWidth = Math.max(1.2, 0.3 * u);
        ctx.setLineDash([2.2 * u, 1.6 * u]);
        ctx.beginPath();
        ctx.moveTo(-8 * u, 0); ctx.lineTo(-18 * u, 0);
        ctx.moveTo(8 * u, 0); ctx.lineTo(18 * u, 0);
        ctx.stroke(); ctx.setLineDash([]);
        ctx.restore();
      }
    }

    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(-s.roll * DEG);
    ctx.strokeStyle = col; ctx.fillStyle = col; ctx.lineWidth = Math.max(1.4, 0.34 * u);
    const R = 1.8 * u;
    ctx.beginPath(); ctx.arc(0, 0, R, 0, 7); ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(-R, 0); ctx.lineTo(-R - 2.8 * u, 0);
    ctx.moveTo(R, 0); ctx.lineTo(R + 2.8 * u, 0);
    ctx.moveTo(0, -R); ctx.lineTo(0, -R - 1.8 * u);
    ctx.stroke();

    // acceleration chevron: dV/dt / g radians off the wings (up = gaining)
    if (isFinite(s.acc)) {
      const off = clamp(-s.acc / 9.80665 * this.pxPerRad, -8 * u, 8 * u);
      ctx.beginPath();
      ctx.moveTo(-R - 3.6 * u, off); ctx.lineTo(-R - 5.2 * u, off - 1.3 * u);
      ctx.moveTo(-R - 3.6 * u, off); ctx.lineTo(-R - 5.2 * u, off + 1.3 * u);
      ctx.stroke();
    }

    // speed bracket: centred on VAPP, +-10 kt fills it; fast = bracket drops
    if (ap && isFinite(ap.dKt)) {
      const dk = ap.dKt;
      const cS = Math.abs(dk) <= 5 ? GREEN : dk > 0 ? AMBER : RED;
      const c = -clamp(dk * 0.4 * u, -6 * u, 6 * u);
      const bx = R + 4.2 * u, bh = 4 * u;
      ctx.strokeStyle = cS; ctx.fillStyle = cS;
      ctx.beginPath();
      ctx.moveTo(bx - 1 * u, c - bh); ctx.lineTo(bx, c - bh); ctx.lineTo(bx, c + bh); ctx.lineTo(bx - 1 * u, c + bh);
      ctx.stroke();
      ctx.font = `700 ${(1.9 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
      ctx.textAlign = 'left';
      ctx.fillText((dk >= 0 ? '+' : '') + Math.round(dk), bx + 1 * u, c);
    }
    ctx.restore();
    ctx.font = `600 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
  }

  // 3-degree path: hoops along the glide path and the extended centreline,
  // already projected by main.js.
  _path(path) {
    if (!path) return;
    const ctx = this.ctx, u = this.u;
    ctx.save();
    ctx.strokeStyle = MAG;
    ctx.globalAlpha = 0.9;
    ctx.lineWidth = Math.max(1, 0.22 * u);
    ctx.setLineDash([1.4 * u, 1.4 * u]);
    ctx.beginPath();
    for (const l of path.centre) { ctx.moveTo(l[0], l[1]); ctx.lineTo(l[2], l[3]); }
    ctx.stroke(); ctx.setLineDash([]);
    for (const hp of path.hoops) {
      ctx.lineWidth = Math.max(1, (hp.near ? 0.42 : 0.24) * u);
      ctx.beginPath();
      ctx.moveTo(hp.p[0], hp.p[1]);
      for (let k = 2; k < 8; k += 2) ctx.lineTo(hp.p[k], hp.p[k + 1]);
      ctx.closePath(); ctx.stroke();
    }
    if (path.wpt) {
      const { x, y } = path.wpt, r = 1.4 * u;
      ctx.lineWidth = Math.max(1.2, 0.3 * u);
      ctx.beginPath();
      ctx.moveTo(x, y - r); ctx.lineTo(x + r, y); ctx.lineTo(x, y + r); ctx.lineTo(x - r, y);
      ctx.closePath(); ctx.stroke();
    }
    ctx.restore();
  }

  // DIRECT-TO readout (top centre) and the bearing pointer on the horizon.
  _dto(s, opt) {
    const ap = opt.ap;
    if (!ap) return;
    const ctx = this.ctx, u = this.u, w = this.w, h = this.h;
    const metric = this.units === 'metric';
    const dist = metric ? `${(ap.d / 1000).toFixed(1)}km` : `${(ap.d / 1852).toFixed(1)}NM`;
    const brg = String(Math.round(ap.b) % 360).padStart(3, '0');
    let ete = '--:--';
    if (isFinite(ap.ete) && ap.ete < 6000) ete = `${Math.floor(ap.ete / 60)}:${String(Math.floor(ap.ete % 60)).padStart(2, '0')}`;

    // top-left, under the menu buttons (the centre top is the roll scale)
    ctx.textAlign = 'left';
    ctx.font = `700 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    const l1 = `${ap.code} ${brg}° ${dist}`;
    const l2 = (ap.rwy ? `RWY ${ap.rwy}${ap.auto ? ' AUTO' : ''}  ` : '') + `ETE ${ete}`;
    const w1 = ctx.measureText(l1).width;
    ctx.font = `600 ${(2.0 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    const tw = Math.max(w1, ctx.measureText(l2).width) + 2.4 * u;
    const tx = 2 * u, ty = 54;
    ctx.fillStyle = 'rgba(0,0,0,0.55)';
    ctx.fillRect(tx, ty, tw, 6.8 * u);
    ctx.strokeStyle = MAG; ctx.lineWidth = 1;
    ctx.strokeRect(tx + 0.5, ty + 0.5, tw - 1, 6.8 * u - 1);
    ctx.fillStyle = MAG;
    ctx.fillText(l2, tx + 1.2 * u, ty + 5 * u);
    ctx.font = `700 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    ctx.fillText(l1, tx + 1.2 * u, ty + 2.1 * u);
    ctx.textAlign = 'center';

    // horizon pointer
    if (opt.projDir) {
      const p = opt.projDir(ap.b, 0);
      const inside = p.visible && p.x > 4 * u && p.x < w - 4 * u && p.y > h * 0.15 && p.y < h * 0.8;
      ctx.fillStyle = MAG;
      if (inside) {
        ctx.beginPath();
        ctx.moveTo(p.x, p.y - 0.4 * u); ctx.lineTo(p.x - 1.6 * u, p.y - 3 * u); ctx.lineTo(p.x + 1.6 * u, p.y - 3 * u);
        ctx.closePath(); ctx.fill();
        ctx.font = `700 ${(1.9 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
        ctx.fillText(`${ap.code} ${dist}`, p.x, p.y - 4.6 * u);
      } else {
        const side = diffDeg(ap.b, s.heading) >= 0 ? 1 : -1;
        const x = side > 0 ? w - 17 * u : 15 * u, y = h * 0.3;
        ctx.beginPath();
        ctx.moveTo(x + side * 2.4 * u, y); ctx.lineTo(x, y - 1.6 * u); ctx.lineTo(x, y + 1.6 * u);
        ctx.closePath(); ctx.fill();
        ctx.font = `700 ${(1.9 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
        ctx.textAlign = side > 0 ? 'right' : 'left';
        ctx.fillText(`${ap.code} ${brg}°`, x - side * 1 * u, y);
      }
    }
    ctx.font = `600 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
  }

  // Glide path (left of the altitude tape), lateral scale (above the heading
  // tape), total-energy bar (right of the speed tape) and the verdict.
  _approachScales(ap) {
    if (!ap || !ap.onApp) return;
    const ctx = this.ctx, u = this.u, w = this.w, h = this.h;
    const cy = h / 2, dot = 3.2 * u;
    ctx.save();
    ctx.lineWidth = Math.max(1, 0.22 * u);

    // vertical: diamond BELOW centre = you are high (fly down to it)
    const gx = w - 21 * u;
    ctx.fillStyle = 'rgba(0,0,0,0.35)';
    ctx.fillRect(gx - 2 * u, cy - 2.7 * dot, 4 * u, 5.4 * dot);
    ctx.strokeStyle = WHITE;
    for (let k = -2; k <= 2; k++) if (k) { ctx.beginPath(); ctx.arc(gx, cy + k * dot, 0.55 * u, 0, 7); ctx.stroke(); }
    ctx.beginPath(); ctx.moveTo(gx - 1.4 * u, cy); ctx.lineTo(gx + 1.4 * u, cy); ctx.stroke();
    const gyD = cy + ap.dotsV * dot;
    ctx.fillStyle = MAG;
    ctx.beginPath();
    ctx.moveTo(gx, gyD - 1.4 * u); ctx.lineTo(gx + 1 * u, gyD); ctx.lineTo(gx, gyD + 1.4 * u); ctx.lineTo(gx - 1 * u, gyD);
    ctx.closePath(); ctx.fill();
    ctx.textAlign = 'center';
    ctx.font = `700 ${(1.8 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    ctx.fillText('GP', gx, cy - 3.2 * dot);
    const devFt = Math.round(ap.dev * 3.280839895 / 10) * 10;
    ctx.fillText((devFt >= 0 ? '+' : '') + devFt + 'ft', gx, cy + 3.2 * dot);

    // lateral: diamond moves the way to turn
    const ly = h - 18 * u;
    ctx.strokeStyle = WHITE;
    for (let k = -2; k <= 2; k++) if (k) { ctx.beginPath(); ctx.arc(w / 2 + k * dot, ly, 0.55 * u, 0, 7); ctx.stroke(); }
    ctx.beginPath(); ctx.moveTo(w / 2, ly - 1.4 * u); ctx.lineTo(w / 2, ly + 1.4 * u); ctx.stroke();
    const lxD = w / 2 - ap.dotsL * dot;
    ctx.fillStyle = MAG;
    ctx.beginPath();
    ctx.moveTo(lxD - 1.4 * u, ly); ctx.lineTo(lxD, ly - 1 * u); ctx.lineTo(lxD + 1.4 * u, ly); ctx.lineTo(lxD, ly + 1 * u);
    ctx.closePath(); ctx.fill();

    // total energy bar: +-200 ft full scale
    if (isFinite(ap.eFt)) {
      const ex = 17.5 * u, eh = 11 * u;
      ctx.fillStyle = 'rgba(0,0,0,0.35)';
      ctx.fillRect(ex - 1.6 * u, cy - eh - 3.4 * u, 3.2 * u, 2 * eh + 3.6 * u);
      ctx.strokeStyle = WHITE;
      ctx.beginPath(); ctx.moveTo(ex - 1.2 * u, cy); ctx.lineTo(ex + 1.2 * u, cy);
      for (const k of [-1, -0.5, 0.5, 1]) { ctx.moveTo(ex - 0.6 * u, cy + k * eh); ctx.lineTo(ex + 0.6 * u, cy + k * eh); }
      ctx.stroke();
      const bar = clamp(ap.eFt, -200, 200) / 200 * eh;
      const cE = Math.abs(ap.eFt) <= 60 ? GREEN : ap.eFt > 0 ? AMBER : RED;
      ctx.fillStyle = cE;
      ctx.fillRect(ex - 0.5 * u, Math.min(cy, cy - bar), 1 * u, Math.abs(bar));
      ctx.fillStyle = WHITE;
      ctx.fillText('E', ex, cy - eh - 2 * u);
    }

    // verdict
    if (ap.verdict) {
      ctx.font = `800 ${(2.8 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
      const t = ap.verdict.t, tw = ctx.measureText(t).width + 2.4 * u;
      ctx.fillStyle = 'rgba(0,0,0,0.5)';
      ctx.fillRect(w / 2 - tw / 2, ly - 6.6 * u, tw, 3.8 * u);
      ctx.fillStyle = VCOL[ap.verdict.c] || GREEN;
      ctx.fillText(t, w / 2, ly - 4.7 * u);
    }
    ctx.restore();
    ctx.font = `600 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
  }

  // --- tapes ---------------------------------------------------------------

  _tapeFrame(x, y, w, h) {
    const ctx = this.ctx;
    ctx.fillStyle = 'rgba(8,12,18,0.42)';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = 'rgba(242,245,248,0.45)';
    ctx.lineWidth = 1;
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  }

  _readout(x, y, w, hh, text, color) {
    const ctx = this.ctx, u = this.u;
    ctx.fillStyle = 'rgba(0,0,0,0.78)';
    ctx.fillRect(x, y - hh / 2, w, hh);
    ctx.strokeStyle = color || WHITE; ctx.lineWidth = Math.max(1, 0.2 * u);
    ctx.strokeRect(x + 0.5, y - hh / 2 + 0.5, w - 1, hh - 1);
    ctx.fillStyle = color || WHITE;
    ctx.textAlign = 'center';
    ctx.font = `700 ${(3.2 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    ctx.fillText(text, x + w / 2, y);
    ctx.font = `600 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
  }

  _speedTape(s) {
    const ctx = this.ctx, u = this.u, h = this.h;
    const metric = this.units === 'metric';
    const ias = isFinite(s.ias);
    const v = (ias ? s.ias : s.gs) * (metric ? KMH : KT);
    const step = metric ? 20 : 10;
    const pxPerUnit = (2.4 * u) / step * 2;
    const x = 2 * u, tw = 12 * u, ty = h * 0.22, th = h * 0.56;

    this._tapeFrame(x, ty, tw, th);
    ctx.save();
    ctx.beginPath(); ctx.rect(x, ty, tw, th); ctx.clip();
    ctx.strokeStyle = WHITE; ctx.fillStyle = WHITE;
    ctx.lineWidth = Math.max(1, 0.2 * u);
    ctx.textAlign = 'right';
    ctx.font = `600 ${(2.3 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    const cy = ty + th / 2;
    const base = Math.floor(v / step) * step;
    for (let k = -8; k <= 8; k++) {
      const val = base + k * step;
      if (val < 0) continue;
      const y = cy + (v - val) * pxPerUnit;
      if (y < ty || y > ty + th) continue;
      const major = (val / step) % 2 === 0;
      ctx.beginPath();
      ctx.moveTo(x + tw, y); ctx.lineTo(x + tw - (major ? 2.4 : 1.4) * u, y); ctx.stroke();
      if (major) ctx.fillText(String(val), x + tw - 3.2 * u, y);
    }
    ctx.restore();
    this._readout(x, ty + th / 2, tw + 1.5 * u, 5 * u, v.toFixed(0), WHITE);
    ctx.textAlign = 'center'; ctx.fillStyle = CYAN;
    ctx.font = `600 ${(2 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    ctx.fillText((metric ? 'km/h ' : 'kt ') + (ias ? 'IAS' : 'GS'), x + tw / 2, ty - 1.8 * u);
    if (this.vapp && this.showVapp) {
      ctx.fillStyle = GREEN;
      ctx.fillText(`VAPP ${this.vapp}`, x + tw / 2, ty + th + 2 * u);
      // VAPP bug on the tape
      const vb = this.vapp * (metric ? KMH / KT : 1);
      const yb = cy + (v - vb) * pxPerUnit;
      if (yb > ty && yb < ty + th) {
        ctx.strokeStyle = GREEN; ctx.lineWidth = Math.max(1.5, 0.4 * u);
        ctx.beginPath(); ctx.moveTo(x + tw, yb); ctx.lineTo(x + tw + 1.6 * u, yb - 1 * u);
        ctx.lineTo(x + tw + 1.6 * u, yb + 1 * u); ctx.closePath(); ctx.stroke();
      }
    }
    ctx.font = `600 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
  }

  _altTape(s) {
    const ctx = this.ctx, u = this.u, h = this.h, w = this.w;
    const metric = this.units === 'metric';
    const a = s.alt * (metric ? 1 : FT);
    const step = metric ? 50 : 200;
    const pxPerUnit = (2.4 * u) / step * 2;
    const tw = 14 * u, x = w - tw - 2 * u, ty = h * 0.22, th = h * 0.56;

    this._tapeFrame(x, ty, tw, th);
    ctx.save();
    ctx.beginPath(); ctx.rect(x, ty, tw, th); ctx.clip();
    ctx.strokeStyle = WHITE; ctx.fillStyle = WHITE;
    ctx.lineWidth = Math.max(1, 0.2 * u);
    ctx.textAlign = 'left';
    ctx.font = `600 ${(2.3 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    const cy = ty + th / 2;
    const base = Math.floor(a / step) * step;
    for (let k = -8; k <= 8; k++) {
      const val = base + k * step;
      const y = cy + (a - val) * pxPerUnit;
      if (y < ty || y > ty + th) continue;
      const major = (val / step) % 2 === 0;
      ctx.beginPath();
      ctx.moveTo(x, y); ctx.lineTo(x + (major ? 2.4 : 1.4) * u, y); ctx.stroke();
      if (major) ctx.fillText(String(val), x + 3.2 * u, y);
    }
    ctx.restore();
    this._readout(x - 1.5 * u, cy, tw + 1.5 * u, 5 * u, a.toFixed(0), WHITE);

    ctx.textAlign = 'center'; ctx.fillStyle = CYAN;
    ctx.font = `600 ${(2 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    ctx.fillText(metric ? 'm MSL' : 'ft MSL', x + tw / 2, ty - 1.8 * u);

    // Vertical speed, drawn as a bar hanging off the altitude tape.
    const vs = s.vs * (metric ? 1 : FT * 60);
    const full = metric ? 10 : 2000;
    const bh = th * 0.42;
    const bx = x + tw + 0.6 * u, by = cy;
    ctx.strokeStyle = 'rgba(242,245,248,0.4)';
    ctx.beginPath(); ctx.moveTo(bx, by - bh / 2); ctx.lineTo(bx, by + bh / 2); ctx.stroke();
    const vy = by - clamp(vs / full, -1, 1) * (bh / 2);
    ctx.strokeStyle = Math.abs(vs) > full * 0.75 ? AMBER : GREEN;
    ctx.lineWidth = Math.max(2, 0.55 * u);
    ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(bx, vy); ctx.stroke();
    ctx.font = `600 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
  }

  _headingTape(s) {
    const ctx = this.ctx, u = this.u, w = this.w, h = this.h;
    const th = 5.6 * u, ty = h - th - 7.5 * u;
    const pxPerDeg = w / 90;
    const hd = normDeg(s.heading);

    ctx.fillStyle = 'rgba(8,12,18,0.5)';
    ctx.fillRect(0, ty, w, th);
    ctx.strokeStyle = 'rgba(242,245,248,0.35)'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, ty + 0.5); ctx.lineTo(w, ty + 0.5); ctx.stroke();

    ctx.save();
    ctx.beginPath(); ctx.rect(0, ty, w, th); ctx.clip();
    ctx.strokeStyle = WHITE; ctx.fillStyle = WHITE;
    ctx.textAlign = 'center';
    ctx.font = `600 ${(2.2 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    const start = Math.floor((hd - 45) / 5) * 5;
    for (let d = start; d <= hd + 50; d += 5) {
      const x = w / 2 + (((d - hd + 540) % 360) - 180) * pxPerDeg;
      if (x < -20 || x > w + 20) continue;
      const major = d % 10 === 0;
      ctx.lineWidth = Math.max(1, 0.2 * u);
      ctx.beginPath();
      ctx.moveTo(x, ty); ctx.lineTo(x, ty + (major ? 2.2 : 1.2) * u); ctx.stroke();
      if (major) {
        const dd = normDeg(d);
        const lbl = dd === 0 ? 'N' : dd === 90 ? 'E' : dd === 180 ? 'S' : dd === 270 ? 'W'
          : String(dd / 10);
        ctx.fillText(lbl, x, ty + 3.9 * u);
      }
    }
    // Ground track bug.
    if (isFinite(s.track)) {
      const x = w / 2 + (((s.track - hd + 540) % 360) - 180) * pxPerDeg;
      ctx.fillStyle = GREEN;
      ctx.beginPath();
      ctx.moveTo(x, ty + th); ctx.lineTo(x - 1.4 * u, ty + th - 2 * u);
      ctx.lineTo(x + 1.4 * u, ty + th - 2 * u); ctx.closePath(); ctx.fill();
    }
    ctx.restore();

    // Fixed lubber line + boxed heading.
    ctx.fillStyle = WHITE;
    ctx.beginPath();
    ctx.moveTo(w / 2, ty - 0.2 * u);
    ctx.lineTo(w / 2 - 1.5 * u, ty - 2.6 * u);
    ctx.lineTo(w / 2 + 1.5 * u, ty - 2.6 * u);
    ctx.closePath(); ctx.fill();
    this._readout(w / 2 - 6 * u, ty + th + 3.4 * u, 12 * u, 4.6 * u,
      String(Math.round(hd)).padStart(3, '0') + '°', WHITE);
  }

  _dataBlock(s, opt) {
    const ctx = this.ctx, u = this.u, h = this.h;
    const metric = this.units === 'metric';
    ctx.textAlign = 'left';
    ctx.font = `600 ${(2.1 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;

    const agl = opt.agl;
    let aglTxt = '---';
    if (isFinite(agl)) aglTxt = metric ? `${agl.toFixed(0)} m` : `${(agl * FT).toFixed(0)} ft`;
    const aglCol = !isFinite(agl) ? WHITE : agl < 100 ? RED : agl < 300 ? AMBER : GREEN;

    const rows = [
      ['AGL', aglTxt, aglCol],
      ['TRK', isFinite(s.track) ? String(Math.round(normDeg(s.track))).padStart(3, '0') + '°' : '---', WHITE],
      ['VS', metric ? `${s.vs >= 0 ? '+' : ''}${s.vs.toFixed(1)} m/s`
        : `${s.vs >= 0 ? '+' : ''}${(s.vs * FT * 60).toFixed(0)} fpm`, WHITE],
      ['SRC', opt.status || s.source.toUpperCase(), s.source === 'gps' ? GREEN : CYAN],
    ];
    let y = h - 5.6 * u;
    for (let i = rows.length - 1; i >= 0; i--) {
      ctx.fillStyle = 'rgba(150,170,190,0.9)';
      ctx.fillText(rows[i][0], 2.2 * u, y);
      ctx.fillStyle = rows[i][2];
      ctx.fillText(rows[i][1], 9 * u, y);
      y -= 2.9 * u;
    }
    ctx.font = `600 ${(2.6 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
  }

  _alert(opt) {
    if (!opt.alert || opt.alert === 'none') return;
    const ctx = this.ctx, u = this.u, w = this.w, h = this.h;
    const warn = opt.alert === 'warning';
    const blink = warn && (performance.now() % 900 < 450);
    const txt = warn ? 'TERRAIN  PULL UP' : 'TERRAIN AHEAD';
    ctx.save();
    ctx.textAlign = 'center';
    ctx.font = `800 ${(3.4 * u).toFixed(1)}px ui-monospace, Menlo, monospace`;
    const tw = ctx.measureText(txt).width + 4 * u;
    const y = h * 0.135;
    ctx.fillStyle = warn ? (blink ? '#ff2015' : '#8b0f0a') : '#8a6b00';
    ctx.fillRect(w / 2 - tw / 2, y - 2.7 * u, tw, 5.4 * u);
    ctx.strokeStyle = warn ? RED : AMBER; ctx.lineWidth = Math.max(1.5, 0.3 * u);
    ctx.strokeRect(w / 2 - tw / 2, y - 2.7 * u, tw, 5.4 * u);
    ctx.fillStyle = '#fff';
    ctx.fillText(txt, w / 2, y);
    ctx.restore();
  }
}
